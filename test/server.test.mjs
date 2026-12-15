import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer } from '../src/server.mjs';
import { THREAD, lines, sessionRecords, usage, temporaryDirectory } from './fixtures.mjs';

async function fixture(t) {
  const dir = await temporaryDirectory(t);
  const file = join(dir, 'rollout.jsonl');
  await writeFile(file, lines(sessionRecords()));
  const service = await startServer({ sessionFile: file, port: 0, pollMs: 20 });
  t.after(() => service.close());
  function url(path) {
    const result = new URL(path, service.url);
    result.search = new URL(service.url).search;
    return result;
  }
  return { service, file, url };
}

test('serves the panel and sanitized state on loopback', async t => {
  const { service, url } = await fixture(t);
  assert.equal(new URL(service.url).hostname, '127.0.0.1');
  const page = await fetch(service.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const response = await fetch(url('/api/state'));
  const data = await response.json();
  assert.equal(data.inputTokens, 100);
  assert.equal(data.outputTokens, 20);
  assert.equal(data.totalTokens, 120);
  assert.equal(data.outputRateAvailable, false);
  assert.equal(data.source.file, 'rollout.jsonl');
  assert.equal(JSON.stringify(data).includes('last_agent_message'), false);
});

test('private state requires the local session token and rejects foreign origins', async t => {
  const { service, url } = await fixture(t);
  assert.equal((await fetch(new URL('/api/state', service.url))).status, 401);
  assert.equal((await fetch(url('/api/state'), {
    headers: { Origin: 'https://example.com' },
  })).status, 403);
  assert.equal((await fetch(url('/does-not-exist'))).status, 404);
});

test('SSE immediately provides a snapshot and closes cleanly', async t => {
  const { url } = await fixture(t);
  const controller = new AbortController();
  const response = await fetch(url('/events'), { signal: controller.signal });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const chunk = await reader.read();
  assert.match(new TextDecoder().decode(chunk.value), /"totalTokens":120/);
  controller.abort();
  await reader.cancel().catch(() => {});
});

test('appended usage reaches the API without restarting the service', async t => {
  const { file, url } = await fixture(t);
  await appendFile(file, lines([usage(5000, 200, 40)]));
  let latest;
  const deadline = Date.now() + 2000;
  do {
    await new Promise(resolve => setTimeout(resolve, 25));
    latest = await (await fetch(url('/api/state'))).json();
  } while (latest.outputTokens !== 40 && Date.now() < deadline);
  assert.equal(latest.outputTokens, 40);
  assert.equal(latest.totalTokens, 240);
});

test('follow-latest switches to a newly active Codex conversation', async t => {
  const dir = await temporaryDirectory(t);
  const sessions = join(dir, 'sessions');
  await mkdir(sessions);
  const first = join(sessions, 'rollout-2026-01-01-' + THREAD + '.jsonl');
  await writeFile(first, lines(sessionRecords()));
  const service = await startServer({ sessionsDir: sessions, followLatest: true, port: 0, pollMs: 20 });
  t.after(() => service.close());
  const url = new URL('/api/state', service.url);
  url.search = new URL(service.url).search;
  const otherThread = '22222222-2222-4222-8222-222222222222';
  const records = sessionRecords().map(record => record.type === 'session_meta'
    ? { ...record, payload: { ...record.payload, id: otherThread } } : record);
  const second = join(sessions, 'rollout-2026-01-02-' + otherThread + '.jsonl');
  await writeFile(second, lines(records));
  let latest;
  const deadline = Date.now() + 2000;
  do {
    await new Promise(resolve => setTimeout(resolve, 25));
    latest = await (await fetch(url)).json();
  } while (latest.threadId !== otherThread && Date.now() < deadline);
  assert.equal(latest.threadId, otherThread);
  assert.equal(latest.outputTokens, 20);
  assert.equal(latest.source.selection, 'follow-latest');
  assert.equal(latest.source.file, 'rollout-2026-01-02-' + otherThread + '.jsonl');
});
