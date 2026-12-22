import { packager } from '@electron/packager';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneReleases } from './release-retention.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This packaging path currently verifies Windows x64 only.');
if (!process.env.npm_execpath) throw new Error('Run npm run package:desktop so the trusted npm CLI is explicit.');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function cleanSourceCommit() {
  const git = args => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, windowsHide: true
  }).trim();
  try {
    if (git(['rev-parse', '--show-prefix']) || git(['status', '--porcelain', '--untracked-files=normal'])) return null;
    const commit = git(['rev-parse', '--verify', 'HEAD']);
    return /^[a-f0-9]{40,64}$/.test(commit) ? commit : null;
  } catch { return null; }
}
const sourceCommit = cleanSourceCommit();
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const icon = join(root, 'assets', 'agiledev.ico');
if (!existsSync(icon)) throw new Error('assets/agiledev.ico is missing; run node scripts/brand-icon.mjs.');

// Reuse persistent package caches (npm cache, official Node runtime archive, and prebuilt production node_modules)
// instead of downloading and keeping a full copy of everything on every build.
const cacheRoot = resolve(process.env.AGILEDEV_PACKAGE_CACHE || join(root, '.cache', 'package'));
const npmCacheDir = join(cacheRoot, 'npm-cache');
const runtimeCacheDir = join(cacheRoot, 'runtime');
const depsCacheRoot = join(cacheRoot, 'service-deps');
mkdirSync(npmCacheDir, { recursive: true });
mkdirSync(runtimeCacheDir, { recursive: true });
mkdirSync(depsCacheRoot, { recursive: true });

