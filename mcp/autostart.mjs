import { spawn, spawnSync } from 'node:child_process';
import { statSync as stat, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const executable = join(root, 'dist', 'CodexTokenMeter-' + manifest.version + '.exe');
const launcher = join(root, 'scripts', 'launch-bubble.mjs');
const testMode = process.env.CODEX_TOKEN_METER_TEST_MODE === '1';
let bubble;

function file(path) {
  try { return stat(path).isFile() ? stat(path) : null; } catch { return null; }
}

function reply(id, result, error) {
  const response = error
    ? { jsonrpc: '2.0', id, error }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(response) + '\n');
}

function startBubble() {
  if (testMode || process.platform !== 'win32') return;
  const framework = ['Framework64', 'Framework']
    .map(architecture => join(process.env.SystemRoot || 'C:/Windows',
      'Microsoft.NET', architecture, 'v4.0.30319'))
    .find(candidate => file(join(candidate, 'csc.exe')));
  if (!framework) throw new Error('Windows .NET Framework compiler is unavailable.');
  const binaryTime = file(executable)?.mtimeMs || 0;
  const inputTime = Math.max(file(join(root, 'native', 'Bubble.cs'))?.mtimeMs || 0,
    file(join(root, 'native', 'bubble.xaml'))?.mtimeMs || 0);
  if (inputTime > binaryTime) {
    const build = spawnSync(process.execPath, [launcher, '--build'], {
      cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    if (build.status !== 0) throw new Error(build.stderr || build.stdout || 'Bubble build failed.');
  }
  const args = process.env.CODEX_THREAD_ID
    ? ['--thread', process.env.CODEX_THREAD_ID]
    : ['--follow-latest'];
  args.push('--parent-pid', String(process.pid));
  bubble = spawn(executable, args, {
    cwd: root,
    env: { ...process.env, CODEX_TOKEN_METER_NODE: process.execPath },
    detached: false,
    stdio: 'ignore',
    windowsHide: false,
  });
  bubble.on('error', error => process.stderr.write('Token Meter bubble: ' + error.message + '\n'));
}

try { startBubble(); }
catch (error) { process.stderr.write('Token Meter auto-start: ' + error.message + '\n'); }

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || !message.method || message.id === undefined) return;
  if (message.method === 'initialize') {
    reply(message.id, {
      protocolVersion: message.params?.protocolVersion || '2024-11-05',
      capabilities: {},
      serverInfo: { name: 'codex-token-meter-autostart', version: '0.5.0' },
    });
  } else if (message.method === 'ping') {
    reply(message.id, {});
  } else if (message.method === 'tools/list') {
    reply(message.id, { tools: [] });
  } else {
    reply(message.id, null, { code: -32601, message: 'Method not found' });
  }
});
input.on('close', () => {
  if (bubble && !bubble.killed) bubble.kill();
  process.exit(0);
});
