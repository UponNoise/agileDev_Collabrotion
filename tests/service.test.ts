import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureService, processExists, readDescriptor, requireService, serviceAvailable, stopService } from '../src/service-launcher.js';
import { LocalClient } from '../src/client.js';
import { DomainError } from '../src/contracts.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
const script = resolve('dist/cli.js');
function fixtureEnvironment(directory: string): NodeJS.ProcessEnv {
  const env = { ...process.env, AGILEDEV_DATA_DIR: directory, AGILEDEV_PORT: '0', AGILEDEV_RUNNER_ENABLED: '0' };
  delete env.AGILEDEV_ENDPOINT; delete env.AGILEDEV_TOKEN; delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
async function ownerStartRequired(args: string[], env: NodeJS.ProcessEnv) {
  await assert.rejects(exec(process.execPath, [script, ...args], { env, windowsHide: true, timeout: 5000 }), (error: any) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /SERVICE_OWNER_START_REQUIRED/);
    assert.match(error.stderr, /desktop app.*service-start/);
    assert.equal(error.stdout, '');
    return true;
  });
}

function failMetadataRename(env: NodeJS.ProcessEnv, code: string, targets: string[]): NodeJS.ProcessEnv {
  const preload = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (${JSON.stringify(targets)}.includes(basename(destination))) {
        throw Object.assign(new Error('Injected metadata rename failure'), { code: ${JSON.stringify(code)} });
      }
      return rename(source, destination);
    };
    syncBuiltinESMExports();
  `;
  const url = `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`;
  return { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import=${url}`.trim() };
}

test('owner daemon publishes lock and descriptor on EXDEV and reconnects after restart', { timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-exdev-'));
  const env = fixtureEnvironment(directory);
  const fallback = failMetadataRename(env, 'EXDEV', ['daemon.lock', 'daemon.json']);
  try {
    await assert.rejects(exec(process.execPath, [script, 'serve'], {
      env: failMetadataRename(env, 'EACCES', ['daemon.json']), windowsHide: true, timeout: 5000,
    }), { code: 1, stderr: /Injected metadata rename failure/ });
    assert.ok(readdirSync(directory).every(name => !['daemon.lock', 'daemon.json'].includes(name) && !name.endsWith('.tmp')));

    await exec(process.execPath, [script, 'service-start'], { env: fallback, windowsHide: true, timeout: 25000 });
    const first = await requireService(directory);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'daemon.lock'), 'utf8')), { pid: first.pid, instance: first.instance });
    await assert.rejects(exec(process.execPath, [script, 'serve'], { env: fallback, windowsHide: true, timeout: 5000 }), {
      code: 1, stderr: /A live process owns the service lock/,
    });
    assert.equal(await stopService(directory), true);
    await ownerStartRequired(['mcp'], { ...env, AGILEDEV_TOKEN: 'private-offline-agent-fixture' });
    await exec(process.execPath, [script, 'service-start'], { env: fallback, windowsHide: true, timeout: 25000 });
    const second = await requireService(directory);
    assert.notEqual(second.instance, first.instance);
    assert.equal(second.ownerToken, first.ownerToken);
    assert.ok(readdirSync(directory).every(name => !name.endsWith('.tmp')));
  } finally {
    await stopService(directory);
  }
});

test('offline agent entries and ordinary owner commands never start a service', { timeout: 20000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-offline-'));
  const env = fixtureEnvironment(directory);
  for (const args of [['mcp'], ['command', 'workspace_list']]) {
    await ownerStartRequired(args, { ...env, AGILEDEV_TOKEN: 'private-offline-agent-fixture' });
  }
  for (const harness of ['codex', 'claude-code', 'dsh', 'agy']) {
    await assert.rejects(exec(process.execPath, [script, 'connection', harness], { env, windowsHide: true, timeout: 5000 }),
      (error: { code?: number; stdout?: string; stderr?: string }) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        assert.match(error.stderr ?? '', /^CURRENT_SERVICE_UNAVAILABLE:/);
        return true;
      });
  }
  await ownerStartRequired(['command', 'workspace_list'], env);
  await delay(100);
  assert.deepEqual(readdirSync(directory), []);
});

