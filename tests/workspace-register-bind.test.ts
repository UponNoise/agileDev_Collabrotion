import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GitBinding, Workspace } from '../src/contracts.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, windowsHide: true, stdio: 'ignore' });
}

test('workspace_register with bindRemote stores workspace and GitHub binding together', () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-reg-bind-ok-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap().actor;
  try {
    git(root, 'init');
    git(root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
    const result = flow.execute(owner, 'workspace_register', {
      root,
      name: 'Demo',
      prefix: 'DEM',
      bindRemote: 'origin',
      idempotencyKey: randomUUID()
    }) as { workspace: Workspace; binding: GitBinding };

    assert.equal(result.workspace.root, realpathSync(root));
    assert.equal(result.workspace.gitBindingId, result.binding.id);
    assert.equal(result.binding.repository, 'acme/demo');
    assert.equal(result.binding.remote, 'origin');
    assert.equal(store.list<Workspace>('workspace').length, 1);
    assert.equal(store.get<Workspace>('workspace', result.workspace.id).gitBindingId, result.binding.id);
    assert.equal(store.get<GitBinding>('git_binding', result.binding.id).repository, 'acme/demo');
    const event = store.db
      .prepare('SELECT operation, data FROM events WHERE workspace_id=? AND operation=?')
      .get(result.workspace.id, 'workspace_register') as { operation: string; data: string };
    assert.equal(JSON.parse(event.data).bindingId, result.binding.id);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace_register with bindRemote rejects non-Git directories without storing a workspace', () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-reg-bind-nongit-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap().actor;
  try {
    assert.throws(
      () =>
        flow.execute(owner, 'workspace_register', {
          root,
          name: 'Plain folder',
          prefix: 'PLN',
          bindRemote: 'origin',
          idempotencyKey: randomUUID()
        }),
      (error: any) => error.code === 'GIT_WORKSPACE_REQUIRED'
    );
    assert.equal(store.list('workspace').length, 0);
    assert.equal(store.list('git_binding').length, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace_register with bindRemote rejects repositories without origin without storing a workspace', () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-reg-bind-noorigin-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap().actor;
  try {
    git(root, 'init');
    assert.throws(
      () =>
        flow.execute(owner, 'workspace_register', {
          root,
          name: 'No origin',
          prefix: 'NOO',
          bindRemote: 'origin',
          idempotencyKey: randomUUID()
        }),
      (error: any) => error.code === 'GIT_BINDING_UNAVAILABLE'
    );
    assert.equal(store.list('workspace').length, 0);
    assert.equal(store.list('git_binding').length, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace_register with bindRemote rejects non-GitHub origins without storing a workspace', () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-reg-bind-gitlab-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap().actor;
  try {
    git(root, 'init');
    git(root, 'remote', 'add', 'origin', 'https://gitlab.com/acme/demo.git');
    assert.throws(
      () =>
        flow.execute(owner, 'workspace_register', {
          root,
          name: 'GitLab repo',
          prefix: 'GLB',
          bindRemote: 'origin',
          idempotencyKey: randomUUID()
        }),
      (error: any) => error.code === 'UNSUPPORTED_PROVIDER'
    );
    assert.equal(store.list('workspace').length, 0);
    assert.equal(store.list('git_binding').length, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace_register without bindRemote keeps existing unbound registration behaviour', () => {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-reg-unbound-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap().actor;
  try {
    const result = flow.execute(owner, 'workspace_register', {
      root,
      name: 'Unbound',
      prefix: 'UNB',
      idempotencyKey: randomUUID()
    }) as { workspace: Workspace; binding?: GitBinding };

    assert.equal(result.workspace.root, realpathSync(root));
    assert.equal(result.workspace.gitBindingId, undefined);
    assert.equal(result.binding, undefined);
    assert.equal(store.list<Workspace>('workspace').length, 1);
    assert.equal(store.list('git_binding').length, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace_register with bindRemoteOptional registers UGit, local Git, and plain folders while still binding GitHub', () => {
  const ugitRoot = mkdtempSync(join(tmpdir(), 'agiledev-reg-ugit-'));
  const localRoot = mkdtempSync(join(tmpdir(), 'agiledev-reg-localgit-'));
  const plainRoot = mkdtempSync(join(tmpdir(), 'agiledev-reg-plain-'));
  const ghRoot = mkdtempSync(join(tmpdir(), 'agiledev-reg-gh-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap().actor;
  try {
    git(ugitRoot, 'init');
    git(ugitRoot, 'remote', 'add', 'origin', 'https://git.code.tencent.com/CananA/proj_DF.git');
    const ugitRes = flow.execute(owner, 'workspace_register', {
      root: ugitRoot,
      name: 'DXZW',
      prefix: 'DXZW',
      bindRemote: 'origin',
      bindRemoteOptional: true,
      idempotencyKey: randomUUID()
    }) as { workspace: Workspace; binding?: GitBinding };
    assert.equal(ugitRes.workspace.root, realpathSync(ugitRoot));
    assert.ok(ugitRes.workspace.commonDir);
    assert.equal(ugitRes.workspace.gitBindingId, undefined);
    assert.equal(ugitRes.binding, undefined);

    const issue = (flow.execute(owner, 'issue_create', {
      workspaceId: ugitRes.workspace.id,
      title: 'UGit local delivery test',
      description: 'Verify non-GitHub Git workspaces default to local snapshot delivery',
      criteria: ['AC1'],
      idempotencyKey: randomUUID()
    }) as { issue: { artifactMode?: string; artifactReason?: string } }).issue;
    assert.equal(issue.artifactMode, 'artifact');
    assert.equal(issue.artifactReason, 'Local Git workspace without GitHub binding');

    git(localRoot, 'init');
    const localRes = flow.execute(owner, 'workspace_register', {
      root: localRoot,
      name: 'LocalGit',
      prefix: 'LOC',
      bindRemote: 'origin',
      bindRemoteOptional: true,
      idempotencyKey: randomUUID()
    }) as { workspace: Workspace; binding?: GitBinding };
    assert.ok(localRes.workspace.commonDir);
    assert.equal(localRes.binding, undefined);

    const plainRes = flow.execute(owner, 'workspace_register', {
      root: plainRoot,
      name: 'Plain',
      prefix: 'PLN',
      bindRemote: 'origin',
      bindRemoteOptional: true,
      idempotencyKey: randomUUID()
    }) as { workspace: Workspace; binding?: GitBinding };
    assert.equal(plainRes.workspace.commonDir, null);
    assert.equal(plainRes.binding, undefined);

    git(ghRoot, 'init');
    git(ghRoot, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
    const ghRes = flow.execute(owner, 'workspace_register', {
      root: ghRoot,
      name: 'GitHubRepo',
      prefix: 'GHR',
      bindRemote: 'origin',
      bindRemoteOptional: true,
      idempotencyKey: randomUUID()
    }) as { workspace: Workspace; binding?: GitBinding };
    assert.equal(ghRes.binding?.repository, 'acme/demo');
    assert.equal(ghRes.workspace.gitBindingId, ghRes.binding?.id);
  } finally {
    store.close();
    rmSync(ugitRoot, { recursive: true, force: true });
    rmSync(localRoot, { recursive: true, force: true });
    rmSync(plainRoot, { recursive: true, force: true });
    rmSync(ghRoot, { recursive: true, force: true });
  }
});
