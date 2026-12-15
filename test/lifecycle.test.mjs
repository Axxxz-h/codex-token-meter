import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const lifecycle = await import('../mcp/shared-bubble.mjs');

async function until(check, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  throw new Error('Timed out: ' + label);
}

async function harness(t, graceMs = 250) {
  assert.equal(typeof lifecycle.openBubbleLease, 'function',
    'Automatic bubbles need a shared broker lease instead of one child per MCP host');
  await mkdir(join(root, 'work'), { recursive: true });
  const dir = await mkdtemp(join(root, 'work', 'bubble-lifecycle-'));
  const endpoint = lifecycle.bubbleEndpoint(dir);
  const audit = join(dir, 'events');
  const children = [];
  const leases = [];
  const errors = [];
  async function events() {
    return readFile(audit, 'utf8').then(text => text.trim().split('\n').filter(Boolean).map(JSON.parse), () => []);
  }
  function attach(mode) {
    const lease = lifecycle.openBubbleLease({
      endpoint, retryMs: 20, startupTimeoutMs: 10000,
      spawnBroker() {
        const child = spawn(process.execPath, [join(root, 'test/helpers/broker-fixture.mjs'),
          endpoint, audit, String(graceMs), mode || 'normal'], {
          stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
        });
        child.stderr.on('data', chunk => errors.push(String(chunk)));
        children.push(child);
        return child;
      },
      onError(error) { errors.push(error.message); },
    });
    leases.push(lease);
    return lease;
  }
  t.after(async () => {
    for (const lease of leases) lease.close();
    await until(async () => children.every(child => child.exitCode !== null || child.signalCode !== null),
      'brokers stop after final lease', 5000).catch(() => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    const history = await events();
    for (const event of history.filter(event => event.type === 'start' &&
      !history.some(stopped => stopped.type === 'stop' && stopped.pid === event.pid))) {
      try { process.kill(event.pid); } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { endpoint, audit, events, attach, errors, children };
}

test('parallel MCP hosts share one bubble and closing an old host preserves the remaining lease', {
  timeout: 20000,
}, async t => {
  const h = await harness(t);
  const leases = [h.attach(), h.attach(), h.attach()];
  const ready = await Promise.all(leases.map(lease => lease.ready));
  assert.equal(new Set(ready.map(info => info.brokerPid)).size, 1);
  await until(async () => (await h.events()).filter(event => event.type === 'start').length === 1,
    'one bubble starts');
  leases[0].close();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal((await h.events()).filter(event => event.type === 'stop').length, 0,
    'The first MCP host must not own the shared bubble lifetime');
  leases[1].close();
  leases[2].close();
  await until(async () => (await h.events()).filter(event => event.type === 'stop').length === 1,
    'the final host closes the bubble gracefully');
  assert.deepEqual((await h.events()).map(event => event.type), ['start', 'closing', 'stop']);
  assert.deepEqual(h.errors, []);
});

test('a replacement conversation inside the grace period reuses the same bubble', {
  timeout: 20000,
}, async t => {
  const h = await harness(t, 400);
  const first = h.attach();
  const owner = await first.ready;
  first.close();
  const replacement = h.attach();
  assert.equal((await replacement.ready).brokerPid, owner.brokerPid);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal((await h.events()).filter(event => event.type === 'start').length, 1);
  assert.equal((await h.events()).filter(event => event.type === 'stop').length, 0);
});

test('a host arriving while the previous bubble closes waits and never overlaps it', {
  timeout: 20000,
}, async t => {
  const h = await harness(t, 100);
  const first = h.attach();
  await first.ready;
  first.close();
  await until(async () => (await h.events()).some(event => event.type === 'closing'), 'shutdown begins');
  const replacement = h.attach();
  await replacement.ready;
  await until(async () => (await h.events()).filter(event => event.type === 'start').length === 2,
    'replacement starts after original exits');
  const sequence = (await h.events()).map(event => event.type);
  assert.deepEqual(sequence.slice(0, 4), ['start', 'closing', 'stop', 'start']);
});

test('closing a lease before a broker connects does not leave a bubble running', {
  timeout: 20000,
}, async t => {
  const h = await harness(t, 100);
  const lease = h.attach();
  lease.close();
  await assert.rejects(lease.ready, { name: 'AbortError' });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.deepEqual(await h.events(), []);
});

test('a crashed shared broker is replaced while surviving hosts reconnect', {
  timeout: 20000,
}, async t => {
  const h = await harness(t, 100);
  const lease = h.attach();
  const first = await lease.ready;
  await until(async () => (await h.events()).some(event => event.type === 'start'), 'first bubble is ready');
  const owner = h.children.find(child => child.pid === first.brokerPid);
  assert.ok(owner);
  owner.kill();
  // This fixture has no Windows Process.HasExited handle. Terminate its orphan
  // after crashing the broker; native parent-death cleanup has a separate test.
  const oldBubble = (await h.events()).find(event => event.type === 'start');
  try { process.kill(oldBubble.pid); } catch {}
  await until(async () => (await h.events()).filter(event => event.type === 'start').length === 2,
    'a live host reconnects to a replacement broker').catch(async error => {
    throw new Error(error.message + ': ' + JSON.stringify({ events: await h.events(), errors: h.errors,
      children: h.children.map(child => ({ pid: child.pid, exit: child.exitCode, signal: child.signalCode })) }));
  });
  lease.close();
  await until(async () => (await h.events()).filter(event => event.type === 'stop').length === 1,
    'the replacement bubble cleans up').catch(async error => {
    throw new Error(error.message + ': ' + JSON.stringify({ events: await h.events(), errors: h.errors,
      children: h.children.map(child => ({ pid: child.pid, exit: child.exitCode, signal: child.signalCode })) }));
  });
  assert.deepEqual(h.errors, []);
});

test('broker startup errors reach its MCP lease instead of accepting a nonexistent bubble', {
  timeout: 20000,
}, async t => {
  const h = await harness(t);
  const lease = lifecycle.openBubbleLease({
    endpoint: h.endpoint, retryMs: 20, startupTimeoutMs: 1000,
    spawnBroker: () => spawn(process.execPath, [join(root, 'test/helpers/broker-fixture.mjs'),
      h.endpoint, 'fail', '100'], { stdio: 'ignore', windowsHide: true }),
    onError(error) { h.errors.push(error.message); },
  });
  t.after(() => lease.close());
  await assert.rejects(lease.ready, /Timed out starting the shared token bubble/);
  assert.ok(h.errors.some(message => message.includes('simulated launch failure')),
    'The host should see the launch failure rather than a successful handshake');
  assert.deepEqual(await h.events(), []);
});

test('an unexpectedly terminated bubble reconnects active hosts to a replacement window', {
  timeout: 20000,
}, async t => {
  const h = await harness(t);
  const lease = h.attach();
  await lease.ready;
  const initial = await until(async () => (await h.events()).find(event => event.type === 'start'),
    'initial bubble starts');
  process.kill(initial.pid);
  await until(async () => (await h.events()).filter(event => event.type === 'start').length === 2,
    'the terminated bubble restarts for connected hosts');
  lease.close();
  await until(async () => (await h.events()).some(event => event.type === 'stop'), 'replacement stops');
});

test('hosts are acknowledged only after the shared native window reports ready', {
  timeout: 20000,
}, async t => {
  const h = await harness(t);
  const lease = h.attach('gate');
  let acknowledged = false;
  void lease.ready.then(() => { acknowledged = true; });
  await until(async () => (await h.events()).some(event => event.type === 'start'), 'window initialization starts');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(acknowledged, false);
  await writeFile(h.audit + '.ready', 'ready');
  await lease.ready;
  assert.equal(acknowledged, true);
});

test('a final host leaving during window initialization cancels the pending window', {
  timeout: 20000,
}, async t => {
  const h = await harness(t, 100);
  const lease = h.attach('gate');
  await until(async () => (await h.events()).some(event => event.type === 'start'), 'initialization starts');
  lease.close();
  await assert.rejects(lease.ready, { name: 'AbortError' });
  await until(async () => (await h.events()).some(event => event.type === 'stop'),
    'unneeded initializing window is canceled', 2000);
});
