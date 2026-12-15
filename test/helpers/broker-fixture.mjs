import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBubbleBroker } from '../../mcp/shared-bubble.mjs';

const [endpoint, audit, grace, mode] = process.argv.slice(2);
const result = await startBubbleBroker({
  endpoint, graceMs: Number(grace),
  launchBubble: () => {
    if (audit === 'fail') throw new Error('simulated launch failure');
    const child = spawn(process.execPath,
      [fileURLToPath(new URL('./bubble-fixture.mjs', import.meta.url)), audit, mode || 'normal'],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const ready = new Promise((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('exit', () => reject(new Error('Window exited before ready')));
    });
    void ready.catch(() => {});
    return { child, ready };
  },
});
if (result) await result.closed;
