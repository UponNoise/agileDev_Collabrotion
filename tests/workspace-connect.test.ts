import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { findSeatForActor } from '../src/automation.js';
import { harnesses, verifiedRoles, type AutomationSettings, type Harness, type Issue, type PairStatus, type VerifiedRole } from '../src/contracts.js';
import { createServer } from '../src/http.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

test('workspace_connect auto-registers a lead agent for registered project folders and rejects unregistered paths', async () => {
  const rootBase = mkdtempSync(join(tmpdir(), 'agiledev-ws-connect-'));
  const projectDir = join(rootBase, 'my-project');
  const nestedDir = join(projectDir, 'packages', 'app');
  const outsiderDir = join(rootBase, 'unrelated-project');
  mkdirSync(nestedDir, { recursive: true });
  mkdirSync(outsiderDir, { recursive: true });

  const store = new Store(':memory:');
  const owner = store.bootstrap();
  const flow = new Workflow(store);
  const { workspace } = flow.execute(owner.actor, 'workspace_register', {
    root: projectDir,
    name: 'My Project',
    prefix: 'MYP',
    idempotencyKey: 'ws-reg',
  }) as any;

  const server = createServer(store);
  const client = new Client({ name: 'ide-conversation', version: '1.0' });
  try {
    const endpoint = await server.listen({ host: '127.0.0.1', port: 0 });

    // Browser Origin must be rejected on /api/mcp/workspace-claim
    const browserAttempt = await server.inject({
      method: 'POST',
      url: '/api/mcp/workspace-claim',
      headers: { host: new URL(endpoint).host, origin: endpoint },
      payload: { workspaceRoot: projectDir },
    });
    assert.equal(browserAttempt.statusCode, 403);
    assert.equal(browserAttempt.json().error.code, 'ORIGIN_DENIED');

    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve('dist/cli.js'), 'mcp', '--shared'],
      env: { AGILEDEV_ENDPOINT: endpoint },
      stderr: 'pipe',
    }));

    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });

    // Unregistered directory is rejected
    const denied = await call('workspace_connect', { workspaceRoot: outsiderDir, harness: 'agy', name: 'Agy Lead' });
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /WORKSPACE_NOT_REGISTERED/);

    // Registered project subdirectory succeeds and auto-enrolls lead agent
    const connected = await call('workspace_connect', {
      workspaceRoot: nestedDir,
      harness: 'agy',
      name: 'Agy Lead',
    });
    assert.equal(connected.isError, undefined);
    const payload = connected.structuredContent as any;
    assert.equal(payload.workspaceId, workspace.id);
    assert.equal(payload.workspaceName, 'My Project');
    assert.equal(payload.role, 'lead');
    assert.equal(payload.name, 'Agy Lead');
    assert.ok(payload.session);
    assert.ok(Array.isArray(payload.operations) && payload.operations.includes('issue_create'));

    // Reconnecting from the same workspace reuses the enrolled agent identity
    const reconnected = await call('workspace_connect', {
      workspaceRoot: projectDir,
      harness: 'agy',
      name: 'Agy Lead',
    });
    assert.equal((reconnected.structuredContent as any).actorId, payload.actorId);

    // The claimed session can immediately create and list issues in its workspace
    const created = await call('session_call', {
      session: payload.session,
      operation: 'issue_create',
      input: {
        workspaceId: workspace.id,
        title: 'Kickoff requirement from IDE chat',
        idempotencyKey: 'ide-kickoff-1',
      },
    });
    assert.equal(created.isError, undefined);
    assert.equal((created.structuredContent?.issue as Issue).title, 'Kickoff requirement from IDE chat');

    // Cross-workspace access remains denied
    const crossWs = await call('session_call', {
      session: payload.session,
      operation: 'issue_list',
      input: { workspaceId: randomUUID() },
    });
    assert.equal(crossWs.isError, true);
    assert.match(JSON.stringify(crossWs.content), /SCOPE_DENIED/);

    await call('session_close', { session: payload.session });
  } finally {
    await client.close();
    await server.close();
    store.close();
    rmSync(rootBase, { recursive: true, force: true });
  }
});

