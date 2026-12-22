import { spawn, spawnSync } from 'node:child_process';
import { statSync as stat, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBubbleBroker } from './shared-bubble.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const executable = join(root, 'dist', 'CodexTokenMeter-' + manifest.version + '.exe');

function file(path) {
  try { return stat(path).isFile() ? stat(path) : null; } catch { return null; }
}

function waitForReady(child) {
  return new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    let settled = false;
    const timeout = setTimeout(() => finish(new Error('The native token bubble did not become ready.')), 35000);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error); else resolve();
    }
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4096); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 4096) { finish(new Error('Invalid native bubble startup response.')); return; }
      const newline = output.indexOf('\n');
      if (newline < 0) return;
      try {
        if (JSON.parse(output.slice(0, newline)).type !== 'ready') throw new Error('Invalid native bubble startup response.');
        finish();
      } catch (error) { finish(error); }
    });
    child.once('error', finish);
    child.once('exit', code => finish(new Error(errors.trim() || 'The native token bubble exited before it was ready (' + code + ').')));
  });
}

function launchBubble() {
  const binaryTime = file(executable)?.mtimeMs || 0;
  const inputTime = Math.max(...['Bubble.cs', 'Glass.cs', 'EdgeSampler.cs', 'RimEffect.cs', 'Rim.hlsl', 'bubble.xaml']
    .map(name => file(join(root, 'native', name))?.mtimeMs || 0));
  if (!binaryTime || inputTime > binaryTime) {
    const build = spawnSync(process.execPath, [join(root, 'scripts', 'launch-bubble.mjs'), '--build'], {
      cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    if (build.status !== 0) throw new Error(build.stderr || build.stdout || 'Bubble build failed.');
  }
  const child = spawn(executable, ['--follow-latest', '--parent-pid', String(process.pid),
    '--host-stdin', '--singleton', process.argv[2]], {
    cwd: root,
    env: { ...process.env, CODEX_TOKEN_METER_NODE: process.execPath },
    detached: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: false,
  });
  return { child, ready: waitForReady(child) };
}

try {
  const broker = await startBubbleBroker({ endpoint: process.argv[2], launchBubble });
  if (broker) await broker.closed;
} catch (error) {
  process.stderr.write('Token Meter broker: ' + error.message + '\n');
  process.exitCode = 1;
}
