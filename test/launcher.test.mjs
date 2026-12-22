import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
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
  assert.equal(data.TokenTotal, '120 tokens');
  assert.equal(data.UsageVisible, true);
  assert.equal(data.InputWeight, 100);
  assert.equal(data.OutputWeight, 20);
  assert.equal(data.ExpandedAngle, 180);
  assert.equal(data.CollapsedAngle, 0);
  assert.equal(data.LensRendered, !data.HighContrast);
  assert.equal(data.TransparentWindow, true);
  assert.equal(data.ShaderReady, true);
  assert.equal(data.SamplingDuringCheck, false);
  if (!data.HighContrast) {
    assert.deepEqual(data.RestingAlpha, [26, 26, 26]);
    assert.deepEqual(data.CollapsedAlpha, data.RestingAlpha);
    assert.deepEqual(data.PressedAlpha, data.RestingAlpha);
  }
  assert.ok(data.ExpandedHeight > data.CollapsedHeight);
  assert.equal(data.DetailsFit, true, 'Expanded details must fit without clipping');
  await assert.rejects(fetch('http://127.0.0.1:' + data.BackendPort + '/api/state', {
    signal: AbortSignal.timeout(2000),
  }), 'The native window must stop the backend process it owns');
});

test('native bubble leaves the distribution empty while waiting for a snapshot', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const file = join(await temporaryDirectory(t), 'rollout.jsonl');
  await writeFile(file, lines(sessionRecords().slice(0, 2)));
  const result = spawnSync(process.execPath, [
    join(root, 'scripts/launch-bubble.mjs'), '--check', '--session-file', file,
  ], { cwd: root, encoding: 'utf8', timeout: 25000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout.trim());
  assert.equal(data.UsageVisible, false);
  assert.equal(data.TokenTotal, '');
  assert.equal(data.DetailsFit, true);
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

test('native bubble closes normally when its shared host closes stdin', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const dir = await temporaryDirectory(t);
  const file = join(dir, 'rollout.jsonl');
  await writeFile(file, lines(sessionRecords()));
  const result = spawnSync(process.execPath, [
    join(root, 'scripts/launch-bubble.mjs'), '--check', '--host-stdin', '--singleton', file,
    '--session-file', file,
  ], { cwd: root, encoding: 'utf8', timeout: 25000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  const data = JSON.parse(result.stdout.trim());
  await assert.rejects(fetch('http://127.0.0.1:' + data.BackendPort + '/api/state', {
    signal: AbortSignal.timeout(2000),
  }));
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  const child = spawn(join(root, 'dist', 'CodexTokenMeter-' + version + '.exe'), [
    '--host-stdin', '--session-file', file,
  ], {
    cwd: root, env: { ...process.env, CODEX_TOKEN_METER_NODE: process.execPath },
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(15000) });
  const output = readline.createInterface({ input: child.stdout });
  const [ready] = await once(output, 'line', { signal: AbortSignal.timeout(10000) });
  assert.equal(JSON.parse(ready).type, 'ready', errors);
  assert.equal(child.exitCode, null, 'Shared bubble must stay alive while its host pipe is open');
  child.stdin.end();
  const [code] = await exited;
  assert.equal(code, 0, 'EOF must close through the normal window cleanup path: ' + errors);
});

test('native singleton waits for the old window to finish before showing a replacement', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const dir = await temporaryDirectory(t);
  const file = join(dir, 'rollout.jsonl');
  await writeFile(file, lines(sessionRecords()));
  const build = spawnSync(process.execPath, [join(root, 'scripts/launch-bubble.mjs'), '--build'], {
    cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
  assert.equal(build.status, 0, build.stderr);
  const start = () => {
    const child = spawn(build.stdout.trim(), [
      '--host-stdin', '--singleton', dir, '--session-file', file,
    ], {
      cwd: root, env: { ...process.env, CODEX_TOKEN_METER_NODE: process.execPath },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const output = readline.createInterface({ input: child.stdout });
    const ready = once(output, 'line', { signal: AbortSignal.timeout(15000) });
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(20000) });
    void ready.catch(() => {});
    void exited.catch(() => {});
    return { child, ready, exited, errors: () => errors };
  };
  const first = start();
  assert.equal(JSON.parse((await first.ready)[0]).type, 'ready', first.errors());
  const next = start();
  let nextReady = false;
  void next.ready.then(() => { nextReady = true; }, () => {});
  await delay(2000);
  assert.equal(nextReady, false, 'Two native windows with the same scope must never both be ready');
  assert.equal(next.child.exitCode, null, next.errors());
  first.child.stdin.end();
  assert.equal((await first.exited)[0], 0, first.errors());
  assert.equal(JSON.parse((await next.ready)[0]).type, 'ready', next.errors());
  next.child.stdin.end();
  assert.equal((await next.exited)[0], 0, next.errors());
});
