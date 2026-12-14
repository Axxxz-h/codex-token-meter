import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const count = value => Number.isSafeInteger(value) && value >= 0;
const optionalCount = value => count(value) ? value : 0;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export function normalizeEvent(record) {
  if (!record || typeof record !== 'object') return null;
  const atMs = Date.parse(record.timestamp);
  if (!Number.isFinite(atMs)) return null;
  const payload = record.payload;
  if (!payload || typeof payload !== 'object') return null;
  if (record.type === 'session_meta' && typeof payload.id === 'string') {
    return { kind: 'session', atMs, threadId: payload.id };
  }
  if (record.type !== 'event_msg') return null;
  const taskId = typeof payload.turn_id === 'string' ? payload.turn_id : null;
  if (payload.type === 'task_started' && taskId) {
    return { kind: 'task', status: 'running', atMs, taskId };
  }
  const endings = {
    task_complete: payload.status === 'failed' ? 'failed' : 'completed',
    turn_aborted: 'cancelled', task_cancelled: 'cancelled', task_failed: 'failed',
  };
  if (Object.hasOwn(endings, payload.type)) {
    return {
      kind: 'task', status: endings[payload.type], atMs, taskId,
      durationMs: Number.isFinite(payload.duration_ms) && payload.duration_ms >= 0
        ? payload.duration_ms : null,
    };
  }
  if (payload.type !== 'token_count') return null;
  const usage = payload.info?.total_token_usage;
  if (!usage || !count(usage.input_tokens) || !count(usage.output_tokens)) return null;
  return {
    kind: 'usage', atMs, taskId,
    inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    cachedInputTokens: optionalCount(usage.cached_input_tokens),
    reasoningOutputTokens: optionalCount(usage.reasoning_output_tokens),
    reasoningIncluded: typeof payload.info.last_usage_includes_reasoning === 'boolean'
      ? payload.info.last_usage_includes_reasoning : null,
    hasContinuousOutput: false,
  };
}

export async function findLatestRollout(sessionsDir, { threadId } = {}) {
  let best = null;
  let bestTime = -Infinity;
  async function visit(directory) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile() && entry.name.startsWith('rollout')
          && entry.name.endsWith('.jsonl')
          && (!threadId || entry.name.toLowerCase().endsWith('-' + threadId.toLowerCase() + '.jsonl'))) {
        let details;
        try { details = await stat(path); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (details.mtimeMs > bestTime || (details.mtimeMs === bestTime && path > best)) {
          best = path;
          bestTime = details.mtimeMs;
        }
      }
    }
  }
  await visit(sessionsDir);
  return best;
}

export async function readRollout(path, cursor) {
  const file = await open(path, 'r');
  try {
    const details = await file.stat();
    const fileId = String(details.dev) + ':' + String(details.ino);
    const reset = Boolean(cursor
      && (cursor.offset > details.size || cursor.fileId !== fileId));
    let offset = reset ? 0 : (cursor?.offset ?? 0);
    let pending = reset ? Buffer.alloc(0) : (cursor?.pending ?? Buffer.alloc(0));
    let dropping = reset ? false : (cursor?.dropping ?? false);
    const events = [];
    let skippedLines = 0;
    while (offset < details.size) {
      const chunk = Buffer.alloc(Math.min(1024 * 1024, details.size - offset));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      const combined = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      const newline = combined.lastIndexOf(10);
      if (newline === -1) {
        if (dropping || combined.length > MAX_LINE_BYTES) {
          if (!dropping) skippedLines++;
          dropping = true;
          pending = Buffer.alloc(0);
        } else {
          pending = combined;
        }
        continue;
      }
      let complete = combined.subarray(0, newline + 1);
      if (dropping) {
        complete = complete.subarray(complete.indexOf(10) + 1);
        dropping = false;
      }
      for (const line of complete.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) { skippedLines++; continue; }
        try {
          const event = normalizeEvent(JSON.parse(line));
          if (event) events.push(event);
        } catch { skippedLines++; }
      }
      pending = Buffer.from(combined.subarray(newline + 1));
    }
    return {
      events, cursor: { offset, pending, fileId, dropping },
      reset, skippedLines,
    };
  } finally {
    await file.close();
  }
}
