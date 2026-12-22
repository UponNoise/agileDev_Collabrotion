import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function normalizePath(value) {
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function detectActiveReleasePaths() {
  if (process.platform !== 'win32') return [];
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'AgileDev|node' -and ($_.CommandLine -match 'agiledev|AgileDev') } | ForEach-Object { $_.ExecutablePath; $_.CommandLine }",
      ],
      { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function collectProtectedReleases(releasesDir, extraProtected = [], activeProcessStrings = []) {
  const protectedNames = new Set(extraProtected.filter(Boolean));
  const absDir = resolve(releasesDir);

  // 1. current.txt metadata inside releasesDir
  const currentTxt = join(absDir, 'current.txt');
  if (existsSync(currentTxt)) {
    try {
      const raw = readFileSync(currentTxt, 'utf8').trim();
      if (raw) protectedNames.add(basename(raw));
    } catch {}
  }

  // 2. latest.json metadata inside releasesDir (e.g. main repo release/latest.json)
  const latestJson = join(absDir, 'latest.json');
  if (existsSync(latestJson)) {
    try {
      const parsed = JSON.parse(readFileSync(latestJson, 'utf8'));
      const dirField = typeof parsed?.directory === 'string' ? parsed.directory : '';
      if (dirField) {
        const normAbs = normalizePath(absDir);
        let cursor = resolve(dirField);
        for (let i = 0; i < 4; i++) {
          const parent = dirname(cursor);
          if (normalizePath(parent) === normAbs) {
            protectedNames.add(basename(cursor));
            break;
          }
          if (parent === cursor) break;
          cursor = parent;
        }
      }
    } catch {}
  }

  // 3. Sibling junction links (current-release, data/current-service)
  const hubRoot = dirname(absDir);
  for (const linkCandidate of [join(hubRoot, 'current-release'), join(hubRoot, 'data', 'current-service')]) {
    try {
      if (existsSync(linkCandidate) && lstatSync(linkCandidate).isSymbolicLink()) {
        const target = resolve(dirname(linkCandidate), readlinkSync(linkCandidate));
        const normAbs = normalizePath(absDir);
        let cursor = target;
        for (let i = 0; i < 4; i++) {
          const parent = dirname(cursor);
          if (normalizePath(parent) === normAbs) {
            protectedNames.add(basename(cursor));
            break;
          }
          if (parent === cursor) break;
          cursor = parent;
        }
      }
    } catch {}
  }

  // 4. Running process command lines / executable paths referencing any directory inside releasesDir
  const dirEntries = existsSync(absDir)
    ? readdirSync(absDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
    : [];
  const lowerActive = activeProcessStrings.map(s => s.toLowerCase());
  for (const name of dirEntries) {
    const candidateLower = normalizePath(join(absDir, name));
    if (lowerActive.some(line => line.includes(candidateLower) || line.includes(name.toLowerCase()))) {
      protectedNames.add(name);
    }
  }

  return protectedNames;
}

export function pruneReleases({
  releasesDir,
  keepCount = 3,
  protectedVersions = [],
  activeProcessStrings = detectActiveReleasePaths(),
  filterDir = () => true,
  dryRun = false,
}) {
  const absDir = resolve(releasesDir);
  if (!existsSync(absDir)) {
    return { releasesDir: absDir, kept: [], removed: [], skipped: [], dryRun };
  }
  const safeKeep = Math.max(1, Number(keepCount) || 3);
  const protectedSet = collectProtectedReleases(absDir, protectedVersions, activeProcessStrings);
  const dirs = readdirSync(absDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && filterDir(entry.name))
    .map(entry => {
      const fullPath = join(absDir, entry.name);
      const mtimeMs = statSync(fullPath).mtimeMs;
      return { name: entry.name, fullPath, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  const kept = [];
  const removed = [];
  const skipped = [];

  for (const entry of dirs) {
    if (protectedSet.has(entry.name)) {
      kept.push({ name: entry.name, reason: 'protected' });
      continue;
    }
    if (kept.length < safeKeep) {
      kept.push({ name: entry.name, reason: 'recent' });
      continue;
    }
    if (dryRun) {
      removed.push({ name: entry.name, fullPath: entry.fullPath });
      continue;
    }
    try {
      rmSync(entry.fullPath, { recursive: true, force: true });
      removed.push({ name: entry.name, fullPath: entry.fullPath });
    } catch (error) {
      skipped.push({ name: entry.name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return { releasesDir: absDir, kept, removed, skipped, dryRun };
}

function parseCliArgs(argv) {
  const args = { releasesDir: null, keep: 3, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--releases-dir' && argv[i + 1]) args.releasesDir = argv[++i];
    else if (token === '--keep' && argv[i + 1]) args.keep = Number(argv[++i]);
    else if (token === '--dry-run') args.dryRun = true;
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const opts = parseCliArgs(process.argv.slice(2));
  const defaultHubReleases = 'D:/Git/agiledev-hub/releases';
  const targetDir = opts.releasesDir ?? (existsSync(defaultHubReleases) ? defaultHubReleases : resolve('release'));
  const result = pruneReleases({
    releasesDir: targetDir,
    keepCount: opts.keep,
    dryRun: opts.dryRun,
  });
  console.log(JSON.stringify(result, null, 2));
}
