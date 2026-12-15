import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, mkdir, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = join(root, 'mcp', 'autostart.mjs');

test('plugin enables the MCP startup entry by default', async () => {
  const config = JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8'));
  const startup = config.mcpServers.codex_token_meter_autostart;
  assert.equal(startup.enabled, true);
  assert.equal(startup.args[0], '-e');
  assert.equal(JSON.stringify(startup).includes('${PLUGIN_ROOT}'), false);
  assert.equal(startup.cwd, undefined);
});

test('Codex startup MCP server stays silent and answers its protocol', async t => {
  await mkdir(join(root, 'work'), { recursive: true });
  const home = await mkdtemp(join(root, 'work', 'startup-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  const cached = join(home, 'plugins/cache/codex-token-meter-marketplace/codex-token-meter', version);
  await mkdir(join(cached, 'mcp'), { recursive: true });
  await copyFile(server, join(cached, 'mcp/autostart.mjs'));
  await copyFile(join(root, 'mcp/shared-bubble.mjs'), join(cached, 'mcp/shared-bubble.mjs'));
  await copyFile(join(root, 'package.json'), join(cached, 'package.json'));
  const config = JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8'));
  const child = spawn(process.execPath, config.mcpServers.codex_token_meter_autostart.args, {
    cwd: home,
    env: { ...process.env, CODEX_HOME: home, CODEX_TOKEN_METER_TEST_MODE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => { if (!child.killed) child.kill(); });
  const pending = new Map();
  let buffer = '';
  let nextId = 0;
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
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
        reject(new Error('MCP request timed out: ' + method + ' ' + errors));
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
