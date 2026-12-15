import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { THREAD, lines, event, sessionRecords, temporaryDirectory } from './fixtures.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
test('native bubble renders verified counters without relying on PowerShell scripts', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const dir = await temporaryDirectory(t);
  const fixtureDir = join(dir, 'session with spaces & 中文');
  await mkdir(fixtureDir);
  const file = join(fixtureDir, 'rollout.jsonl');
  await writeFile(file, lines([
    ...sessionRecords(),
    event('task_complete', 5000, { turn_id: 'a', duration_ms: 4000 }),
  ]));
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', [
    '/d', '/c', join(root, 'start-bubble.cmd'),
    '--check', '--session-file', file,
  ], { cwd: root, encoding: 'utf8', timeout: 25000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  const diagnostic = result.stdout.split(/\r?\n/).find(line => line.trim().startsWith('{'));
  assert.ok(diagnostic, 'Native launcher must provide its diagnostic result');
  const data = JSON.parse(diagnostic);
  assert.equal(data.WindowType, 'System.Windows.Window');
  assert.equal(data.WindowStyle, 'None');
  assert.equal(data.Topmost, true);
  assert.equal(data.OutputRateText, '5.0');
  assert.equal(data.TotalRateText, '30.0');
  assert.equal(data.InputCountText, '100');
  assert.equal(data.OutputCountText, '20');
  assert.equal(data.ThreadId, THREAD);
  assert.ok(data.ExpandedHeight > data.CollapsedHeight);
  assert.equal(data.DetailsFit, true, 'Expanded details must fit without clipping');
  await assert.rejects(fetch('http://127.0.0.1:' + data.BackendPort + '/api/state', {
    signal: AbortSignal.timeout(2000),
  }), 'The native window must stop the backend process it owns');
});

test('native launcher rejects conflicting session tracking modes', {
  skip: process.platform !== 'win32', timeout: 30000,
}, () => {
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', [
    '/d', '/c', join(root, 'start-bubble.cmd'), '--check', '--latest', '--follow-latest',
  ], { cwd: root, encoding: 'utf8', timeout: 25000, windowsHide: true });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.trim(), 'Invalid session selection must explain the error');
});
