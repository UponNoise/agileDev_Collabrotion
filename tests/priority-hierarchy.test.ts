import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Actor, Issue, PairStatus, Run, Workspace } from '../src/contracts.js';
import { FlowDriver } from '../src/flow-driver.js';
import type { HarnessVerificationProvider } from '../src/harness-verification.js';
import { effectivePriority, issueDepth, rootIssue } from '../src/hierarchy.js';
import { acceptanceDigest } from '../src/qa-policy.js';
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
    matrix: () => [pass('codex', 'worker'), pass('codex', 'qa'), pass('agy', 'lead'), pass('agy', 'pm')],
  };
}

function setupWorkspace(dir: string) {
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const store = new Store(':memory:');
  const { actor: owner } = store.bootstrap();
  const flow = new Workflow(store, Date.now, undefined, undefined, passingVerification());
  const { workspace } = flow.execute(owner, 'workspace_register', {
    root: repoDir, name: 'Hierarchy WS', prefix: 'HIER', idempotencyKey: 'ws',
  }) as { workspace: Workspace };
  const enroll = (role: 'lead' | 'pm' | 'worker' | 'qa', name: string) =>
    (flow.execute(owner, 'actor_enroll', { workspaceId: workspace.id, role, name, idempotencyKey: `e-${name}` }) as { actor: Actor }).actor;
  return {
    store, owner, flow, workspace,
    lead: enroll('lead', 'Lead'),
    pm: enroll('pm', 'PM'),
    worker: enroll('worker', 'Worker'),
    qa: enroll('qa', 'QA'),
  };
}

