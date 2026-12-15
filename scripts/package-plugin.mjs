import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, '.codex-plugin/plugin.json'), 'utf8'));
const name = manifest.name + '-' + manifest.version + '-windows-plugin';
const output = join(root, 'release');
const stage = join(output, name);
await mkdir(stage, { recursive: true });
const included = [
  '.codex-plugin', '.agents', 'skills', 'native', 'scripts', 'src', 'public', 'mcp', '.mcp.json',
  'start-bubble.cmd', 'package.json', 'README.md', 'PRIVACY.md', 'test', 'docs',
];
for (const item of included) {
  await cp(join(root, item), join(stage, item), { recursive: true });
}
const build = spawnSync(process.execPath, [join(root, 'scripts/launch-bubble.mjs'), '--build'], {
  cwd: root, encoding: 'utf8', windowsHide: true,
});
if (build.status !== 0) throw new Error(build.stderr || build.stdout || 'Native build failed');
await mkdir(join(stage, 'dist'), { recursive: true });
await cp(build.stdout.trim(),
  join(stage, 'dist/CodexTokenMeter-' + manifest.version + '.exe'));
const fileList = [];
async function inventory(dir, prefix = '') {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix + item.name;
    if (item.isDirectory()) await inventory(join(dir, item.name), relative + '/');
    else fileList.push(relative);
  }
}
await inventory(stage);
if (fileList.some(file => /\.(jsonl|token|pem|key|log)$/i.test(file) || file.includes('auth.json'))) {
  throw new Error('Unexpected private/runtime file in release');
}
await writeFile(join(stage, 'PACKAGE-FILES.txt'), fileList.sort().join('\n') + '\n');
const zip = join(output, name + '.zip');
const archived = spawnSync('tar.exe', ['-a', '-cf', zip, '-C', output, name], {
  encoding: 'utf8', windowsHide: true,
});
if (archived.status !== 0) throw new Error(archived.stderr || 'ZIP creation failed');
const digest = createHash('sha256').update(await readFile(zip)).digest('hex');
await writeFile(zip + '.sha256', digest + '  ' + name + '.zip\n');
console.log(JSON.stringify({ archive: zip, sha256: digest, packagedFiles: fileList.length }));
