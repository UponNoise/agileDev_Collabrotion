import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { currentServicePath, formatEntry, linkCurrentService, mcpEntry, tokenPlaceholder, writeEntry, type McpEntry, type WriteOptions } from '../src/connection.js';
import { harnesses, verifiedRoles, type Actor, type Harness, type Issue, type PairStatus, type VerifiedRole } from '../src/contracts.js';
import { createServer } from '../src/http.js';
import type { InboxEntry } from '../src/inbox.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

const exec = promisify(execFile);
const entry: McpEntry = {
  command: 'node', args: ['path with spaces/cli.js', 'mcp'],
  env: { AGILEDEV_DATA_DIR: 'test data', AGILEDEV_TOKEN: 'fixture-token' },
};

function temporary(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-connection-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixtureRoot(directory: string, name: string) {
  const root = join(directory, name);
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'dist', 'cli.js'), '');
  return root;
}

function fileOptions(home: string): WriteOptions {
  return { home, env: {}, run: async () => assert.fail('File-based harnesses never invoke a CLI') };
}

test('current-service creates, keeps and repoints a junction without removing either target', t => {
  const directory = temporary(t);
  const first = fixtureRoot(directory, 'first');
  const second = fixtureRoot(directory, 'second');
  const dataDir = join(directory, 'data');
  mkdirSync(dataDir);
  const link = currentServicePath(dataDir);
  assert.equal(link, join(dataDir, 'current-service'));
  assert.equal(linkCurrentService(dataDir, first), 'LINKED');
  assert.equal(realpathSync.native(link), realpathSync.native(first));
  assert.equal(linkCurrentService(dataDir, first), 'CURRENT');
  assert.equal(linkCurrentService(dataDir, second), 'LINKED');
  assert.equal(realpathSync.native(link), realpathSync.native(second));
  assert.ok(existsSync(join(first, 'dist', 'cli.js')));

  rmSync(dataDir, { recursive: true, force: true });
  assert.ok(existsSync(join(second, 'dist', 'cli.js')));
});

test('current-service leaves a real directory and its contents untouched', t => {
  const directory = temporary(t);
  const root = fixtureRoot(directory, 'service');
  const link = currentServicePath(directory);
  mkdirSync(link);
  const sentinel = join(link, 'keep.txt');
  writeFileSync(sentinel, 'keep');
  assert.equal(linkCurrentService(directory, root), 'BLOCKED');
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
});

test('MCP entries use the current-service script and bundled Node when available', t => {
  const directory = temporary(t);
  const root = fixtureRoot(directory, 'service');
  const dataDir = join(directory, 'data');
  mkdirSync(dataDir);
  const link = currentServicePath(dataDir);
  assert.throws(() => mcpEntry(dataDir, 'test'), { code: 'CURRENT_SERVICE_UNAVAILABLE' });
  linkCurrentService(dataDir, root);
  const local = mcpEntry(dataDir, 'test', undefined, 'node-fixture');
  assert.deepEqual(local, {
    command: 'node-fixture',
    args: [join(link, 'dist', 'cli.js'), 'mcp'],
    env: { AGILEDEV_DATA_DIR: dataDir, AGILEDEV_TOKEN: 'test' },
  });
  assert.deepEqual(Object.keys(local.env), ['AGILEDEV_DATA_DIR', 'AGILEDEV_TOKEN']);
  mkdirSync(join(root, 'runtime'));
  writeFileSync(join(root, 'runtime', 'node.exe'), '');
  const endpoint = 'http://127.0.0.1:4658';
  const pinned = mcpEntry(dataDir, 'test', endpoint, 'node-fixture');
  assert.deepEqual(pinned, {
    command: join(link, 'runtime', 'node.exe'),
    args: local.args,
    env: { AGILEDEV_ENDPOINT: endpoint, AGILEDEV_TOKEN: 'test' },
  });
  assert.deepEqual(Object.keys(pinned.env), ['AGILEDEV_ENDPOINT', 'AGILEDEV_TOKEN']);
});

