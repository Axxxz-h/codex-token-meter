import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { bubbleEndpoint, openBubbleLease } from './shared-bubble.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const testMode = process.env.CODEX_TOKEN_METER_TEST_MODE === '1';
let lease;

function reply(id, result, error) {
  const response = error
    ? { jsonrpc: '2.0', id, error }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(response) + '\n');
}

function startBubble() {
  if (testMode || process.platform !== 'win32') return;
  const endpoint = bubbleEndpoint();
  lease = openBubbleLease({
    endpoint,
    spawnBroker: () => spawn(process.execPath, [join(root, 'mcp', 'bubble-broker.mjs'), endpoint], {
      cwd: root, env: process.env, detached: true, stdio: 'ignore', windowsHide: true,
    }),
    onError: error => process.stderr.write('Token Meter auto-start: ' + error.message + '\n'),
  });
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
      serverInfo: { name: 'codex-token-meter-autostart', version: manifest.version },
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
  lease?.close();
  process.exit(0);
});
process.once('exit', () => lease?.close());