function completeIssueViaEvidence(
  store: Store,
  flow: Workflow,
  owner: Actor,
  lead: Actor,
  qa: Actor,
  worker: Actor,
  workspace: Workspace,
  issueId: string,
  dir: string,
) {
  let issue = store.get<Issue>('issue', issueId);
  const design = flow.design(issue)!;
  if (!issue.assignee) {
    flow.execute(owner, 'issue_assign', {
      workspaceId: workspace.id, issueId, expectedVersion: issue.version, actorId: worker.id, harness: 'codex', idempotencyKey: `asg-${issueId}`,
    });
    issue = store.get<Issue>('issue', issueId);
  }
  flow.execute(owner, 'qa_configure', {
    workspaceId: workspace.id, issueId, expectedVersion: issue.version, actorId: qa.id, harness: 'codex', checkProfileIds: [], idempotencyKey: `qac-${issueId}`,
  });
  issue = store.get<Issue>('issue', issueId);

  const { run } = flow.execute(owner, 'work_dispatch', {
    workspaceId: workspace.id, issueId, expectedVersion: issue.version, designId: design.id, scopeRevision: issue.scopeRevision, start: 'workspace', idempotencyKey: `disp-${issueId}`,
  }) as { run: Run };
  const execDir = join(dir, `exec-${issueId}`);
  mkdirSync(execDir, { recursive: true });
  writeFileSync(join(execDir, 'impl.txt'), `done ${issueId}`);
  const execActor: Actor = { id: `exec-${issueId}`, role: 'worker', name: 'Exec', principalId: worker.id, runId: run.id, workspaceIds: [workspace.id], sessionId: `sess-w-${issueId}` };
  store.put('actor', execActor, workspace.id);
  run.state = 'STARTING'; run.coordinatorId = 'c-1'; run.executionActorId = execActor.id; run.executionRoot = execDir; run.providerSessionId = `prov-w-${issueId}`;
  store.put('run', run, workspace.id);

  flow.claimReservedWork(execActor, {
    workspaceId: workspace.id, issueId, expectedVersion: store.get<Issue>('issue', issueId).version, designId: design.id, scopeRevision: issue.scopeRevision, idempotencyKey: `clm-${issueId}`,
  });
  run.state = 'RUNNING'; store.put('run', run, workspace.id);
  issue = store.get<Issue>('issue', issueId);
  flow.execute(execActor, 'work_submit', {
    workspaceId: workspace.id, issueId, expectedVersion: issue.version, fence: issue.fence, summary: `Delivered ${issueId}`, files: ['impl.txt'], idempotencyKey: `sub-${issueId}`,
  });
  issue = store.get<Issue>('issue', issueId);
  const snap = sealSnapshot(issue.candidate!, workspace.id, issue.id, join(dir, 'snaps'), false);
  store.put('snapshot', snap, workspace.id);
  issue.candidate!.snapshotId = snap.id; issue.version++;
  store.put('issue', issue, workspace.id);
  run.state = 'SUCCEEDED'; store.put('run', run, workspace.id);

  // Initial lead review
  flow.execute(lead, 'review_submit', {
    workspaceId: workspace.id, issueId, expectedVersion: store.get<Issue>('issue', issueId).version, candidateId: issue.candidate!.id, verdict: 'PASS', reason: 'Looks good', idempotencyKey: `rev1-${issueId}`,
  });

  // Independent QA run
  const qaRun = store.list<Run>('run', workspace.id).find(r => r.issueId === issueId && r.kind === 'qa')!;
  const qaDir = join(dir, `qa-${issueId}`);
  mkdirSync(qaDir, { recursive: true });
  writeFileSync(join(qaDir, 'impl.txt'), `done ${issueId}`);
  const qaActor: Actor = { id: `qa-exec-${issueId}`, role: 'qa', name: 'QA Exec', principalId: qa.id, runId: qaRun.id, workspaceIds: [workspace.id], sessionId: `sess-q-${issueId}` };
  store.put('actor', qaActor, workspace.id);
  qaRun.state = 'RUNNING'; qaRun.executionActorId = qaActor.id; qaRun.executionRoot = qaDir; qaRun.providerSessionId = `prov-q-${issueId}`;
  store.put('run', qaRun, workspace.id);
  const check = {
    id: `chk-${issueId}`, workspaceId: workspace.id, issueId, runId: qaRun.id, actorId: qaActor.id, sessionId: qaActor.sessionId,
    candidateId: issue.candidate!.id, snapshotId: snap.id, profileId: qaRun.checkProfileIds![0]!, profileHash: 'h',
    state: 'PASSED', criteria: issue.criteria, testFiles: [], createdAt: new Date().toISOString(),
  };
  store.put('check', check, workspace.id);
  flow.execute(qaActor, 'qa_report_submit', {
    workspaceId: workspace.id, issueId, expectedVersion: store.get<Issue>('issue', issueId).version,
    candidateId: issue.candidate!.id, verdict: 'PASS', summary: 'QA passed',
    results: issue.criteria.map(criterionId => ({ criterionId, result: 'PASS', evidenceIds: [check.id], reason: 'Verified' })),
    findings: [], idempotencyKey: `qar-${issueId}`,
  });
  flow.completeQa(qaActor, qaRun.id);
  const latestQaRun = store.get<Run>('run', qaRun.id);
  latestQaRun.state = 'SUCCEEDED'; store.put('run', latestQaRun, workspace.id);

  // Final lead review
  flow.execute(lead, 'review_submit', {
    workspaceId: workspace.id, issueId, expectedVersion: store.get<Issue>('issue', issueId).version, candidateId: issue.candidate!.id, verdict: 'PASS', reason: 'Final pass', idempotencyKey: `rev2-${issueId}`,
  });

  // Owner acceptance
  issue = store.get<Issue>('issue', issueId);
  const digest = acceptanceDigest(store, issue);
  const packet = flow.execute(owner, 'issue_get', { workspaceId: workspace.id, issueId }) as { decisionRisks?: { hash: string } };
  flow.execute(owner, 'delivery_decide', {
    workspaceId: workspace.id, issueId, expectedVersion: issue.version, candidateId: issue.candidate!.id, digest, ...(packet.decisionRisks ? { riskHash: packet.decisionRisks.hash } : {}), decision: 'ACCEPT', idempotencyKey: `acc-${issueId}`,
  });
}

