import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneReleases } from '../scripts/release-retention.mjs';
import { pruneWorktrees } from '../scripts/prune-worktrees.mjs';

test('pruneReleases keeps current + recent rollback releases, preserves metadata and active process versions', () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-release-retention-'));
  const releasesDir = join(root, 'releases');
  mkdirSync(releasesDir, { recursive: true });
  try {
    const versions = ['0.1.0-old1', '0.1.0-old2', '0.1.0-active-old', '0.1.0-prev1', '0.1.0-prev2', '0.1.0-current'];
    const baseTime = Date.now() - 100_000;
    for (let i = 0; i < versions.length; i++) {
      const dir = join(releasesDir, versions[i]!);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'marker.txt'), versions[i]!);
      const t = new Date(baseTime + i * 10_000);
      utimesSync(dir, t, t);
    }
    writeFileSync(join(releasesDir, 'current.txt'), join(releasesDir, '0.1.0-current'));

    const dry = pruneReleases({
      releasesDir,
      keepCount: 3,
      activeProcessStrings: [join(releasesDir, '0.1.0-active-old', 'AgileDev.exe')],
      dryRun: true,
    });
    assert.deepEqual(dry.removed.map((r: any) => r.name).sort(), ['0.1.0-old1', '0.1.0-old2']);
    assert.equal(existsSync(join(releasesDir, '0.1.0-old1')), true);

    const applied = pruneReleases({
      releasesDir,
      keepCount: 3,
      activeProcessStrings: [join(releasesDir, '0.1.0-active-old', 'AgileDev.exe')],
      dryRun: false,
    });
    assert.deepEqual(applied.removed.map((r: any) => r.name).sort(), ['0.1.0-old1', '0.1.0-old2']);
    assert.equal(existsSync(join(releasesDir, '0.1.0-old1')), false);
    assert.equal(existsSync(join(releasesDir, '0.1.0-old2')), false);
    assert.equal(existsSync(join(releasesDir, '0.1.0-current')), true);
    assert.equal(existsSync(join(releasesDir, '0.1.0-active-old')), true);
    assert.equal(existsSync(join(releasesDir, '0.1.0-prev2')), true);
    assert.equal(existsSync(join(releasesDir, 'current.txt')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneWorktrees removes only clean merged worktrees and preserves dirty or unmerged ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-wt-prune-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[], cwd = repo) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();

  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    writeFileSync(join(repo, 'README.md'), 'init\n');
    git(['add', 'README.md']);
    git(['commit', '-m', 'init']);

    const wtRoot = join(repo, '.agents', 'worktrees');
    mkdirSync(wtRoot, { recursive: true });

    // 1. Clean merged worktree
    const mergedWt = join(wtRoot, 'done-clean');
    git(['worktree', 'add', '-b', 'feat/done-clean', mergedWt, 'main']);

    // 2. Dirty worktree (even though HEAD is on main)
    const dirtyWt = join(wtRoot, 'wip-dirty');
    git(['worktree', 'add', '-b', 'feat/wip-dirty', dirtyWt, 'main']);
    writeFileSync(join(dirtyWt, 'untracked.txt'), 'draft\n');

    // 3. Unmerged worktree with unique commit
    const unmergedWt = join(wtRoot, 'unique-branch');
    git(['worktree', 'add', '-b', 'feat/unique-branch', unmergedWt, 'main']);
    writeFileSync(join(unmergedWt, 'feature.txt'), 'work\n');
    git(['add', 'feature.txt'], unmergedWt);
    git(['commit', '-m', 'unique work'], unmergedWt);

    const res = pruneWorktrees({ repoRoot: repo, baseRef: 'main', protectedPaths: [] });
    assert.equal(res.removed.length, 1);
    assert.equal(res.removed[0]!.branch, 'feat/done-clean');
    assert.equal(existsSync(mergedWt), false);

    assert.equal(res.kept.length, 2);
    const dirtyEntry = res.kept.find((k: any) => k.branch === 'feat/wip-dirty');
    const unmergedEntry = res.kept.find((k: any) => k.branch === 'feat/unique-branch');
    assert.equal(dirtyEntry?.status, 'DIRTY');
    assert.equal(unmergedEntry?.status, 'UNMERGED');
    assert.equal(existsSync(dirtyWt), true);
    assert.equal(existsSync(unmergedWt), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('package-desktop.mjs cleans staging in finally, reuses cache, and prunes historical build-* directories', () => {
  const src = readFileSync(new URL('../scripts/package-desktop.mjs', import.meta.url), 'utf8');
  assert.match(src, /finally\s*\{\s*rmSync\(stage,\s*\{\s*recursive:\s*true,\s*force:\s*true\s*\}\);/);
  assert.match(src, /AGILEDEV_PACKAGE_CACHE/);
  assert.match(src, /pruneReleases\(/);
});
