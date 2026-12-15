import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = join(root, 'mcp', 'autostart.mjs');

test('plugin enables the MCP startup entry by default', async () => {
  const config = JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8'));
  const startup = config.mcpServers.codex_token_meter_autostart;
  assert.equal(startup.enabled, true);
  assert.deepEqual(startup.args, ['mcp/autostart.mjs']);
  assert.equal(startup.cwd, '${PLUGIN_ROOT}');
});

test('Codex startup MCP server stays silent and answers its protocol', async t => {
  const child = spawn(process.execPath, [server], {
    cwd: root,
    env: { ...process.env, CODEX_TOKEN_METER_TEST_MODE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => { if (!child.killed) child.kill(); });
  const pending = new Map();
  let buffer = '';
  let nextId = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      const done = pending.get(message.id);
      if (done) { pending.delete(message.id); done(message); }
    }
  });
  function request(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('MCP request timed out: ' + method));
      }, 2000);
      pending.set(id, message => { clearTimeout(timeout); resolve(message); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  const initialized = await request('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(initialized.result.serverInfo.name, 'codex-token-meter-autostart');
  assert.deepEqual((await request('tools/list')).result.tools, []);
  assert.deepEqual((await request('ping')).result, {});
  child.stdin.end();
  await new Promise((resolve, reject) => {
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('MCP exited: ' + code)));
    child.once('error', reject);
  });
});
