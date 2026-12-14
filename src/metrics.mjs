import { performance } from 'node:perf_hooks';

const emptyCounts = () => ({
  inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0,
});
const validCount = value => Number.isSafeInteger(value) && value >= 0;

export function createMetricsState({
  wallNow = Date.now(), monotonicNow = performance.now(),
} = {}) {
  return {
    clock: { wall: wallNow, monotonic: monotonicNow },
    threadId: null, taskId: null, status: 'waiting', startedAt: null,
    endedAt: null, durationMs: null, previous: null, previousAt: -Infinity,
    counts: emptyCounts(), hasUsage: false, partial: false,
    lastUpdatedAt: null, samples: [], continuous: false, reasoningIncluded: null,
  };
}

export function getView(state, monotonicNow = performance.now()) {
  const now = state.clock.wall + Math.max(0, monotonicNow - state.clock.monotonic);
  const elapsedMs = state.startedAt === null ? 0
    : state.durationMs ?? Math.max(0, (state.endedAt ?? now) - state.startedAt);
  const elapsedSeconds = elapsedMs / 1000;
  const stale = state.status === 'running' && state.hasUsage
    && now - state.lastUpdatedAt > 15000;
  const samples = state.samples.filter(sample => sample.atMs >= now - 5000);
  const first = samples[0];
  const last = samples.at(-1);
  const outputRateAvailable = Boolean(
    state.status === 'running' && state.continuous && !stale
    && first && last && last.atMs > first.atMs,
  );
  const totalTokens = state.counts.inputTokens + state.counts.outputTokens;
  const canAverage = state.hasUsage && elapsedSeconds > 0;
  return {
    schemaVersion: 1, threadId: state.threadId, taskId: state.taskId,
    status: state.status, startedAt: state.startedAt, endedAt: state.endedAt,
    elapsedSeconds, ...state.counts, totalTokens,
    averageTotalTokensPerSecond: canAverage ? totalTokens / elapsedSeconds : null,
    averageOutputTokensPerSecond: canAverage ? state.counts.outputTokens / elapsedSeconds : null,
    outputTokensPerSecond: outputRateAvailable
      ? (last.outputTokens - first.outputTokens) * 1000 / (last.atMs - first.atMs)
      : null,
    outputRateAvailable, hasUsage: state.hasUsage, partial: state.partial,
    stale, lastUpdatedAt: state.lastUpdatedAt,
    reasoningIncluded: state.reasoningIncluded, samplingMode: 'request-snapshots',
  };
}

export function applySnapshot(state, event) {
  let next = state;
  if (!event || !Number.isFinite(event.atMs)) {
    return { state, view: getView(state) };
  }
  if (event.kind === 'session') {
    next = {
      ...state, threadId: event.threadId,
      previous: state.previous ?? (state.taskId === null ? emptyCounts() : null),
    };
  } else if (event.kind === 'task' && event.status === 'running') {
    if (event.taskId && event.taskId !== state.taskId
        && (state.startedAt === null || event.atMs >= state.startedAt)) {
      next = {
        ...state, taskId: event.taskId, status: 'running', startedAt: event.atMs,
        endedAt: null, durationMs: null, counts: emptyCounts(), hasUsage: false,
        partial: false, lastUpdatedAt: null, continuous: false, reasoningIncluded: null,
        samples: [{ atMs: event.atMs, outputTokens: 0 }],
      };
    }
  } else if (event.kind === 'task' && state.taskId && state.status === 'running'
      && (!event.taskId || event.taskId === state.taskId)
      && event.atMs >= state.startedAt
      && ['completed', 'cancelled', 'failed'].includes(event.status)) {
    next = {
      ...state, status: event.status, endedAt: event.atMs,
      durationMs: Number.isFinite(event.durationMs) && event.durationMs >= 0
        ? event.durationMs : event.atMs - state.startedAt,
      continuous: false,
    };
  } else if (event.kind === 'usage'
      && validCount(event.inputTokens) && validCount(event.outputTokens)
      && event.atMs >= state.previousAt) {
    const current = {
      inputTokens: event.inputTokens, outputTokens: event.outputTokens,
      cachedInputTokens: validCount(event.cachedInputTokens) ? event.cachedInputTokens : 0,
      reasoningOutputTokens: validCount(event.reasoningOutputTokens) ? event.reasoningOutputTokens : 0,
    };
    next = { ...state, previous: current, previousAt: event.atMs };
    if (state.taskId && event.atMs >= state.startedAt
        && (!event.taskId || event.taskId === state.taskId)) {
      if (!state.previous) {
        next.partial = true;
      } else if (current.inputTokens < state.previous.inputTokens
          || current.outputTokens < state.previous.outputTokens) {
        next.partial = true;
      } else {
        const inputDelta = current.inputTokens - state.previous.inputTokens;
        const outputDelta = current.outputTokens - state.previous.outputTokens;
        if (inputDelta > 0 || outputDelta > 0) {
          const counts = {
            inputTokens: state.counts.inputTokens + inputDelta,
            outputTokens: state.counts.outputTokens + outputDelta,
            cachedInputTokens: state.counts.cachedInputTokens
              + Math.max(0, current.cachedInputTokens - state.previous.cachedInputTokens),
            reasoningOutputTokens: state.counts.reasoningOutputTokens
              + Math.max(0, current.reasoningOutputTokens - state.previous.reasoningOutputTokens),
          };
          next = {
            ...next, counts, hasUsage: true, lastUpdatedAt: event.atMs,
            continuous: event.hasContinuousOutput === true,
            reasoningIncluded: typeof event.reasoningIncluded === 'boolean'
              ? event.reasoningIncluded : state.reasoningIncluded,
            samples: [...state.samples.filter(sample => sample.atMs >= event.atMs - 5000),
              { atMs: event.atMs, outputTokens: counts.outputTokens }],
          };
        }
      }
    }
  }
  return { state: next, view: getView(next) };
}
