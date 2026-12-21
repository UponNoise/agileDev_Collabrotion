import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const pairs = [['dsh', 'lead'], ['dsh', 'pm'], ['dsh', 'qa'], ['codex', 'worker']];
const [service, data] = process.argv.slice(2);
const { TEMP, TMP, TMPDIR, SystemRoot } = process.env;
const report = { authEnv: process.env.DEEPSEEK_API_KEY?.trim() ? 'PRESENT' : 'MISSING' };
delete process.env.DEEPSEEK_API_KEY;

function validatePaths(runs, temps) {
  const paths = [runs, ...temps, ...pairs.map(([h, r]) => join(data, `verification-${h}-${r}.json`))];
  execFileSync(join(SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      foreach ($path in (ConvertFrom-Json $env:PROBE_PATHS)) {
        $part = $path.Substring(0,3)
        foreach ($name in $path.Substring(3).Split('\\')) {
          $part = [IO.Path]::Combine($part, $name)
          try { $attrs = [IO.File]::GetAttributes($part) }
          catch [IO.FileNotFoundException] { break }
          if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
        }
      }
      exit 0
    `], { env: { SystemRoot, TEMP, TMP, PROBE_PATHS: JSON.stringify(paths.map(p => resolve(p))) },
      timeout: 10000, windowsHide: true, stdio: 'ignore' });
}

function contains(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

async function probe(runs, check) {
  const root = mkdtempSync(join(runs, '.preflight-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    try {
      return (await check(workspace)).state;
    } finally {
      rmdirSync(workspace);
    }
  } finally {
    rmdirSync(root);
  }
}

let stage = 'arguments';
try {
  const temps = [TEMP, TMP, ...(TMPDIR ? [TMPDIR] : [])];
  if (process.platform !== 'win32' || process.argv.length !== 4 ||
      ![service, data].every(p => /^[a-z]:[\\/]/i.test(p))) {
    console.error('Usage on Windows: SERVICE_DIR\\runtime\\node.exe scripts\\unattended-preflight.mjs SERVICE_DIR DATA_DIR (absolute local paths)');
    throw new Error();
  }
  const runs = join(data, 'runs');
  stage = 'paths';
  if (!temps.every(p => /^[a-z]:[\\/]/i.test(p))) throw new Error();
  validatePaths(runs, temps);
  if (![runs, ...temps].every(p => statSync(p).isDirectory())) throw new Error();
  const base = realpathSync.native(data);
  report.temp = temps.map(p => realpathSync.native(p)).some(p => contains(p, base) || contains(base, p))
    ? 'OVERLAP' : 'OK';
  if (report.temp !== 'OK') throw new Error();
  stage = 'service';
  const load = name => import(pathToFileURL(join(service, 'dist', name)));
  const { checkDshRunDirectory } = await load('run-directory.js');
  const { HarnessVerifications } = await load('harness-verification.js');
  stage = 'runs';
  report.rights = await probe(runs, checkDshRunDirectory);
  stage = 'pairs';
  const records = new HarnessVerifications(data);
  await Promise.all(['dsh', 'codex'].map(id => records.refresh(id)));
  for (const [harness, role] of pairs) {
    const { status, reason } = records.status(harness, role);
    report[role] = status === 'PASS' ? status : `${status} (${reason || 'UNKNOWN'})`;
    if (status !== 'PASS') process.exitCode = 1;
  }
  if (report.authEnv !== 'PRESENT' || report.rights !== 'OK') process.exitCode = 1;
} catch {
  report.blockedAt = stage;
  process.exitCode = 1;
}
console.log(JSON.stringify(report));
