import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function normalize(value) {
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function unlinkNodeModulesJunction(worktreePath) {
  const nm = join(worktreePath, 'node_modules');
  if (!existsSync(nm)) return;
  try {
    if (lstatSync(nm).isSymbolicLink()) {
      if (process.platform === 'win32') {
        execFileSync('cmd.exe', ['/c', 'rmdir', nm], { stdio: 'ignore', windowsHide: true });
      } else {
        execFileSync('rm', ['-f', nm], { stdio: 'ignore' });
      }
    }
  } catch {}
}

export function inspectWorktrees({
  repoRoot,
  baseRef = 'main',
  scopeDirs = [join('.agents', 'worktrees'), join('.claude', 'worktrees')],
  includeAll = false,
  protectedPaths = ['D:/Git/agiledev-hub/workspace'],
}) {
  const absRoot = resolve(repoRoot);
  const normRoot = normalize(absRoot);
  const normScopes = scopeDirs.map(dir => normalize(resolve(absRoot, dir)));
  const normProtected = new Set(protectedPaths.map(normalize));
  const baseSha = runGit(['rev-parse', baseRef], absRoot);
  const raw = runGit(['worktree', 'list', '--porcelain'], absRoot);
  const blocks = raw.split(/\r?\n\r?\n/).filter(Boolean);

  const items = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const wt = lines.find(l => l.startsWith('worktree '))?.slice(9);
    const head = lines.find(l => l.startsWith('HEAD '))?.slice(5);
    const branch = lines.find(l => l.startsWith('branch '))?.slice(7)?.replace('refs/heads/', '') ?? null;
    if (!wt || !head) continue;
    const normWt = normalize(wt);
    if (normWt === normRoot || normProtected.has(normWt)) continue;
    if (!includeAll && !normScopes.some(scope => normWt.startsWith(scope))) continue;

    if (!existsSync(wt)) {
      items.push({ path: wt, relativePath: relative(absRoot, wt), branch, head: head.slice(0, 7), status: 'MISSING' });
      continue;
    }

    let dirtyLines = [];
    try {
      const statusOut = runGit(['status', '--porcelain'], wt);
      dirtyLines = statusOut ? statusOut.split(/\r?\n/) : [];
    } catch {
      dirtyLines = ['STATUS_ERROR'];
    }

    let merged = false;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', head, baseSha], { cwd: absRoot, stdio: 'ignore', windowsHide: true });
      merged = true;
    } catch {}

    let uniqueCommits = [];
    if (!merged) {
      try {
        const log = runGit(['log', '--oneline', `${baseSha}..${head}`], absRoot);
        uniqueCommits = log ? log.split(/\r?\n/) : [];
      } catch {}
    }

    const status = dirtyLines.length > 0
      ? 'DIRTY'
      : merged
        ? 'SAFE_MERGED'
        : 'UNMERGED';

    items.push({
      path: wt,
      relativePath: relative(absRoot, wt),
      branch: branch ?? '(detached)',
      head: head.slice(0, 7),
      status,
      dirtyCount: dirtyLines.length,
      uniqueCommits: uniqueCommits.slice(0, 10),
    });
  }

  return { repoRoot: absRoot, baseRef, baseSha: baseSha.slice(0, 7), items };
}

export function pruneWorktrees({
  repoRoot,
  baseRef = 'main',
  scopeDirs = [join('.agents', 'worktrees'), join('.claude', 'worktrees')],
  includeAll = false,
  protectedPaths = ['D:/Git/agiledev-hub/workspace'],
  dryRun = false,
}) {
  const inspection = inspectWorktrees({ repoRoot, baseRef, scopeDirs, includeAll, protectedPaths });
  const removed = [];
  const kept = [];
  const failed = [];

  for (const item of inspection.items) {
    if (item.status === 'SAFE_MERGED') {
      if (dryRun) {
        removed.push(item);
        continue;
      }
      try {
        unlinkNodeModulesJunction(item.path);
        execFileSync('git', ['worktree', 'remove', item.path], {
          cwd: inspection.repoRoot,
          stdio: 'pipe',
          windowsHide: true,
        });
        removed.push(item);
      } catch (error) {
        failed.push({ ...item, error: error instanceof Error ? error.message : String(error) });
      }
    } else {
      kept.push(item);
    }
  }

  if (!dryRun) {
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: inspection.repoRoot, stdio: 'ignore', windowsHide: true });
    } catch {}
  }

  return {
    repoRoot: inspection.repoRoot,
    baseRef: inspection.baseRef,
    baseSha: inspection.baseSha,
    dryRun,
    removed,
    kept,
    failed,
  };
}

function parseCliArgs(argv) {
  const args = { repoRoot: process.cwd(), baseRef: 'main', includeAll: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--repo' && argv[i + 1]) args.repoRoot = argv[++i];
    else if (token === '--base' && argv[i + 1]) args.baseRef = argv[++i];
    else if (token === '--all') args.includeAll = true;
    else if (token === '--dry-run') args.dryRun = true;
  }
  return args;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = pruneWorktrees(opts);
  console.log(JSON.stringify(result, null, 2));
}
