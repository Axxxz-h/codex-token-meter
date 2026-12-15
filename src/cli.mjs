#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { startServer } from './server.mjs';

const help = [
  'Codex Token Meter · 本地用量面板',
  '',
  'node src/cli.mjs --latest',
  'node src/cli.mjs --follow-latest',
  'node src/cli.mjs --thread <会话 UUID>',
  'node src/cli.mjs --file <rollout.jsonl>',
  '',
  '--latest            启动时选择最新会话，之后固定跟踪该会话',
  '--follow-latest     自动切换到最近更新的会话',
  '--thread <UUID>     固定跟踪指定会话；默认读取 CODEX_THREAD_ID',
  '--file <path>       只读跟踪明确指定的 JSONL 文件',
  '--sessions-dir <p>  自定义 sessions 目录；默认 CODEX_HOME/sessions',
  '--port <0..65535>   默认 4317；0 表示自动选择空闲端口',
  '--json              以 JSON 输出启动链接，方便 Codex 面板启动器使用',
  '',
  '计数按 Codex 请求快照更新，不能代表逐 token 的即时生成速度。',
].join('\n');

async function main() {
  const { values } = parseArgs({
    options: {
      latest: { type: 'boolean' }, thread: { type: 'string' }, file: { type: 'string' },
      'follow-latest': { type: 'boolean' },
      'sessions-dir': { type: 'string' }, port: { type: 'string', default: '4317' },
      json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
    strict: true, allowPositionals: false,
  });
  if (values.help) { console.log(help); return; }
  if ([values.latest, values['follow-latest'], values.thread, values.file].filter(Boolean).length > 1) {
    throw new Error('--latest、--follow-latest、--thread 和 --file 只能选择一种。');
  }
  const threadId = values.thread || (!values.file && !values.latest && !values['follow-latest']
    ? process.env.CODEX_THREAD_ID : null);
  if (threadId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)) {
    throw new Error('--thread 必须是有效的会话 UUID。');
  }
  if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) {
    throw new Error('--port 必须是 0 到 65535 之间的整数。');
  }
  const service = await startServer({
    sessionFile: values.file ? resolve(values.file) : null,
    sessionsDir: values['sessions-dir'] ? resolve(values['sessions-dir']) : undefined,
    threadId, latest: Boolean(values.latest), port: Number(values.port),
    followLatest: Boolean(values['follow-latest']),
  });
  if (values.json) console.log(JSON.stringify({ type: 'ready', url: service.url }));
  else console.log([
    '', 'Codex Token Meter 已启动', '面板链接：' + service.url,
    '请打开上方完整链接；在 Codex 中可交给右侧预览面板打开。',
    '已知用量按请求快照更新。按 Ctrl+C 停止。', '',
  ].join('\n'));
  const stop = () => { void service.close().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch(error => {
  console.error(error.code === 'EADDRINUSE'
    ? '端口已被占用，请加上 --port 4318 或 --port 0。'
    : error.message);
  process.exitCode = 1;
});
