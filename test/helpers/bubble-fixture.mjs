import { appendFileSync, existsSync } from 'node:fs';

const audit = process.argv[2];
function record(type) {
  appendFileSync(audit, JSON.stringify({ type, pid: process.pid, parent: process.ppid }) + '\n');
}
record('start');
const gate = process.argv[3] === 'gate' ? setInterval(() => {
  if (existsSync(audit + '.ready')) {
    clearInterval(gate);
    process.stdout.write('{"type":"ready"}\n');
  }
}, 20) : null;
if (!gate) process.stdout.write('{"type":"ready"}\n');
process.stdin.resume();
let closing = false;
function close() {
  if (closing) return;
  closing = true;
  clearInterval(gate);
  record('closing');
  setTimeout(() => { record('stop'); process.exit(0); }, 180);
}
process.stdin.on('end', close);