const stage = mkdtempSync(join(tmpdir(), 'agiledev-package-'));
try {
  const app = join(stage, 'app');
  const service = join(stage, 'service');
  const compiled = join(stage, 'dist');
  for (const args of [
    [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.json'), '--outDir', compiled],
    [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--config', join(root, 'vite.config.ts'), '--configLoader', 'native', '--outDir', join(compiled, 'web')]
  ]) execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  mkdirSync(join(app, 'dist'), { recursive: true });
  mkdirSync(join(service, 'runtime'), { recursive: true });
  for (const file of ['desktop.js', 'desktop-policy.js', 'desktop-attention.js', 'desktop-attention-runtime.js', 'service-launcher.js']) cpSync(join(compiled, file), join(app, 'dist', file));
  cpSync(join(root, 'src', 'desktop-preload.cjs'), join(app, 'dist', 'desktop-preload.cjs'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'agiledev-collaboration', productName: 'AgileDev Collaboration', author: 'AgileDev contributors', version: manifest.version, type: 'module', main: 'dist/desktop.js', private: true }, null, 2));
  for (const file of ['package.json', 'package-lock.json']) cpSync(join(root, file), join(service, file));
  cpSync(compiled, join(service, 'dist'), { recursive: true });

  const lockHash = createHash('sha256')
    .update(readFileSync(join(root, 'package-lock.json')))
    .update(`${process.version}:${process.platform}:${process.arch}`)
    .digest('hex')
    .slice(0, 16);
  const cachedDepsDir = join(depsCacheRoot, lockHash);
  const cachedNodeModules = join(cachedDepsDir, 'node_modules');
  if (existsSync(cachedNodeModules)) {
    cpSync(cachedNodeModules, join(service, 'node_modules'), { recursive: true });
  } else {
    for (const args of [['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], ['rebuild', 'better-sqlite3']]) {
      execFileSync(process.execPath, [process.env.npm_execpath, ...args, '--cache', npmCacheDir], { cwd: service, stdio: 'inherit', windowsHide: true });
    }
    const tmpCacheTarget = join(depsCacheRoot, `${lockHash}.${process.pid}.tmp`);
    try {
      mkdirSync(tmpCacheTarget, { recursive: true });
      cpSync(join(service, 'node_modules'), join(tmpCacheTarget, 'node_modules'), { recursive: true });
      rmSync(cachedDepsDir, { recursive: true, force: true });
      cpSync(tmpCacheTarget, cachedDepsDir, { recursive: true });
    } finally {
      rmSync(tmpCacheTarget, { recursive: true, force: true });
    }
  }

  const archiveName = `node-${process.version}-win-x64.zip`;
  const base = `https://nodejs.org/dist/${process.version}`;
  async function download(url) {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Official runtime download failed (${response.status}).`);
    return Buffer.from(await response.arrayBuffer());
  }
  const cachedZip = join(runtimeCacheDir, archiveName);
  const cachedSumFile = join(runtimeCacheDir, `${archiveName}.sha256`);
  let expected;
  if (existsSync(cachedZip) && existsSync(cachedSumFile)) {
    const recordedSum = readFileSync(cachedSumFile, 'utf8').trim();
    const actualSum = createHash('sha256').update(readFileSync(cachedZip)).digest('hex');
    if (/^[0-9a-f]{64}$/.test(recordedSum) && actualSum === recordedSum) {
      expected = recordedSum;
    }
  }
  if (!expected) {
    const sums = (await download(`${base}/SHASUMS256.txt`)).toString('utf8');
    expected = sums.split(/\r?\n/).find(line => line.endsWith(`  ${archiveName}`))?.split(' ')[0];
    if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Official runtime checksum was not found.');
    const archive = await download(`${base}/${archiveName}`);
    if (createHash('sha256').update(archive).digest('hex') !== expected) throw new Error('Official runtime checksum did not match.');
    writeFileSync(cachedZip, archive);
    writeFileSync(cachedSumFile, expected + '\n');
  }
  const extracted = join(stage, 'node');
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath ${quote(cachedZip)} -DestinationPath ${quote(extracted)}`], { windowsHide: true, stdio: 'inherit' });
  const nodeRoot = join(extracted, `node-${process.version}-win-x64`);
  for (const file of ['node.exe', 'LICENSE']) cpSync(join(nodeRoot, file), join(service, 'runtime', file));
  const runtime = join(service, 'runtime', 'node.exe');
  const actualVersion = execFileSync(runtime, ['-p', 'process.version'], { encoding: 'utf8', windowsHide: true }).trim();
  if (actualVersion !== process.version) throw new Error('Bundled runtime version does not match the native dependency build.');
  execFileSync(runtime, ['--input-type=module', '-e', "import Database from 'better-sqlite3'; const db = new Database(':memory:'); if (db.prepare('select 1 as value').get().value !== 1) process.exit(1); db.close();"], { cwd: service, windowsHide: true, stdio: 'inherit' });
  writeFileSync(join(service, 'runtime.json'), JSON.stringify({ node: process.version, archive: archiveName, sha256: expected, platform: process.platform, arch: process.arch }, null, 2));

  const releaseRoot = join(root, 'release');
  mkdirSync(releaseRoot, { recursive: true });
  const output = mkdtempSync(join(releaseRoot, 'build-'));
  const paths = await packager({ dir: app, name: 'AgileDev Collaboration', executableName: 'AgileDev', appVersion: manifest.version, icon, electronVersion: manifest.devDependencies.electron, platform: 'win32', arch: 'x64', asar: true, extraResource: service, out: output, overwrite: false });
  writeFileSync(join(releaseRoot, 'latest.json'), JSON.stringify({
    directory: paths[0], node: actualVersion, electron: manifest.devDependencies.electron,
    appArchiveSha256: createHash('sha256').update(readFileSync(join(paths[0], 'resources', 'app.asar'))).digest('hex'),
    commit: sourceCommit && cleanSourceCommit() === sourceCommit ? sourceCommit : null,
    builtAt: new Date().toISOString(),
  }, null, 2));

  // Enforce retention policy on release/build-* artifacts automatically after packaging.
  const keepBuilds = Math.max(1, Number(process.env.AGILEDEV_KEEP_BUILDS ?? 2));
  const pruned = pruneReleases({
    releasesDir: releaseRoot,
    keepCount: keepBuilds,
    protectedVersions: [basename(output)],
    filterDir: name => name.startsWith('build-') || name.startsWith('AgileDev Collaboration-'),
  });
  console.log(JSON.stringify({ packages: paths, cacheRoot, prunedBuilds: pruned.removed.map(r => r.name), runtime: { version: actualVersion, sha256: expected } }, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
