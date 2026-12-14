import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetricsState, applySnapshot, getView } from '../src/metrics.mjs';

const totals = (inputTokens, outputTokens) => ({
  inputTokens, outputTokens, cachedInputTokens: 0, reasoningOutputTokens: 0,
});
function send(state, kind, atMs, fields = {}) {
  return applySnapshot(state, { kind, atMs, ...fields }).state;
}
function running() {
  let state = createMetricsState({ wallNow: 0, monotonicNow: 0 });
  state = send(state, 'usage', 0, totals(1000, 100));
  return send(state, 'task', 1000, { taskId: 'a', status: 'running' });
}

test('subtracts the thread baseline and does not add cache or reasoning twice', () => {
  const state = send(running(), 'usage', 3000, {
    ...totals(1100, 120), cachedInputTokens: 80, reasoningOutputTokens: 10,
    reasoningIncluded: true,
  });
  const view = getView(state, 3000);
  assert.equal(view.inputTokens, 100);
  assert.equal(view.outputTokens, 20);
  assert.equal(view.totalTokens, 120);
  assert.equal(view.averageTotalTokensPerSecond, 60);
  assert.equal(view.averageOutputTokensPerSecond, 10);
  assert.equal(view.outputTokensPerSecond, null);
  assert.equal(view.outputRateAvailable, false);
});

test('duplicate snapshots do not refresh usage freshness or double count', () => {
  let state = send(running(), 'usage', 3000, totals(1100, 120));
  state = send(state, 'usage', 4000, totals(1100, 120));
  const view = getView(state, 20000);
  assert.equal(view.totalTokens, 120);
  assert.equal(view.lastUpdatedAt, 3000);
  assert.equal(view.stale, true);
});

test('each task starts from zero while preserving the thread baseline', () => {
  let state = send(running(), 'usage', 3000, totals(1100, 120));
  state = send(state, 'task', 5000, { taskId: 'b', status: 'running' });
  state = send(state, 'usage', 7000, totals(1200, 150));
  assert.equal(getView(state, 7000).inputTokens, 100);
  assert.equal(getView(state, 7000).outputTokens, 30);
});

test('older usage records cannot move cumulative counters backwards', () => {
  let state = send(running(), 'usage', 3000, totals(1100, 120));
  state = send(state, 'usage', 2000, totals(1050, 110));
  assert.equal(getView(state, 4000).totalTokens, 120);
  assert.equal(getView(state, 4000).partial, false);
});

test('counter resets preserve verified counts and flag incomplete totals', () => {
  let state = send(running(), 'usage', 3000, totals(1100, 120));
  state = send(state, 'usage', 4000, totals(5, 2));
  state = send(state, 'usage', 5000, totals(15, 5));
  const view = getView(state, 5000);
  assert.equal(view.inputTokens, 110);
  assert.equal(view.outputTokens, 23);
  assert.equal(view.partial, true);
});

test('completed task rates freeze and use reported task duration', () => {
  let state = send(running(), 'usage', 3000, totals(1100, 120));
  state = send(state, 'task', 5100, {
    taskId: 'a', status: 'completed', durationMs: 4000,
  });
  const view = getView(state, 500000);
  assert.equal(view.status, 'completed');
  assert.equal(view.elapsedSeconds, 4);
  assert.equal(view.averageTotalTokensPerSecond, 30);
  assert.equal(view.stale, false);
});

test('unrelated completion cannot finish the selected task', () => {
  const state = send(running(), 'task', 3000, { taskId: 'other', status: 'completed' });
  assert.equal(getView(state, 3000).status, 'running');
});

test('duplicate completion cannot change a frozen duration', () => {
  let state = send(running(), 'usage', 3000, totals(1100, 120));
  state = send(state, 'task', 5000, { taskId: 'a', status: 'completed', durationMs: 4000 });
  state = send(state, 'task', 9000, { taskId: 'a', status: 'completed' });
  assert.equal(getView(state, 10000).elapsedSeconds, 4);
});

test('zero elapsed time never creates Infinity or NaN', () => {
  const state = send(running(), 'usage', 1000, totals(1100, 120));
  assert.equal(getView(state, 1000).averageTotalTokensPerSecond, null);
});

test('missing history is not misrepresented as task usage', () => {
  let state = createMetricsState({ wallNow: 0, monotonicNow: 0 });
  state = send(state, 'task', 1000, { taskId: 'a', status: 'running' });
  state = send(state, 'usage', 2000, totals(9000, 900));
  const view = getView(state, 2000);
  assert.equal(view.totalTokens, 0);
  assert.equal(view.hasUsage, false);
  assert.equal(view.partial, true);
});

test('session metadata establishes the zero baseline of a new session', () => {
  let state = createMetricsState({ wallNow: 0, monotonicNow: 0 });
  state = send(state, 'session', 0, { threadId: 'fixture-thread' });
  state = send(state, 'task', 1000, { taskId: 'a', status: 'running' });
  state = send(state, 'usage', 3000, totals(100, 20));
  assert.equal(getView(state, 3000).totalTokens, 120);
});

test('elapsed time is derived from the monotonic clock anchor', () => {
  let state = createMetricsState({ wallNow: 100000, monotonicNow: 500 });
  state = send(state, 'session', 99999, { threadId: 'fixture-thread' });
  state = send(state, 'task', 100000, { taskId: 'a', status: 'running' });
  state = send(state, 'usage', 101000, totals(100, 20));
  assert.equal(getView(state, 2500).elapsedSeconds, 2);
});

test('continuous capability needs actual samples inside the rolling window', () => {
  let state = createMetricsState({ wallNow: 0, monotonicNow: 0 });
  state = send(state, 'session', 0, { threadId: 'fixture-thread' });
  state = send(state, 'task', 0, { taskId: 'a', status: 'running' });
  state = send(state, 'usage', 1000, { ...totals(100, 10), hasContinuousOutput: true });
  state = send(state, 'usage', 6000, { ...totals(200, 60), hasContinuousOutput: true });
  assert.equal(getView(state, 6000).outputTokensPerSecond, 10);
  assert.equal(getView(state, 12000).outputTokensPerSecond, null);
});