test('all four harnesses print the exact entry format', () => {
  const expected: Record<Harness, string[]> = {
    codex: [
      '[mcp_servers.agiledev]', 'command = "node"', 'args = ["path with spaces/cli.js","mcp"]',
      '', '[mcp_servers.agiledev.env]', 'AGILEDEV_DATA_DIR = "test data"', 'AGILEDEV_TOKEN = "fixture-token"',
    ],
    'claude-code': [
      '{', '  "mcpServers": {', '    "agiledev": {',
      '      "type": "stdio",', '      "command": "node",', '      "args": [',
      '        "path with spaces/cli.js",', '        "mcp"', '      ],', '      "env": {',
      '        "AGILEDEV_DATA_DIR": "test data",', '        "AGILEDEV_TOKEN": "fixture-token"',
      '      }', '    }', '  }', '}',
    ],
    dsh: [
      '# agiledev:begin (written by agiledev connect; replaced on the next connect)',
      '- insert:', '    - id: agiledev-mcp', "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:', '        serverName: agiledev', '        transport: stdio', '        command: "node"',
      '        args: ["path with spaces/cli.js","mcp"]', '        env:',
      '          AGILEDEV_DATA_DIR: "test data"', '          AGILEDEV_TOKEN: "fixture-token"', '# agiledev:end',
    ],
    agy: [
      '{', '  "mcpServers": {', '    "agiledev": {',
      '      "command": "node",', '      "args": [',
      '        "path with spaces/cli.js",', '        "mcp"', '      ],', '      "env": {',
      '        "AGILEDEV_DATA_DIR": "test data",', '        "AGILEDEV_TOKEN": "fixture-token"',
      '      }', '    }', '  }', '}',
    ],
  };
  for (const harness of harnesses) {
    const output = formatEntry(harness, entry);
    assert.equal(output, expected[harness].join('\n'));
    assert.doesNotMatch(output, /env_vars|\$\{|!!js|process\.env/);
  }
  assert.deepEqual(JSON.parse(formatEntry('claude-code', entry)).mcpServers.agiledev, { type: 'stdio', ...entry });
  assert.deepEqual(JSON.parse(formatEntry('agy', entry)).mcpServers.agiledev, entry);
});

function fakeRun(home: string, exitCodes: number[], env: WriteOptions['env'] = {}) {
  const calls: [string, string[]][] = [];
  const options: WriteOptions = { home, env, async run(harness, args) {
    calls.push([harness, args]);
    const code = exitCodes.shift();
    assert.notEqual(code, undefined);
    return code!;
  } };
  return { calls, options };
}

test('Codex writes one entry with its own environment and replaces an existing entry', async t => {
  const home = temporary(t);
  const get = ['mcp', 'get', 'agiledev'];
  const remove = ['mcp', 'remove', 'agiledev'];
  const add = ['mcp', 'add', 'agiledev', '--env', 'AGILEDEV_DATA_DIR=test data', '--env', 'AGILEDEV_TOKEN=fixture-token',
    '--', 'node', 'path with spaces/cli.js', 'mcp'];
  const fresh = fakeRun(home, [1, 0]);
  const custom = join(home, 'custom-codex');
  const existing = fakeRun(home, [0, 0, 0], { CODEX_HOME: custom });
  const addFailure = fakeRun(home, [1, 2]);
  const removeFailure = fakeRun(home, [0, 2]);
  assert.deepEqual(await writeEntry('codex', entry, fresh.options), { target: join(home, '.codex', 'config.toml'), replaced: false });
  assert.deepEqual(fresh.calls, [['codex', get], ['codex', add]]);
  assert.deepEqual(await writeEntry('codex', entry, existing.options), { target: join(custom, 'config.toml'), replaced: true });
  assert.deepEqual(existing.calls, [['codex', get], ['codex', remove], ['codex', add]]);
  await assert.rejects(writeEntry('codex', entry, addFailure.options), (error: Error & { code?: string }) => {
    assert.equal(error.code, 'ENTRY_WRITE_FAILED');
    assert.doesNotMatch(error.message, /fixture-token/);
    return true;
  });
  await assert.rejects(writeEntry('codex', entry, removeFailure.options), { code: 'ENTRY_WRITE_FAILED' });
  assert.deepEqual(removeFailure.calls, [['codex', get], ['codex', remove]]);
});

test('Claude Code writes user-scoped JSON as one argument and reports replacement or failure', async t => {
  const home = temporary(t);
  const remove = ['mcp', 'remove', '--scope', 'user', 'agiledev'];
  const add = ['mcp', 'add-json', '--scope', 'user', 'agiledev',
    '{"type":"stdio","command":"node","args":["path with spaces/cli.js","mcp"],"env":{"AGILEDEV_DATA_DIR":"test data","AGILEDEV_TOKEN":"fixture-token"}}'];
  const custom = join(home, 'custom-claude');
  const fresh = fakeRun(home, [1, 0]);
  const existing = fakeRun(home, [0, 0], { CLAUDE_CONFIG_DIR: custom });
  assert.deepEqual(await writeEntry('claude-code', entry, fresh.options), { target: join(home, '.claude.json'), replaced: false });
  assert.deepEqual(await writeEntry('claude-code', entry, existing.options), { target: join(custom, '.claude.json'), replaced: true });
  for (const { calls } of [fresh, existing]) assert.deepEqual(calls, [['claude-code', remove], ['claude-code', add]]);
  await assert.rejects(writeEntry('claude-code', entry, fakeRun(home, [1, 2]).options), { code: 'ENTRY_WRITE_FAILED' });
});

test('Antigravity creates the config and preserves unrelated settings when replacing the entry', async t => {
  const home = temporary(t);
  const target = join(home, '.gemini', 'config', 'mcp_config.json');
  await assert.rejects(writeEntry('agy', entry, fileOptions(home)), { code: 'HARNESS_MISSING' });
  mkdirSync(join(home, '.gemini'));
  assert.deepEqual(await writeEntry('agy', entry, fileOptions(home)), { target, replaced: false });
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { mcpServers: { agiledev: entry } });
  const blender = { command: 'blender', args: ['--background'], env: { DEVICE: 'cpu' } };
  const original = { otherSetting: true, mcpServers: { blender, agiledev: { command: 'old' } } };
  writeFileSync(target, '\uFEFF' + JSON.stringify(original, null, 2).replaceAll('\n', '\r\n') + '\r\n');
  assert.deepEqual(await writeEntry('agy', entry, fileOptions(home)), { target, replaced: true });
  const updated = readFileSync(target, 'utf8');
  assert.match(updated, /\r\n$/);
  assert.doesNotMatch(updated, /(?<!\r)\n/);
  assert.deepEqual(JSON.parse(updated), { otherSetting: true, mcpServers: { blender, agiledev: entry } });
});

