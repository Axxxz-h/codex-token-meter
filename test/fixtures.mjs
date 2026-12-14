import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep, join } from 'node:path';

export const THREAD = '11111111-1111-4111-8111-111111111111';
export const row = (type, timestamp, payload) => ({ type, timestamp, payload });
export const event = (type, at, rest = {}) =>
  row('event_msg', new Date(at).toISOString(), { type, ...rest });
export const usage = (at, input, output) => event('token_count', at, {
  info: {
    total_token_usage: {
      input_tokens: input, output_tokens: output, cached_input_tokens: 0,
      reasoning_output_tokens: 0, total_tokens: input + output,
    },
    last_usage_includes_reasoning: true,
  },
});
export const lines = records => records.map(record => JSON.stringify(record)).join('\n') + '\n';
export function sessionRecords() {
  return [
    row('session_meta', '1970-01-01T00:00:00.000Z', { id: THREAD }),
    event('task_started', 1000, { turn_id: 'a' }),
    usage(3000, 100, 20),
  ];
}
export async function temporaryDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-token-meter-'));
  t.after(async () => {
    const root = resolve(tmpdir()) + sep;
    if (!resolve(dir).startsWith(root)) throw new Error('Unexpected cleanup path');
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
