import { createHash } from 'node:crypto';
import { mkdir, stat, unlink, rmdir } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// All plugin copies and conversation hosts in this Codex home use one endpoint.
// A connected socket is the lease, so even a crashed MCP host releases it.
export function bubbleEndpoint(codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  let scope = resolve(codexHome);
  if (process.platform === 'win32') scope = scope.toLowerCase();
  const key = createHash('sha256').update(homedir() + '\0' + scope).digest('hex').slice(0, 32);
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\codex-token-meter-' + key
    : join(tmpdir(), 'codex-token-meter-' + key + '.sock');
}

function abortError() {
  return Object.assign(new Error('Bubble lease was closed.'), { name: 'AbortError' });
}

export function openBubbleLease({ endpoint = bubbleEndpoint(), spawnBroker,
  retryMs = 100, startupTimeoutMs = 120000, onError = () => {} } = {}) {
  let stopped = false;
  let socket;
  let retry;
  let wake;
  let settled = false;
  let lastLaunch = 0;
  let lastError;
  let reported;
  let resolveReady, rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // A host can disappear before its asynchronous startup has completed.
  void ready.catch(() => {});

  function report(error) {
    if (reported === error.message) return;
    reported = error.message;
    onError(error);
  }

  async function maintain() {
    const deadline = Date.now() + startupTimeoutMs;
    while (!stopped) {
      let attached = false;
      await new Promise(done => {
        const connection = createConnection(endpoint);
        socket = connection;
        let buffer = '';
        const timeout = setTimeout(() => connection.destroy(), Math.min(startupTimeoutMs, 90000));
        connection.on('error', error => { lastError = error; });
        connection.on('connect', () => connection.write('{"type":"lease","version":1}\n'));
        connection.on('data', chunk => {
          buffer += chunk;
          if (buffer.length > 4096) { connection.destroy(); return; }
          const newline = buffer.indexOf('\n');
          if (newline < 0) return;
          let response;
          try { response = JSON.parse(buffer.slice(0, newline)); }
          catch { connection.destroy(); return; }
          buffer = '';
          if (response.type === 'ready' && Number.isInteger(response.brokerPid)) {
            clearTimeout(timeout);
            attached = true;
            reported = null;
            if (!settled) { settled = true; resolveReady(response); }
          } else {
            if (response.type === 'error') report(new Error(response.message));
            connection.destroy();
          }
        });
        connection.once('close', () => { clearTimeout(timeout); done(); });
      });
      socket = null;
      if (stopped) break;
      if (!settled && Date.now() >= deadline) {
        const error = new Error('Timed out starting the shared token bubble: ' + (lastError?.message || 'no response'));
        settled = true;
        rejectReady(error);
        report(error);
        break;
      }
      if (!attached && Date.now() - lastLaunch >= 1000) {
        lastLaunch = Date.now();
        try {
          const child = spawnBroker();
          child?.once('error', report);
          child?.unref();
        } catch (error) { lastError = error; report(error); }
      }
      await new Promise(done => {
        wake = done;
        retry = setTimeout(done, retryMs);
      });
      wake = null;
    }
  }
  void maintain().catch(error => {
    if (!settled) { settled = true; rejectReady(error); }
    if (!stopped) report(error);
  });
  return {
    ready,
    close() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retry);
      if (wake) wake();
      socket?.destroy();
      if (!settled) { settled = true; rejectReady(abortError()); }
    },
  };
}

async function canConnect(endpoint) {
  return new Promise(resolve => {
    const socket = createConnection(endpoint);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.setTimeout(1000, () => { socket.destroy(); resolve(true); });
  });
}

async function listen(server, endpoint) {
  const attempt = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => { server.removeListener('error', reject); resolve(); });
  });
  try { await attempt(); return true; }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    if (process.platform === 'win32' || await canConnect(endpoint)) return false;
    // Unix keeps the socket file after a broker crash. Serialize stale-file
    // cleanup so concurrent replacements cannot unlink one another's listener.
    const lock = endpoint + '.cleanup';
    try { await mkdir(lock); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0);
      if (age > 30000) await rmdir(lock).catch(() => {});
      return false;
    }
    try {
      if (await canConnect(endpoint)) return false;
      await unlink(endpoint).catch(error => { if (error.code !== 'ENOENT') throw error; });
      try { await attempt(); return true; }
      catch (error) { if (error.code === 'EADDRINUSE') return false; throw error; }
    } finally { await rmdir(lock).catch(() => {}); }
  }
}

