import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { createMetricsState, applySnapshot, getView } from './metrics.mjs';
import { findLatestRollout, readRollout } from './rollout-reader.mjs';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/glass.js': ['glass.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

export async function startServer({
  sessionFile = null, sessionsDir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'),
  threadId = null, latest = false, port = 4317, pollMs = 500,
  followLatest = false,
} = {}) {
  if (!sessionFile && !threadId && !latest && !followLatest) {
    throw new Error('请选择 --latest、--follow-latest、--thread 或 --file。');
  }
  let state = createMetricsState();
  let file = sessionFile;
  let cursor;
  let closed = false;
  let inFlight = null;
  const source = {
    status: 'waiting', file: file ? basename(file) : null,
    selection: sessionFile ? 'file' : threadId ? 'thread' : followLatest ? 'follow-latest' : 'latest',
    skippedLines: 0, note: '等待所选会话文件',
  };
  async function poll() {
    if (closed) return;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        if (!file) {
          file = await findLatestRollout(sessionsDir, { threadId });
          if (!file) return;
          source.file = basename(file);
        }
        if (followLatest) {
          const latestFile = await findLatestRollout(sessionsDir);
          if (latestFile && latestFile !== file) {
            file = latestFile;
            cursor = undefined;
            state = createMetricsState();
            source.file = basename(file);
            source.note = '最近活动会话已切换';
          }
        }
        const batch = await readRollout(file, cursor);
        if (threadId && batch.events.some(event =>
          event.kind === 'session' && event.threadId.toLowerCase() !== threadId.toLowerCase())) {
          source.status = 'error';
          source.note = '会话标识与所选任务不匹配';
          return;
        }
        if (batch.reset) {
          state = createMetricsState();
          source.skippedLines = 0;
        }
        for (const event of batch.events) state = applySnapshot(state, event).state;
        cursor = batch.cursor;
        source.skippedLines += batch.skippedLines;
        source.status = 'watching';
        source.note = source.skippedLines
          ? '部分记录格式无法识别；请核对源文件'
          : '只读跟踪已选会话，计数随请求快照更新';
      } catch (error) {
        source.status = error.code === 'ENOENT' ? 'missing' : 'error';
        source.note = error.code === 'ENOENT'
          ? '所选会话文件暂时不可用，等待恢复'
          : '无法读取所选会话文件，请检查本机文件权限';
      }
    })();
    try { await inFlight; } finally { inFlight = null; }
  }
  await poll();
  const token = randomBytes(24).toString('base64url');
  const clients = new Set();
  const staticContent = new Map(await Promise.all(Object.entries(assets).map(
    async ([route, [name, type]]) => [
      route, { body: await readFile(new URL('../public/' + name, import.meta.url)), type },
    ],
  )));
  let origin;
  function snapshot() {
    return {
      ...getView(state), source: { ...source },
      refreshedAt: Date.now(), refreshIntervalMs: 1000,
    };
  }
  function sendEvent(response) {
    response.write('event: snapshot\ndata: ' + JSON.stringify(snapshot()) + '\n\n');
  }
  const server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.headers.host !== new URL(origin).host) {
      response.writeHead(403).end('Local host only');
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end();
      return;
    }
    let url;
    try { url = new URL(request.url, origin); }
    catch { response.writeHead(400).end(); return; }
    if (url.pathname === '/api/state' || url.pathname === '/events') {
      if (request.headers.origin && request.headers.origin !== origin) {
        response.writeHead(403).end('Origin not allowed');
        return;
      }
      const supplied = Buffer.from(url.searchParams.get('token') || '');
      const expected = Buffer.from(token);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: 'Open the complete URL printed in the terminal.' }));
        return;
      }
      if (url.pathname === '/api/state') {
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify(snapshot()));
      } else {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive',
        });
        clients.add(response);
        sendEvent(response);
        response.on('close', () => clients.delete(response));
      }
      return;
    }
    const asset = staticContent.get(url.pathname);
    if (!asset) { response.writeHead(404).end('Not found'); return; }
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'");
    response.writeHead(200, { 'Content-Type': asset.type }).end(asset.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  const pollTimer = setInterval(() => { void poll(); }, pollMs);
  const broadcastTimer = setInterval(() => {
    for (const response of clients) {
      if (response.writableLength > 1024 * 1024) response.destroy();
      else sendEvent(response);
    }
  }, 1000);
  return {
    url: origin + '/?token=' + token,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(pollTimer);
      clearInterval(broadcastTimer);
      if (inFlight) await inFlight;
      for (const response of clients) response.end();
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