test('FlowDriver schedules higher-priority requirements first and inherits parent priority', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agiledev-prio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, owner, flow, workspace, lead, pm, worker, qa } = setupWorkspace(dir);
  t.after(() => store.close());

  flow.execute(owner, 'automation_update', {
    workspaceId: workspace.id, expectedVersion: 0, enabled: true, idempotencyKey: 'auto-on',
    seats: {
      lead: { actorId: lead.id, harness: 'agy' },
      pm: { actorId: pm.id, harness: 'agy' },
      worker: { actorId: worker.id, harness: 'codex' },
      qa: { actorId: qa.id, harness: 'codex' },
    },
    limits: { reworkRounds: 2, dailyRuns: 1 },
  });

  // Create low priority first, high priority second
  const low = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, title: 'Low priority item', description: 'Low', priority: 4, idempotencyKey: 'i-low',
  }) as { issue: Issue }).issue;
  const high = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, title: 'Critical item', description: 'High', priority: 0, idempotencyKey: 'i-high',
  }) as { issue: Issue }).issue;

  assert.equal(effectivePriority(store, store.get<Issue>('issue', high.id)), 0);
  assert.equal(effectivePriority(store, store.get<Issue>('issue', low.id)), 4);

  // With dailyRuns = 1, only the highest priority issue should be started first
  const driver = new FlowDriver(store, flow, passingVerification(), Date.now);
  driver.tick();
  const runs = store.list<Run>('run', workspace.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.issueId, high.id);
});