test('Antigravity leaves malformed JSON and non-object configuration untouched', async t => {
  const home = temporary(t);
  const target = join(home, '.gemini', 'config', 'mcp_config.json');
  mkdirSync(dirname(target), { recursive: true });
  for (const contents of ['\uFEFF{"bad"', '[]', '{"mcpServers":null}', '{"mcpServers":[]}']) {
    writeFileSync(target, contents);
    await assert.rejects(writeEntry('agy', entry, fileOptions(home)), { code: 'AGY_CONFIG_INVALID' });
    assert.deepEqual(readFileSync(target), Buffer.from(contents));
  }
});

test('DSH appends and replaces a single marked block while preserving CRLF and surrounding text', async t => {
  const home = temporary(t);
  const target = join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  await assert.rejects(writeEntry('dsh', entry, fileOptions(home)), { code: 'HARNESS_MISSING' });
  mkdirSync(dirname(target), { recursive: true });
  const before = '# Existing configuration\r\n- insert: []';
  writeFileSync(target, before);
  assert.deepEqual(await writeEntry('dsh', entry, fileOptions(home)), { target, replaced: false });
  const expected = (current: McpEntry) => [before, formatEntry('dsh', current).replaceAll('\n', '\r\n'), ''].join('\r\n');
  assert.deepEqual(readFileSync(target), Buffer.from(expected(entry)));
  const next = { ...entry, env: { ...entry.env, AGILEDEV_TOKEN: 'new-token' } };
  const after = '# More configuration\n';
  writeFileSync(target, expected(entry) + after);
  assert.deepEqual(await writeEntry('dsh', next, fileOptions(home)), { target, replaced: true });
  const updated = readFileSync(target, 'utf8');
  assert.equal(updated, expected(next) + after);
  assert.equal(updated.match(/^# agiledev:begin/gm)?.length, 1);
});

test('DSH refuses unmarked entries and unfinished blocks without editing the patch', async t => {
  const home = temporary(t);
  const target = join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  mkdirSync(dirname(target), { recursive: true });
  for (const contents of ['- id: agiledev-mcp\n', "  serverName: 'agiledev'\r\n", '# agiledev:begin\n- insert: []\n',
    formatEntry('dsh', entry) + '\n- id: agiledev-mcp\n']) {
    writeFileSync(target, contents);
    await assert.rejects(writeEntry('dsh', entry, fileOptions(home)), { code: 'DSH_ENTRY_UNMANAGED' });
    assert.deepEqual(readFileSync(target), Buffer.from(contents));
  }
});

test('owner approval enrolls a connect identity that can retire itself', async t => {
  const store = new Store(':memory:');
  const { token } = store.bootstrap();
  const workspaceId = 'connection-workspace';
  store.put('workspace', { id: workspaceId, name: 'Connection fixture', root: process.cwd(), prefix: 'CON', sequence: 0, commonDir: null });
  const app = createServer(store);
  t.after(async () => { await app.close(); store.close(); });
  const post = (url: string, payload: object, bearer?: string) =>
    app.inject({ method: 'POST', url, payload, headers: { host: '127.0.0.1:43170', ...(bearer && { authorization: 'Bearer ' + bearer }) } });
  const request = { workspaceId, name: 'Antigravity fixture', role: 'worker', harness: 'agy', entry: true };
  const invalid = await post('/api/join', { ...request, harness: 'other' });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error.code, 'INVALID_INPUT');
  const response = await post('/api/join', request);
  assert.equal(response.statusCode, 201);
  const { requestId, secret } = response.json();

  const legacy = await post('/api/join', { workspaceId, name: 'Legacy fixture', role: 'qa', harness: 'other' });
  assert.equal(legacy.statusCode, 201);
  const legacyId = legacy.json().requestId;
  const stored = store.get<{ id: string; entry?: boolean }>('join_request', legacyId);
  assert.equal(stored.entry, false);
  delete stored.entry;
  store.put('join_request', stored, workspaceId);
  const inbox = await post('/api/command/inbox_list', { workspaceId }, token);
  assert.equal(inbox.statusCode, 200);
  const { entries } = inbox.json().result as { entries: InboxEntry[] };
  assert.equal(entries.find(row => row.join?.requestId === requestId)?.join?.entry, true);
  assert.equal(entries.find(row => row.join?.requestId === legacyId)?.join?.entry, false);

  const approve = await post('/api/command/join_request_decide',
    { workspaceId, requestId, expectedVersion: 1, decision: 'APPROVE', idempotencyKey: 'approve-connect' }, token);
  assert.equal(approve.statusCode, 200);
  const poll = await post('/api/join/poll', { requestId, secret });
  assert.equal(poll.statusCode, 200);
  const claim = poll.json();
  assert.equal(claim.state, 'APPROVED');
  assert.equal(store.get<Actor>('actor', claim.actor.id).joinedVia, 'connect');
  const event = (operation: string, id: string) => {
    const row = store.db.prepare('SELECT data FROM events WHERE operation=? AND target_id=?').get(operation, id) as { data: string };
    return JSON.parse(row.data);
  };
  assert.equal(event('agent_join_requested', requestId).entry, true);
  assert.equal(event('join_request_decide', requestId).entry, true);
  assert.equal(event('actor_enroll', claim.actor.id).via, 'connect');
  assert.equal((await post('/api/join/retire', {}, claim.token)).statusCode, 200);
  assert.ok(store.get<Actor>('actor', claim.actor.id).disabledAt);
});

test('adding a role, assigning a worker and changing its seat model leave all four harness files byte-identical', async t => {
  const home = temporary(t);
  const codex = join(home, '.codex', 'config.toml');
  const claude = join(home, '.claude.json');
  mkdirSync(dirname(codex));
  mkdirSync(join(home, '.gemini'));
  mkdirSync(join(home, '.dsh', 'profiles', 'desktop'), { recursive: true });
  writeFileSync(codex, formatEntry('codex', entry));
  writeFileSync(claude, formatEntry('claude-code', entry));
  const { target: agy } = await writeEntry('agy', entry, fileOptions(home));
  const { target: dsh } = await writeEntry('dsh', entry, fileOptions(home));
  const files = [codex, claude, agy, dsh];
  const contents = files.map(file => readFileSync(file));
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const store = new Store(':memory:');
  t.after(() => store.close());
  const { actor: owner } = store.bootstrap();
  const workspaceId = 'seat-workspace';
  store.put('workspace', { id: workspaceId, name: 'Seat fixture', root: home, prefix: 'SEAT', sequence: 0, commonDir: null });
  const status = (harness: Harness, role: VerifiedRole): PairStatus => ({
    harness, role, status: harness === 'codex' && role === 'worker' ? 'PASS' : 'NOT_VERIFIED',
    reason: null, version: null, currentVersion: null, verifiedAt: null, checks: null,
  });
  const flow = new Workflow(store, Date.now, undefined, undefined, {
    status, matrix: () => harnesses.flatMap(harness => verifiedRoles.map(role => status(harness, role))),
  });
  const enroll = (role: 'lead' | 'worker') => (flow.execute(owner, 'actor_enroll',
    { workspaceId, role, name: 'Fixture ' + role, idempotencyKey: 'enroll-' + role }) as { actor: Actor }).actor;
  enroll('lead');
  const worker = enroll('worker');
  const { issue } = flow.execute(owner, 'issue_create',
    { workspaceId, title: 'Fixture issue', idempotencyKey: 'create' }) as { issue: Issue };
  const { issue: assigned } = flow.execute(owner, 'issue_assign', {
    workspaceId, issueId: issue.id, expectedVersion: issue.version, actorId: worker.id, harness: 'codex', idempotencyKey: 'assign',
  }) as { issue: Issue };
  assert.equal(assigned.assignee, worker.id);
  for (const [expectedVersion, model] of ['fixture-model', 'updated-model'].entries()) {
    const result = flow.execute(owner, 'automation_update', {
      workspaceId, expectedVersion, idempotencyKey: 'automation-' + model, enabled: true, limits: { reworkRounds: 2, dailyRuns: 30 },
      seats: { lead: null, pm: null, qa: null, worker: { actorId: worker.id, harness: 'codex', model } },
    }) as { settings: { seats: { worker: { model: string } } } };
    assert.equal(result.settings.seats.worker.model, model);
  }
  assert.deepEqual(files.map(file => readFileSync(file)), contents);
});

test('built connection CLI prints a placeholder without credentials and requires current-service', async t => {
  const directory = temporary(t);
  const repository = resolve('.');
  const script = join(repository, 'dist', 'cli.js');
  const env = { ...process.env, AGILEDEV_DATA_DIR: directory };
  delete env.AGILEDEV_TOKEN;
  delete env.AGILEDEV_ENDPOINT;
  await assert.rejects(exec(process.execPath, [script, 'connection', 'agy'], { env }), (error: { code?: number; stderr?: string }) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr ?? '', /^CURRENT_SERVICE_UNAVAILABLE:/);
    return true;
  });
  linkCurrentService(directory, repository);
  const result = await exec(process.execPath, [script, 'connection', 'agy'], { env });
  assert.deepEqual(JSON.parse(result.stdout).mcpServers.agiledev, mcpEntry(directory, tokenPlaceholder));
});

test('built connect CLI refuses an agent connection before creating a request and prints usage for an unknown harness', async t => {
  const directory = temporary(t);
  const script = resolve('dist', 'cli.js');
  const env = { ...process.env, AGILEDEV_DATA_DIR: directory };
  delete env.AGILEDEV_TOKEN;
  delete env.AGILEDEV_ENDPOINT;
  await assert.rejects(exec(process.execPath, [script, 'connect', 'codex', '--role', 'worker'],
    { env: { ...env, AGILEDEV_TOKEN: 'fixture-token' } }), (error: { code?: number; stderr?: string }) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr ?? '', /^Run agiledev connect locally outside an agent connection\./);
    return true;
  });
  assert.equal(existsSync(join(directory, 'workflow.sqlite')), false);
  await assert.rejects(exec(process.execPath, [script, 'connect', 'nothing', '--role', 'worker'], { env }),
    (error: { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr ?? '', /Usage: connect <codex\|claude-code\|dsh\|agy> --role <lead\|pm\|worker\|qa> \[--name <text>\] \[--workspace <id>\]/);
      return true;
    });
});