export async function startBubbleBroker({ endpoint = bubbleEndpoint(), launchBubble,
  graceMs = 2000, shutdownTimeoutMs = 10000 } = {}) {
  const sockets = new Set();
  const leases = new Set();
  let bubble;
  let starting;
  let draining = false;
  let idleTimer;
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });

  async function stopBubble(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      const timeout = setTimeout(() => {
        // Parent-process monitoring remains the last-resort cleanup if native
        // initialization stalls before it can observe stdin EOF.
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        resolve();
      }, shutdownTimeoutMs);
      child.once('exit', () => { clearTimeout(timeout); resolve(); });
      child.stdin?.end();
    });
  }

  async function ensureBubble() {
    if (starting) return starting;
    if (bubble && bubble.exitCode === null && bubble.signalCode === null) return bubble;
    starting = (async () => {
      const launched = await launchBubble();
      const child = launched.child || launched;
      if (launched.ready) void launched.ready.catch(() => {});
      // Do not acknowledge a failed spawn as a working shared window.
      await new Promise((resolve, reject) => {
        if (child.pid) resolve();
        else { child.once('spawn', resolve); child.once('error', reject); }
      });
      child.on('error', () => {});
      child.stdin?.on('error', () => {});
      child.once('exit', (code, signal) => {
        if (bubble === child) bubble = null;
        // A deliberate menu Exit returns zero and stays closed until another
        // host joins. A crash releases leases so active hosts can reconnect.
        if (!draining && !starting && (code !== 0 || signal)) {
          for (const socket of leases) socket.end(JSON.stringify({
            type: 'error', message: 'The token bubble stopped unexpectedly; reconnecting.',
          }) + '\n');
        }
      });
      bubble = child;
      try {
        if (launched.ready) await launched.ready;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('The token bubble exited during startup.');
      } catch (error) {
        await stopBubble(child);
        if (bubble === child) bubble = null;
        throw error;
      }
      return child;
    })();
    try { return await starting; }
    finally { starting = null; }
  }

  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (!leases.size && !draining) idleTimer = setTimeout(() => { void shutdown(); }, graceMs);
  }

  async function shutdown() {
    if (leases.size || draining) return;
    draining = true;
    clearTimeout(idleTimer);
    // Keep the listener until the old window has disposed its backend. New
    // arrivals retry rather than attaching to, or duplicating, a dying bubble.
    // A child can already exist while waiting for its first ready response.
    // Close its input immediately if all hosts have gone during initialization.
    const child = bubble || (starting ? await starting.catch(() => null) : null);
    for (const socket of sockets) socket.end('{"type":"retry"}\n');
    await stopBubble(child);
    for (const socket of sockets) socket.destroy();
    server.close(() => resolveClosed());
  }

  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => {
      sockets.delete(socket);
      leases.delete(socket);
      scheduleIdle();
    });
    if (draining) { socket.end('{"type":"retry"}\n'); return; }
    socket.setTimeout(5000, () => socket.destroy());
    let buffer = '';
    let registered = false;
    socket.on('data', async chunk => {
      if (registered || draining) return;
      buffer += chunk;
      if (buffer.length > 1024) { socket.destroy(); return; }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      let request;
      try { request = JSON.parse(buffer.slice(0, newline)); }
      catch { socket.destroy(); return; }
      if (request.type !== 'lease' || request.version !== 1) { socket.destroy(); return; }
      registered = true;
      socket.setTimeout(0);
      leases.add(socket);
      clearTimeout(idleTimer);
      try {
        const child = await ensureBubble();
        if (!socket.destroyed && !draining) socket.write(JSON.stringify({
          type: 'ready', brokerPid: process.pid, bubblePid: child.pid,
        }) + '\n');
      } catch (error) {
        if (!socket.destroyed) socket.end(JSON.stringify({ type: 'error', message: error.message }) + '\n');
      }
    });
  });
  if (!await listen(server, endpoint)) return null;
  scheduleIdle();
  return { closed };
}