test('owner launchers share one daemon; bridge disconnect preserves it and a crash requires explicit owner restart', { timeout: 40000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-'));
  const env = fixtureEnvironment(directory);
  const entries: Client[] = [];
  try {
    const launched = await Promise.all(['ui', 'service-start', 'ui', 'service-start'].map(command => exec(process.execPath, [script, command], { env, windowsHide: true, timeout: 25000 })));
    const metadata = launched.map(result => JSON.parse(result.stdout));
    assert.equal(new Set(metadata.map(value => value.url ?? value.endpoint)).size, 1);
    for (const value of metadata.filter(value => value.endpoint)) assert.deepEqual(Object.keys(value).sort(), ['endpoint', 'instance', 'pid']);
    const descriptor = readDescriptor(directory)!;
    assert.equal(await serviceAvailable(descriptor, directory), true);
    const owner = new LocalClient(descriptor.endpoint, descriptor.ownerToken);
    const workspace = (await owner.command('workspace_register', { root: directory, name: 'Lifecycle fixture', prefix: 'LIFE', idempotencyKey: 'workspace' })).workspace;
    const created = await owner.command('issue_create', { workspaceId: workspace.id, title: 'Retained after UI closes', idempotencyKey: 'issue' });
    const credentials = [];
    for (const harness of ['codex', 'claude-code', 'dsh']) credentials.push(await owner.command('actor_enroll', { workspaceId: workspace.id, role: 'lead', name: harness, idempotencyKey: harness }));
    assert.equal(await stopService(directory), true);
    assert.equal(await stopService(directory), false);
    await ownerStartRequired(['mcp'], { ...env, AGILEDEV_TOKEN: credentials[0]!.token });
    assert.deepEqual(readDescriptor(directory), descriptor);
    await exec(process.execPath, [script, 'service-start'], { env, windowsHide: true, timeout: 25000 });
    await Promise.all(credentials.map(async (entry, index) => {
      const client = new Client({ name: `silent-entry-${index}`, version: '0.1.0' });
      const defined = Object.fromEntries(Object.entries(env).filter((p): p is [string, string] => p[1] !== undefined));
      delete defined.AGILEDEV_ENDPOINT;
      const transport = new StdioClientTransport({ command: process.execPath, args: [script, 'mcp'], cwd: resolve('.'), env: { ...defined, AGILEDEV_TOKEN: entry.token }, stderr: 'pipe' });
      entries.push(client); await client.connect(transport);
      const issue = await client.callTool({ name: 'issue_get', arguments: { workspaceId: workspace.id, issueId: created.issue.id } });
      assert.equal((issue.structuredContent as any).issue.id, created.issue.id);
    }));
    const restarted = readDescriptor(directory)!;
    assert.notEqual(restarted.instance, descriptor.instance);
    assert.notEqual(restarted.pid, descriptor.pid);
    assert.equal(restarted.ownerToken, descriptor.ownerToken);
    const reconnected = new LocalClient(restarted.endpoint, restarted.ownerToken);
    assert.equal((await reconnected.command('issue_get', { workspaceId: workspace.id, issueId: created.issue.id })).issue.state, 'NOT_STARTED');
    const duplicate = await exec(process.execPath, [script, 'serve'], { env, windowsHide: true }).then(() => null, error => error);
    assert.ok(duplicate);
    assert.match(duplicate.stderr, /live process owns/);
    assert.equal(readDescriptor(directory)!.pid, restarted.pid);
    const oldInstance = await fetch(`${restarted.endpoint}/api/service/stop`, { method: 'POST', headers: { authorization: `Bearer ${restarted.stopToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ instance: descriptor.instance }) });
    assert.equal(oldInstance.status, 409);
    const agentStop = await fetch(`${restarted.endpoint}/api/service/stop`, { method: 'POST', headers: { authorization: `Bearer ${credentials[0]!.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ instance: restarted.instance }) });
    assert.equal(agentStop.status, 401);
    const pairing = await reconnected.request('/api/ui/pairing', {});
    const login = await fetch(`${restarted.endpoint}/api/ui/login`, { method: 'POST', headers: { origin: restarted.endpoint, 'content-type': 'application/json' }, body: JSON.stringify({ code: pairing.code }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const { csrf } = await login.json() as any;
    const browserStop = await fetch(`${restarted.endpoint}/api/service/stop`, { method: 'POST', headers: { origin: restarted.endpoint, cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: JSON.stringify({ instance: restarted.instance }) });
    assert.equal(browserStop.status, 401);
    await entries[0]!.close();
    assert.equal(await serviceAvailable(restarted, directory), true);
    assert.notEqual((await entries[1]!.callTool({ name: 'issue_get', arguments: { workspaceId: workspace.id, issueId: created.issue.id } })).isError, true);
    process.kill(restarted.pid, 'SIGKILL');
    const deadline = Date.now() + 3000;
    while (processExists(restarted.pid) && Date.now() < deadline) await delay(50);
    assert.equal(processExists(restarted.pid), false);
    const interrupted = await entries[1]!.callTool({ name: 'workspace_list', arguments: {} });
    assert.equal(interrupted.isError, true);
    await ownerStartRequired(['mcp'], { ...env, AGILEDEV_TOKEN: credentials[0]!.token });
    await ownerStartRequired(['command', 'workspace_list'], { ...env, AGILEDEV_TOKEN: credentials[0]!.token });
    const generated = await exec(process.execPath, [script, 'connection', 'codex'], {
      env: { ...env, AGILEDEV_TOKEN: credentials[0]!.token }, windowsHide: true, timeout: 5000,
    });
    assert.ok(!generated.stdout.includes('AGILEDEV_TOKEN'));
    assert.ok(!generated.stdout.includes(credentials[0]!.token));
    assert.deepEqual(readDescriptor(directory), restarted);
    assert.equal(processExists(restarted.pid), false);
    await Promise.all(entries.map(client => client.close())); entries.length = 0;
    const recovered = await Promise.all(Array.from({ length: 3 }, () => exec(process.execPath, [script, 'ui'], { env, windowsHide: true, timeout: 25000 })));
    assert.equal(new Set(recovered.map(result => JSON.parse(result.stdout).url)).size, 1);
    const current = readDescriptor(directory)!;
    assert.notEqual(current.instance, restarted.instance);
    assert.equal((await new LocalClient(current.endpoint, current.ownerToken).command('issue_get', { workspaceId: workspace.id, issueId: created.issue.id })).issue.id, created.issue.id);
  } finally {
    await Promise.allSettled(entries.map(client => client.close()));
    await stopService(directory);
  }
});

test('explicit endpoint commands require an agent token and never forward the local owner credential', { timeout: 15000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-endpoint-'));
  const env = fixtureEnvironment(directory);
  const requests: unknown[] = [];
  const receiver = createServer((request, response) => { requests.push(request.headers.authorization); response.end('{}'); });
  await new Promise<void>(done => receiver.listen(0, '127.0.0.1', done));
  const foreignEndpoint = `http://127.0.0.1:${(receiver.address() as any).port}`;
  try {
    await exec(process.execPath, [script, 'service-start'], { env, windowsHide: true });
    const descriptor = readDescriptor(directory)!;
    const owner = new LocalClient(descriptor.endpoint, descriptor.ownerToken);
    const workspace = (await owner.command('workspace_register', { root: directory, name: 'Explicit endpoint fixture', prefix: 'EP', idempotencyKey: 'workspace' })).workspace;
    const credential = await owner.command('actor_enroll', { workspaceId: workspace.id, role: 'lead', name: 'Endpoint agent', idempotencyKey: 'lead' });
    const input = join(directory, 'input.json'); writeFileSync(input, '{}');
    await assert.rejects(exec(process.execPath, [script, 'command', 'workspace_list', input], { env, windowsHide: true }), /AGENT_CREDENTIAL_REQUIRED/);
    const scoped = await exec(process.execPath, [script, 'command', 'workspace_list', input], { env: { ...env, AGILEDEV_ENDPOINT: descriptor.endpoint, AGILEDEV_TOKEN: credential.token }, windowsHide: true });
    assert.equal(JSON.parse(scoped.stdout).workspaces[0].id, workspace.id);
    await assert.rejects(exec(process.execPath, [script, 'command', 'workspace_list', input], { env: { ...env, AGILEDEV_ENDPOINT: foreignEndpoint }, windowsHide: true, timeout: 5000 }), (error: any) => {
      assert.match(error.stderr, /AGENT_CREDENTIAL_REQUIRED/);
      assert.ok(!error.stderr.includes(descriptor.ownerToken));
      return true;
    });
    assert.deepEqual(requests, []);
    assert.equal(await serviceAvailable(descriptor, directory), true);
  } finally {
    await stopService(directory);
    await new Promise<void>((done, fail) => receiver.close(error => error ? fail(error) : done()));
  }
});

test('launcher rejects foreign descriptors and refuses to replace a live uncertain lock', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-denial-'));
  const descriptor = join(directory, 'daemon.json');
  writeFileSync(descriptor, JSON.stringify({ endpoint: 'https://example.org', ownerToken: 'private-fixture', pid: process.pid, instance: randomUUID() }));
  const before = readFileSync(descriptor, 'utf8');
  await assert.rejects(ensureService({ dataDir: directory, node: process.execPath, script, timeoutMs: 200 }), { code: 'INVALID_SERVICE_METADATA' });
  await assert.rejects(requireService(directory), { code: 'INVALID_SERVICE_METADATA' });
  assert.equal(readFileSync(descriptor, 'utf8'), before);
  const held = mkdtempSync(join(tmpdir(), 'agiledev-service-held-'));
  const lock = JSON.stringify({ pid: process.pid, instance: randomUUID() });
  writeFileSync(join(held, 'daemon.lock'), lock);
  await assert.rejects(ensureService({ dataDir: held, node: process.execPath, script, timeoutMs: 200 }), { code: 'SERVICE_UNAVAILABLE' });
  await assert.rejects(requireService(held), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(readFileSync(join(held, 'daemon.lock'), 'utf8'), lock);
});

test('generated local connection discovers an explicit owner restart while explicit endpoints remain pinned', { timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-config-'));
  const env = fixtureEnvironment(directory);
  let client: Client | undefined;
  let oldPortReservation: ReturnType<typeof createServer> | undefined;
  try {
    await exec(process.execPath, [script, 'service-start'], { env, windowsHide: true });
    const descriptor = readDescriptor(directory)!;
    const owner = new LocalClient(descriptor.endpoint, descriptor.ownerToken);
    const workspace = (await owner.command('workspace_register', { root: directory, name: 'Generated config fixture', prefix: 'CFG', idempotencyKey: 'workspace' })).workspace;
    const credential = await owner.command('actor_enroll', { workspaceId: workspace.id, role: 'lead', name: 'Configured lead', idempotencyKey: 'lead' });
    let connection: any;
    for (const format of ['codex', 'claude-code', 'dsh', 'agy']) {
      const generated = await exec(process.execPath, [script, 'connection', format], { env: { ...env, AGILEDEV_TOKEN: credential.token }, windowsHide: true });
      assert.ok(generated.stdout.includes('AGILEDEV_DATA_DIR'));
      assert.ok(!generated.stdout.includes('AGILEDEV_ENDPOINT'));
      assert.ok(!generated.stdout.includes(credential.token) && !generated.stdout.includes(descriptor.ownerToken));
      if (format === 'claude-code') connection = JSON.parse(generated.stdout).mcpServers.agiledev;
      const explicit = await exec(process.execPath, [script, 'connection', format], { env: { ...env, AGILEDEV_TOKEN: credential.token, AGILEDEV_ENDPOINT: descriptor.endpoint }, windowsHide: true });
      assert.ok(explicit.stdout.includes('AGILEDEV_ENDPOINT'));
      assert.ok(!explicit.stdout.includes('AGILEDEV_DATA_DIR'));
    }
    assert.equal(connection.env.AGILEDEV_DATA_DIR, directory);
    assert.equal(connection.env.AGILEDEV_TOKEN, undefined);
    async function list(client: Client) {
      const pair = await exec(process.execPath, [script, 'mcp-pair'], { env: { ...env, AGILEDEV_TOKEN: credential.token }, windowsHide: true });
      const { code } = JSON.parse(pair.stdout);
      const opened = await client.callTool({ name: 'session_open', arguments: { code } });
      const session = opened.structuredContent?.session;
      assert.equal(typeof session, 'string');
      return client.callTool({ name: 'session_call', arguments: { session, operation: 'workspace_list', input: {} } });
    }
    const defined = Object.fromEntries(Object.entries(env).filter((p): p is [string, string] => p[1] !== undefined));
    client = new Client({ name: 'generated-config-before-restart', version: '0.1.0' });
    await client.connect(new StdioClientTransport({ command: connection.command, args: connection.args, env: { ...defined, ...connection.env, AGILEDEV_TOKEN: credential.token }, stderr: 'pipe' }));
    assert.equal(((await list(client)).structuredContent as any).workspaces[0].id, workspace.id);
    await client.close(); client = undefined;
    assert.equal(await serviceAvailable(descriptor, directory), true);
    assert.equal(await stopService(directory), true);
    await ownerStartRequired(connection.args.slice(1), { ...defined, ...connection.env, AGILEDEV_TOKEN: credential.token });
    assert.deepEqual(readDescriptor(directory), descriptor);
    oldPortReservation = createServer();
    await new Promise<void>((done, fail) => { oldPortReservation!.once('error', fail); oldPortReservation!.listen(Number(new URL(descriptor.endpoint).port), '127.0.0.1', done); });
    await exec(process.execPath, [script, 'service-start'], { env, windowsHide: true });
    const restarted = readDescriptor(directory)!;
    assert.notEqual(restarted.instance, descriptor.instance);
    assert.notEqual(restarted.endpoint, descriptor.endpoint);
    client = new Client({ name: 'generated-config-fixture', version: '0.1.0' });
    await client.connect(new StdioClientTransport({ command: connection.command, args: connection.args, env: { ...defined, ...connection.env, AGILEDEV_TOKEN: credential.token }, stderr: 'pipe' }));
    const result = await list(client);
    assert.equal((result.structuredContent as any).workspaces[0].id, workspace.id);
    await client.close(); client = undefined;
    assert.equal(await serviceAvailable(restarted, directory), true);
    assert.equal(readDescriptor(directory)!.instance, restarted.instance);
  } finally {
    await client?.close(); await stopService(directory);
    if (oldPortReservation?.listening) await new Promise<void>((done, fail) => oldPortReservation!.close(error => error ? fail(error) : done()));
  }
});

test('service identity and version mismatches stop attachment before any credential is transmitted', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-identity-'));
  const instance = randomUUID();
  let identity: any = { name: 'agiledev-collaboration', version: '0.1.0', instance: randomUUID(), pid: process.pid };
  const authorizations: unknown[] = [];
  const server = createServer((request, response) => { authorizations.push(request.headers.authorization); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(identity)); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${(server.address() as any).port}`;
  writeFileSync(join(directory, 'daemon.json'), JSON.stringify({ endpoint, ownerToken: 'a'.repeat(43), pid: process.pid, instance }));
  writeFileSync(join(directory, 'daemon.lock'), JSON.stringify({ pid: process.pid, instance }));
  try {
    const options = { dataDir: directory, node: process.execPath, script, timeoutMs: 200 };
    await assert.rejects(ensureService(options), { code: 'SERVICE_IDENTITY_MISMATCH' });
    await assert.rejects(requireService(directory), { code: 'SERVICE_IDENTITY_MISMATCH' });
    identity = { ...identity, instance, version: '999.0.0' };
    await assert.rejects(ensureService(options), { code: 'SERVICE_VERSION_MISMATCH' });
    await assert.rejects(requireService(directory), { code: 'SERVICE_VERSION_MISMATCH' });
    assert.deepEqual(authorizations, [undefined, undefined, undefined, undefined]);
  } finally { await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())); }
});

test('refused CLI commands print one-line JSON with code and remedy on stderr while other failures keep plain output', { timeout: 20000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-refusal-'));
  const env = fixtureEnvironment(directory);
  try {
    await exec(process.execPath, [script, 'service-start'], { env, windowsHide: true });
    const descriptor = readDescriptor(directory)!;
    const owner = new LocalClient(descriptor.endpoint, descriptor.ownerToken);
    const workspace = (await owner.command('workspace_register', { root: directory, name: 'Refusal fixture', prefix: 'REF', idempotencyKey: 'workspace' })).workspace;
    const lead = await owner.command('actor_enroll', { workspaceId: workspace.id, role: 'lead', name: 'Refusal lead', idempotencyKey: 'lead' });
    const worker = await owner.command('actor_enroll', { workspaceId: workspace.id, role: 'worker', name: 'Refusal worker', idempotencyKey: 'worker' });
    const issue = (await owner.command('issue_create', { workspaceId: workspace.id, title: 'Refusal check', idempotencyKey: 'issue' })).issue;
    await owner.command('issue_update', { workspaceId: workspace.id, issueId: issue.id, expectedVersion: 1, priority: 1, idempotencyKey: 'bump' });

    await assert.rejects(
      new LocalClient(descriptor.endpoint, lead.token).command('issue_update', { workspaceId: workspace.id, issueId: issue.id, expectedVersion: 1, priority: 2, idempotencyKey: 'stale-client' }),
      (error: unknown) => {
        assert.ok(error instanceof DomainError);
        assert.equal(error.code, 'VERSION_CONFLICT');
        assert.deepEqual(error.details, { currentVersion: 2 });
        assert.deepEqual(error.remedy, { role: 'caller', action: 'Reload the issue, run, defect or iteration before retrying with its current version.' });
        return true;
      }
    );

    const conflictFile = join(directory, 'conflict.json');
    writeFileSync(conflictFile, JSON.stringify({ workspaceId: workspace.id, issueId: issue.id, expectedVersion: 1, priority: 3, idempotencyKey: 'stale-cli' }));
    await assert.rejects(
      exec(process.execPath, [script, 'command', 'issue_update', conflictFile], { env: { ...env, AGILEDEV_ENDPOINT: descriptor.endpoint, AGILEDEV_TOKEN: lead.token }, windowsHide: true, timeout: 5000 }),
      (error: any) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        const line = error.stderr.trim();
        assert.ok(!line.includes('\n'));
        const payload = JSON.parse(line);
        assert.deepEqual(Object.keys(payload), ['error']);
        assert.deepEqual(Object.keys(payload.error), ['code', 'message', 'details', 'remedy']);
        assert.equal(payload.error.code, 'VERSION_CONFLICT');
        assert.equal(typeof payload.error.message, 'string');
        assert.deepEqual(payload.error.details, { currentVersion: 2 });
        assert.equal(payload.error.remedy.role, 'caller');
        assert.match(payload.error.remedy.action, /current version/);
        return true;
      }
    );

    const deniedFile = join(directory, 'denied.json');
    writeFileSync(deniedFile, JSON.stringify({ expectedVersion: -1 }));
    await assert.rejects(
      exec(process.execPath, [script, 'command', 'design_decide', deniedFile], { env: { ...env, AGILEDEV_ENDPOINT: descriptor.endpoint, AGILEDEV_TOKEN: worker.token }, windowsHide: true, timeout: 5000 }),
      (error: any) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        const line = error.stderr.trim();
        assert.ok(!line.includes('\n'));
        const payload = JSON.parse(line);
        assert.equal(payload.error.code, 'ROLE_DENIED');
        assert.equal(payload.error.details, null);
        assert.equal(payload.error.remedy.role, 'caller');
        assert.match(payload.error.remedy.action, /role profile/);
        return true;
      }
    );

    const workspaceListFile = join(directory, 'workspace-list.json');
    writeFileSync(workspaceListFile, '{}');
    await assert.rejects(
      exec(process.execPath, [script, 'command', 'workspace_list', workspaceListFile], { env: { ...env, AGILEDEV_ENDPOINT: descriptor.endpoint, AGILEDEV_TOKEN: 'invalid-token-fixture' }, windowsHide: true, timeout: 5000 }),
      (error: any) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        const line = error.stderr.trim();
        assert.ok(!line.includes('\n'));
        const payload = JSON.parse(line);
        assert.equal(payload.error.code, 'UNAUTHENTICATED');
        assert.match(payload.error.message, /credential/i);
        assert.ok(payload.error.remedy);
        return true;
      }
    );

    await assert.rejects(
      exec(process.execPath, [script, 'command'], { env, windowsHide: true, timeout: 5000 }),
      (error: any) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        assert.match(error.stderr, /Usage: command/);
        return true;
      }
    );
  } finally {
    await stopService(directory);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('command reads input that starts with a UTF-8 byte order mark', { timeout: 20000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agiledev-service-bom-'));
  const env = fixtureEnvironment(directory);
  const runStdin = (cliArgs: string[], stdin: Buffer | string, runEnv: NodeJS.ProcessEnv) =>
    new Promise<{ stdout: string; stderr: string; code: number | null }>((done) => {
      const child = execFile(process.execPath, [script, ...cliArgs], { env: runEnv, windowsHide: true, timeout: 5000 }, (error: any, stdout, stderr) => {
        done({ stdout, stderr, code: error ? (typeof error.code === 'number' ? error.code : 1) : 0 });
      });
      child.stdin!.end(stdin);
    });
  try {
    await exec(process.execPath, [script, 'service-start'], { env, windowsHide: true });
    const descriptor = readDescriptor(directory)!;
    const owner = new LocalClient(descriptor.endpoint, descriptor.ownerToken);
    const workspace = (await owner.command('workspace_register', { root: directory, name: 'BOM fixture', prefix: 'BOM', idempotencyKey: 'workspace' })).workspace;
    const lead = await owner.command('actor_enroll', { workspaceId: workspace.id, role: 'lead', name: 'BOM lead', idempotencyKey: 'lead' });
    const callEnv = { ...env, AGILEDEV_ENDPOINT: descriptor.endpoint, AGILEDEV_TOKEN: lead.token };

    const json = JSON.stringify({ workspaceId: workspace.id });
    const plainFile = join(directory, 'plain.json');
    const bomFile = join(directory, 'bom.json');
    const bomBytes = Buffer.from([0xEF, 0xBB, 0xBF]);
    writeFileSync(plainFile, json, 'utf8');
    writeFileSync(bomFile, Buffer.concat([bomBytes, Buffer.from(json, 'utf8')]));

    const plainFileResult = await exec(process.execPath, [script, 'command', 'issue_list', plainFile], { env: callEnv, windowsHide: true, timeout: 5000 });
    const bomFileResult = await exec(process.execPath, [script, 'command', 'issue_list', bomFile], { env: callEnv, windowsHide: true, timeout: 5000 });
    assert.equal(bomFileResult.stdout, plainFileResult.stdout);

    const plainStdinResult = await runStdin(['command', 'issue_list', '-'], json, callEnv);
    const bomStdinResult = await runStdin(['command', 'issue_list', '-'], Buffer.concat([bomBytes, Buffer.from(json, 'utf8')]), callEnv);
    assert.equal(plainStdinResult.code, 0);
    assert.equal(bomStdinResult.code, 0);
    assert.equal(bomStdinResult.stdout, plainStdinResult.stdout);
    assert.equal(bomStdinResult.stdout, plainFileResult.stdout);

    for (const [name, content] of [
      ['double-bom.json', Buffer.concat([bomBytes, bomBytes, Buffer.from(json, 'utf8')])],
      ['inner-bom.json', Buffer.from(`{\uFEFF"workspaceId":${JSON.stringify(workspace.id)}}`, 'utf8')],
      ['empty.json', Buffer.alloc(0)],
      ['invalid.json', Buffer.from('{', 'utf8')]
    ] as const) {
      const badFile = join(directory, name);
      writeFileSync(badFile, content);
      await assert.rejects(
        exec(process.execPath, [script, 'command', 'issue_list', badFile], { env: callEnv, windowsHide: true, timeout: 5000 }),
        (error: any) => {
          assert.equal(error.code, 1, name);
          assert.equal(error.stdout, '', name);
          assert.ok(!error.stderr.trim().startsWith('{'), name);
          assert.ok(error.stderr.trim().length > 0, name);
          return true;
        }
      );
    }
  } finally {
    await stopService(directory);
    rmSync(directory, { recursive: true, force: true });
  }
});
