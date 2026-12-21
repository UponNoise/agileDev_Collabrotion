import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Actor, Issue, PairStatus, Run, Workspace } from '../src/contracts.js';
import { FlowDriver } from '../src/flow-driver.js';
import { handoffPromptContext, listHandoffs } from '../src/handoffs.js';
import type { HarnessVerificationProvider } from '../src/harness-verification.js';
import { sealSnapshot } from '../src/snapshots.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';

function passingVerification(): HarnessVerificationProvider {
  const pass = (harness: PairStatus['harness'], role: PairStatus['role']): PairStatus => ({
    harness, role, status: 'PASS', reason: null, version: '1.0.0', currentVersion: '1.0.0',
    verifiedAt: Date.now(), checks: { RESULT: 'PASS', CONFINEMENT: 'PASS', OPERATIONS: 'PASS', NO_WINDOW: 'PASS' },
  });
  return {
    status: pass,
    matrix: () => [pass('codex', 'worker'), pass('dsh', 'qa'), pass('agy', 'lead'), pass('dsh', 'pm')],
  };
}

test('per-requirement Swarm Board isolates handoff cards, propagates testPlan, and resumes active flows automatically', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agiledev-swarm-board-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });

  const store = new Store(':memory:');
  t.after(() => store.close());
  const { actor: owner } = store.bootstrap();
  const flow = new Workflow(store, Date.now, undefined, undefined, passingVerification());
  const { workspace } = flow.execute(owner, 'workspace_register', {
    root: repoDir, name: 'Swarm WS', prefix: 'SWM', idempotencyKey: 'ws',
  }) as { workspace: Workspace };

  const enroll = (role: 'lead' | 'pm' | 'worker' | 'qa', name: string) =>
    (flow.execute(owner, 'actor_enroll', { workspaceId: workspace.id, role, name, idempotencyKey: `e-${name}` }) as { actor: Actor }).actor;
  const lead = enroll('lead', 'Neon Lead');
  const pm = enroll('pm', 'DSH PM');
  const worker = enroll('worker', 'Codex Worker');
  const qa = enroll('qa', 'DSH QA');

  // Create two separate requirements A and B to verify strict per-requirement isolation
  const issueA = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, title: 'Feature A Login', description: 'Build login', idempotencyKey: 'i-a',
  }) as { issue: Issue }).issue;
  const issueB = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, title: 'Feature B Billing', description: 'Build billing', idempotencyKey: 'i-b',
  }) as { issue: Issue }).issue;

  // Lead drafts & submits design with explicit testPlan on A
  flow.execute(lead, 'design_set', {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: issueA.version,
    humanSummary: 'Login flow summary',
    agentSpec: 'Implement src/login.ts',
    testPlan: 'Verify valid credentials pass and bad password returns 401.',
    criteria: ['AC-A1'],
    idempotencyKey: 'des-a',
  });
  const designA = flow.design(store.get<Issue>('issue', issueA.id))!;
  assert.equal(designA.testPlan, 'Verify valid credentials pass and bad password returns 401.');

  flow.execute(lead, 'design_submit', {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: store.get<Issue>('issue', issueA.id).version, idempotencyKey: 'dsub-a',
  });
  const packetA = flow.execute(owner, 'issue_get', { workspaceId: workspace.id, issueId: issueA.id, view: 'full' }) as { designRisks?: { hash: string }; handoffs: { stage: string }[] };
  assert.equal(packetA.handoffs.length, 1);
  assert.equal(packetA.handoffs[0]?.stage, 'DESIGN');

  // Requirement B has zero handoffs from A
  assert.deepEqual(listHandoffs(store, workspace.id, issueB.id), []);
  assert.equal(handoffPromptContext(store, store.get<Issue>('issue', issueB.id)), null);

  // Approve A, assign, configure QA, dispatch & submit delivery
  flow.execute(owner, 'design_decide', {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: store.get<Issue>('issue', issueA.id).version,
    designId: designA.id, designHash: designA.hash, ...(packetA.designRisks ? { riskHash: packetA.designRisks.hash } : {}), decision: 'APPROVED', idempotencyKey: 'dapp-a',
  });
  flow.execute(owner, 'issue_assign', {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: store.get<Issue>('issue', issueA.id).version,
    actorId: worker.id, harness: 'codex', idempotencyKey: 'asg-a',
  });
  flow.execute(owner, 'qa_configure', {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: store.get<Issue>('issue', issueA.id).version,
    actorId: qa.id, harness: 'dsh', checkProfileIds: [], idempotencyKey: 'qac-a',
  });
  const { run } = flow.execute(owner, 'work_dispatch', {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: store.get<Issue>('issue', issueA.id).version,
    designId: designA.id, scopeRevision: 1, start: 'workspace', idempotencyKey: 'disp-a',
  }) as { run: Run };

  const execDir = join(dir, 'exec-a');
  mkdirSync(execDir, { recursive: true });
  writeFileSync(join(execDir, 'login.ts'), 'export const login = () => true;\n');
  const execActor: Actor = { id: 'exec-a', role: 'worker', name: 'Exec', principalId: worker.id, runId: run.id, workspaceIds: [workspace.id], sessionId: 'sess-w-a' };
  store.put('actor', execActor, workspace.id);
  run.state = 'STARTING'; run.coordinatorId = 'c-1'; run.executionActorId = execActor.id; run.executionRoot = execDir; run.providerSessionId = 'prov-w-a';
  store.put('run', run, workspace.id);
  flow.claimReservedWork(execActor, {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: store.get<Issue>('issue', issueA.id).version, designId: designA.id, scopeRevision: 1, idempotencyKey: 'clm-a',
  });
  run.state = 'RUNNING'; store.put('run', run, workspace.id);
  const curA = store.get<Issue>('issue', issueA.id);
  flow.execute(execActor, 'work_submit', {
    workspaceId: workspace.id, issueId: issueA.id, expectedVersion: curA.version, fence: curA.fence,
    summary: 'Implemented login.ts with unit checks.', humanSummary: '已完成登录模块实现', files: ['login.ts'], idempotencyKey: 'sub-a',
  });
  const afterSubmit = store.get<Issue>('issue', issueA.id);
  const snap = sealSnapshot(afterSubmit.candidate!, workspace.id, issueA.id, join(dir, 'snaps'), false);
  store.put('snapshot', snap, workspace.id);
  afterSubmit.candidate!.snapshotId = snap.id; afterSubmit.version++;
  store.put('issue', afterSubmit, workspace.id);
  run.state = 'SUCCEEDED'; store.put('run', run, workspace.id);

  // Swarm board for A now has DESIGN + DELIVERY; prompt context includes testPlan and delivery report
  const ctxA = handoffPromptContext(store, store.get<Issue>('issue', issueA.id))!;
  assert.match(ctxA, /\[DESIGN:SUBMITTED\]/);
  assert.match(ctxA, /Verify valid credentials pass/);
  assert.match(ctxA, /\[DELIVERY:SUBMITTED\]/);
  assert.match(ctxA, /已完成登录模块实现/);
  assert.doesNotMatch(ctxA, /Billing/);

  // Turn automation ON AFTER issueA is already in LEAD_REVIEW -> FlowDriver must seamlessly wake Lead without manual click, while untouched NOT_STARTED issueB stays idle!
  flow.execute(owner, 'automation_update', {
    workspaceId: workspace.id, expectedVersion: 0, enabled: true, idempotencyKey: 'auto-on',
    seats: {
      lead: { actorId: lead.id, harness: 'agy' },
      pm: { actorId: pm.id, harness: 'dsh' },
      worker: { actorId: worker.id, harness: 'codex' },
      qa: { actorId: qa.id, harness: 'dsh' },
    },
    limits: { reworkRounds: 2, dailyRuns: 30 },
  });
  const driver = new FlowDriver(store, flow, passingVerification(), Date.now);
  driver.tick();
  const leadRuns = store.list<Run>('run', workspace.id).filter(r => r.kind === 'lead');
  assert.equal(leadRuns.length, 1);
  assert.equal(leadRuns[0]?.issueId, issueA.id);
});
