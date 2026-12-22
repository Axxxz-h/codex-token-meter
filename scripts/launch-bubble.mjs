import { spawn, spawnSync } from 'node:child_process';
import { mkdir, rmdir, stat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const executable = join(root, 'dist', 'CodexTokenMeter-' + manifest.version + '.exe');
const source = join(root, 'native', 'Bubble.cs');
const glass = join(root, 'native', 'Glass.cs');
const effect = join(root, 'native', 'RimEffect.cs');
const sampler = join(root, 'native', 'EdgeSampler.cs');
const shader = join(root, 'native', 'Rim.hlsl');
const xaml = join(root, 'native', 'bubble.xaml');

async function main() {
  if (process.platform !== 'win32') throw new Error('The native bubble requires Windows.');
  const windows = process.env.SystemRoot || 'C:/Windows';
  const candidates = ['Framework64', 'Framework'].map(architecture =>
    join(windows, 'Microsoft.NET', architecture, 'v4.0.30319'));
  let framework;
  for (const candidate of candidates) {
    if (await stat(join(candidate, 'csc.exe')).then(() => true, () => false)) {
      framework = candidate;
      break;
    }
  }
  if (!framework) throw new Error('The Windows .NET Framework compiler is unavailable.');
  const binaryTime = await stat(executable).then(info => info.mtimeMs, () => 0);
  const inputTime = Math.max(...await Promise.all([source, glass, effect, sampler, shader, xaml].map(async f => (await stat(f)).mtimeMs)));
  if (inputTime > binaryTime) {
    await mkdir(dirname(executable), { recursive: true });
    const lock = join(dirname(executable), '.CodexTokenMeter-build.lock');
    let acquired = false;
    const deadline = Date.now() + 30000;
    while (!acquired) {
      try {
        await mkdir(lock);
        acquired = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (await stat(executable).then(info => info.mtimeMs, () => 0) >= inputTime) break;
        if (Date.now() >= deadline) throw new Error('Timed out waiting for the native bubble build.');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    if (acquired) try {
    const references = [
      'System.dll', 'System.Core.dll', 'System.Xaml.dll',
      'System.Net.Http.dll', 'System.Web.Extensions.dll',
      'WPF/WindowsBase.dll', 'WPF/PresentationCore.dll', 'WPF/PresentationFramework.dll',
    ].map(name => '/reference:' + join(framework, name));
    const build = spawnSync(join(framework, 'csc.exe'), [
      '/nologo', '/target:winexe', '/optimize+', '/codepage:65001', '/utf8output',
      '/out:' + executable, '/resource:' + xaml + ',CodexTokenMeter.Bubble.xaml',
      '/resource:' + shader + ',TokenMeter.Rim.hlsl',
      ...references, source, glass, effect, sampler,
    ], { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (build.status !== 0) {
      throw new Error(build.stdout || build.stderr || String(build.error));
    }
    } finally {
      await rmdir(lock).catch(() => {});
    }
  }
  const args = process.argv.slice(2);
  if (args.includes('--build')) {
    console.log(executable);
    return;
  }
  const env = { ...process.env, CODEX_TOKEN_METER_NODE: process.execPath };
  if (args.includes('--check')) {
    const result = spawnSync(executable, args, {
      cwd: root, env, encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.status ?? 1;
    if (result.error) console.error(result.error.message);
    return;
  }
  const child = spawn(executable, args, {
    cwd: root, env, detached: true, stdio: 'ignore', windowsHide: false,
  });
  child.on('error', error => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.unref();
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