test('multi-level hierarchy supports up to 4 levels, rejects 5th, and auto-rolls up intermediate and root requirements', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agiledev-hier-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { store, owner, flow, workspace, lead, qa, worker } = setupWorkspace(dir);
  t.after(() => store.close());

  // Level 0: Root with autoRollup = true
  const root = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, title: 'Navigation System', description: 'Build 3-tab nav', priority: 1, autoRollup: true, idempotencyKey: 'root',
  }) as { issue: Issue }).issue;
  flow.execute(lead, 'design_set', {
    workspaceId: workspace.id, issueId: root.id, expectedVersion: root.version,
    humanSummary: 'Three menu entries', criteria: ['AC1', 'AC2'], idempotencyKey: 'des',
  });
  const design = flow.design(store.get<Issue>('issue', root.id))!;
  flow.execute(lead, 'design_submit', { workspaceId: workspace.id, issueId: root.id, expectedVersion: store.get<Issue>('issue', root.id).version, idempotencyKey: 'dsub' });
  const rootPacket = flow.execute(owner, 'issue_get', { workspaceId: workspace.id, issueId: root.id }) as { designRisks?: { hash: string } };
  flow.execute(owner, 'design_decide', {
    workspaceId: workspace.id, issueId: root.id, expectedVersion: store.get<Issue>('issue', root.id).version,
    designId: design.id, designHash: design.hash, ...(rootPacket.designRisks ? { riskHash: rootPacket.designRisks.hash } : {}), decision: 'APPROVED', idempotencyKey: 'dapp',
  });

  // Level 1: Module M1 (inherits priority 1)
  const mod1 = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, parentId: root.id, expectedParentVersion: store.get<Issue>('issue', root.id).version,
    title: 'Tab 1 Module', description: 'Tab 1 entry', criteria: ['AC1'], idempotencyKey: 'm1',
  }) as { issue: Issue }).issue;
  assert.equal(mod1.priority, 1);
  assert.equal(issueDepth(store, store.get<Issue>('issue', mod1.id)), 1);

  // Level 2: Feature F1 under M1
  const feat1 = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, parentId: mod1.id, expectedParentVersion: store.get<Issue>('issue', mod1.id).version,
    title: 'Sub-feature A', description: 'Sub-feature A detail', criteria: ['AC1'], idempotencyKey: 'f1',
  }) as { issue: Issue }).issue;
  assert.equal(issueDepth(store, store.get<Issue>('issue', feat1.id)), 2);
  assert.equal(rootIssue(store, store.get<Issue>('issue', feat1.id)).id, root.id);
  assert.equal(flow.design(store.get<Issue>('issue', feat1.id))?.id, design.id);

  // Level 3: Leaf L1 under F1
  const leaf1 = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, parentId: feat1.id, expectedParentVersion: store.get<Issue>('issue', feat1.id).version,
    title: 'Leaf Task', description: 'Implement leaf', criteria: ['AC1'], idempotencyKey: 'l1',
  }) as { issue: Issue }).issue;
  assert.equal(issueDepth(store, store.get<Issue>('issue', leaf1.id)), 3);

  // Level 4 (5th level) must throw HIERARCHY_LIMIT
  assert.throws(() => flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, parentId: leaf1.id, expectedParentVersion: store.get<Issue>('issue', leaf1.id).version,
    title: 'Too deep', description: 'Nope', criteria: ['AC1'], idempotencyKey: 'l2',
  }), { code: 'HIERARCHY_LIMIT' });

  // Also add Module M2 with sub-feature F2, and test module-level dispatch on M2!
  const mod2 = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, parentId: root.id, expectedParentVersion: store.get<Issue>('issue', root.id).version,
    title: 'Tab 2 Module', description: 'Own whole tab 2', criteria: ['AC2'], idempotencyKey: 'm2',
  }) as { issue: Issue }).issue;
  const feat2 = (flow.execute(owner, 'issue_create', {
    workspaceId: workspace.id, parentId: mod2.id, expectedParentVersion: store.get<Issue>('issue', mod2.id).version,
    title: 'Tab 2 Sub-feature', description: 'Covered by M2 agent', criteria: ['AC2'], idempotencyKey: 'f2',
  }) as { issue: Issue }).issue;

  // Apply READY plan covering AC1 (mod1) and AC2 (mod2)
  flow.execute(owner, 'plan_apply', {
    workspaceId: workspace.id, issueId: root.id, expectedVersion: store.get<Issue>('issue', root.id).version,
    expectedPlanId: null, designId: design.id, mode: 'READY', reason: 'Plan modules',
    tasks: [
      { ref: 'm1', issueId: mod1.id, expectedVersion: store.get<Issue>('issue', mod1.id).version, title: 'Tab 1 Module', description: mod1.description, criteria: ['AC1'], dependencies: [] },
      { ref: 'm2', issueId: mod2.id, expectedVersion: store.get<Issue>('issue', mod2.id).version, title: 'Tab 2 Module', description: mod2.description, criteria: ['AC2'], dependencies: [] },
    ],
    idempotencyKey: 'plan-1',
  });

  // 1) Complete leaf1 -> should automatically bubble DONE to feat1 AND mod1!
  completeIssueViaEvidence(store, flow, owner, lead, qa, worker, workspace, leaf1.id, dir);
  assert.equal(store.get<Issue>('issue', leaf1.id).state, 'DONE');
  assert.equal(store.get<Issue>('issue', feat1.id).state, 'DONE');
  assert.equal(store.get<Issue>('issue', mod1.id).state, 'DONE');
  assert.notEqual(store.get<Issue>('issue', root.id).state, 'DONE'); // mod2 not done yet

  // 2) Assign mod2 directly (module-level dispatch): readiness must NOT be blocked by CHILDREN_INCOMPLETE
  flow.execute(owner, 'issue_assign', {
    workspaceId: workspace.id, issueId: mod2.id, expectedVersion: store.get<Issue>('issue', mod2.id).version,
    actorId: worker.id, harness: 'codex', idempotencyKey: 'asg-m2',
  });
  const mod2Ready = flow.readiness(store.get<Issue>('issue', mod2.id));
  assert.equal(mod2Ready.ready, true, `Expected module M2 ready, got blockers: ${mod2Ready.blocking.join(',')}`);

  // Complete mod2 -> should auto-complete its covered child feat2 AND auto-complete root (autoRollup=true)!
  completeIssueViaEvidence(store, flow, owner, lead, qa, worker, workspace, mod2.id, dir);
  assert.equal(store.get<Issue>('issue', mod2.id).state, 'DONE');
  assert.equal(store.get<Issue>('issue', feat2.id).state, 'DONE');
  assert.equal(store.get<Issue>('issue', root.id).state, 'DONE');
});