test('automation_update auto-manages distinct per-role actors when actorId is omitted', () => {
  const store = new Store(':memory:');
  try {
    const owner = store.bootstrap();
    const workspaceId = 'auto-seat-ws';
    store.put('workspace', { id: workspaceId, name: 'Auto Seat', root: process.cwd(), prefix: 'AUT', sequence: 0, commonDir: null });
    const status = (harness: Harness, role: VerifiedRole): PairStatus => ({
      harness, role, status: 'PASS', reason: null, version: '1.0', currentVersion: '1.0', verifiedAt: Date.now(), checks: null,
    });
    const provider = { status, matrix: () => harnesses.flatMap(harness => verifiedRoles.map(role => status(harness, role))) };
    const flow = new Workflow(store, Date.now, undefined, undefined, provider);

    const first = flow.execute(owner.actor, 'automation_update', {
      workspaceId,
      idempotencyKey: randomUUID(),
      expectedVersion: 0,
      enabled: true,
      seats: {
        pm: { harness: 'dsh', model: 'deepseek-4.1-flash' },
        lead: { harness: 'agy', model: 'gemini-4-neon', effort: 'high' },
        worker: { harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        qa: { harness: 'dsh', model: 'gemini-4-hydrogen', effort: 'medium' },
      },
      limits: { reworkRounds: 2, dailyRuns: 30 },
    }) as { settings: AutomationSettings };

    const seats = first.settings.seats;
    assert.ok(seats.pm?.actorId);
    assert.ok(seats.lead?.actorId);
    assert.ok(seats.worker?.actorId);
    assert.ok(seats.qa?.actorId);
    // Worker and QA must receive distinct managed actor IDs to preserve independent QA
    assert.notEqual(seats.worker?.actorId, seats.qa?.actorId);
    assert.equal(seats.worker?.model, 'gpt-6.3-astra');
    assert.equal(seats.worker?.effort, 'medium');

    // Subsequent update without actorId reuses the managed seat actors cleanly
    const second = flow.execute(owner.actor, 'automation_update', {
      workspaceId,
      idempotencyKey: randomUUID(),
      expectedVersion: 1,
      enabled: true,
      seats: {
        pm: { harness: 'dsh', model: 'deepseek-4.1-flash' },
        lead: { harness: 'agy', model: 'gemini-4-neon', effort: 'high' },
        worker: { harness: 'codex', model: 'gpt-6.3-astra', effort: 'low' },
        qa: { harness: 'dsh', model: 'gemini-4-hydrogen', effort: 'medium' },
      },
      limits: { reworkRounds: 2, dailyRuns: 30 },
    }) as { settings: AutomationSettings };

    assert.equal(second.settings.seats.worker?.actorId, seats.worker?.actorId);
    assert.equal(second.settings.seats.worker?.effort, 'low');
    assert.equal(second.settings.seats.qa?.actorId, seats.qa?.actorId);

    // Multi-candidate role pools create distinct managed actors per (harness, model, effort)
    const pooled = flow.execute(owner.actor, 'automation_update', {
      workspaceId,
      idempotencyKey: randomUUID(),
      expectedVersion: 2,
      enabled: true,
      seats: {
        pm: { harness: 'agy', model: 'gemini-4-neon-high', effort: 'high' },
        lead: { harness: 'agy', model: 'gemini-4-carbon-high', effort: 'high' },
        worker: { harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        qa: { harness: 'dsh', model: 'deepseek-flash' },
      },
      seatPools: {
        pm: [{ harness: 'agy', model: 'gemini-4-neon-high', effort: 'high' }],
        lead: [
          { harness: 'agy', model: 'gemini-4-carbon-high', effort: 'high' },
          { harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
          { harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' },
        ],
        worker: [
          { harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
          { harness: 'agy', model: 'gemini-helium-high', effort: 'high' },
          { harness: 'agy', model: 'gemini-4-hydrogen-high', effort: 'high' },
        ],
        qa: [
          { harness: 'dsh', model: 'deepseek-flash' },
          { harness: 'dsh', model: 'gemini-4-hydrogen' },
          { harness: 'codex', model: 'gpt-6.2-terra' },
        ],
      },
      limits: { reworkRounds: 2, dailyRuns: 30 },
    }) as { settings: AutomationSettings };

    const workerPool = pooled.settings.seatPools!.worker;
    assert.equal(workerPool.length, 3);
    assert.equal(new Set(workerPool.map(item => item.actorId)).size, 3);
    assert.equal(pooled.settings.seats.worker?.actorId, workerPool[0]!.actorId);
    assert.equal(pooled.settings.seatPools!.lead.length, 3);
    assert.equal(pooled.settings.seatPools!.qa.length, 3);

    // Runner lookup resolves the exact model/effort for any secondary candidate in the pool
    const heliumCandidate = workerPool[1]!;
    const resolved = findSeatForActor(pooled.settings, 'worker', heliumCandidate.actorId, 'agy');
    assert.deepEqual(resolved, heliumCandidate);
  } finally {
    store.close();
  }
});
