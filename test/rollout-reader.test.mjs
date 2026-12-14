import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeEvent, readRollout, findLatestRollout } from '../src/rollout-reader.mjs';
import { THREAD, event, usage, lines, sessionRecords, temporaryDirectory } from './fixtures.mjs';

test('normalization exports only lifecycle fields and verified counters', () => {
  const raw = usage(3000, 100, 20);
  raw.payload.message = 'PRIVATE CONTENT MUST NOT LEAK';
  const normalized = normalizeEvent(raw);
  assert.equal(normalized.inputTokens, 100);
  assert.equal(normalized.outputTokens, 20);
  assert.equal(normalized.hasContinuousOutput, false);
  assert.equal(normalized.reasoningIncluded, true);
  assert.equal(JSON.stringify(normalized).includes('PRIVATE'), false);
  assert.equal(normalizeEvent({ type: 'response_item', payload: { content: 'PRIVATE' } }), null);
});

test('invalid counters are rejected instead of producing nonsensical rates', () => {
  for (const input of [-1, '100', Infinity, null]) {
    assert.equal(normalizeEvent(usage(3000, input, 20)), null);
  }
});

test('completion duration is milliseconds and is not confused with epoch seconds', () => {
  const result = normalizeEvent(event('task_complete', 5100, {
    turn_id: 'a', started_at: 1, completed_at: 5, duration_ms: 4000,
    last_agent_message: 'PRIVATE',
  }));
  assert.equal(result.atMs, 5100);
  assert.equal(result.durationMs, 4000);
  assert.equal(result.status, 'completed');
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
});

test('tailing preserves incomplete lines and reads each completed record once', async t => {
  const dir = await temporaryDirectory(t);
  const file = join(dir, 'rollout.jsonl');
  const next = JSON.stringify(usage(5000, 200, 40));
  await writeFile(file, lines(sessionRecords()) + next.slice(0, 25));
  const first = await readRollout(file);
  assert.equal(first.events.length, 3);
  await appendFile(file, next.slice(25) + '\n');
  const second = await readRollout(file, first.cursor);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].outputTokens, 40);
  const third = await readRollout(file, second.cursor);
  assert.equal(third.events.length, 0);
});

test('truncation resets the cursor and malformed lines are skipped', async t => {
  const dir = await temporaryDirectory(t);
  const file = join(dir, 'rollout.jsonl');
  await writeFile(file, lines(sessionRecords()) + 'not json\n');
  const first = await readRollout(file);
  assert.equal(first.skippedLines, 1);
  await writeFile(file, lines([event('task_started', 6000, { turn_id: 'b' })]));
  const second = await readRollout(file, first.cursor);
  assert.equal(second.reset, true);
  assert.equal(second.events[0].taskId, 'b');
});

test('discovery selects newest rollout and can pin an exact thread', async t => {
  const dir = await temporaryDirectory(t);
  await mkdir(join(dir, 'nested'));
  const first = join(dir, 'rollout-2026-01-01-' + THREAD + '.jsonl');
  const second = join(dir, 'nested', 'rollout-2026-01-02-22222222-2222-4222-8222-222222222222.jsonl');
  await writeFile(first, '');
  await writeFile(second, '');
  await utimes(first, 1000, 1000);
  await utimes(second, 2000, 2000);
  assert.equal(await findLatestRollout(dir), second);
  assert.equal(await findLatestRollout(dir, { threadId: THREAD }), first);
});
