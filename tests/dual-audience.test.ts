import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Actor, Design, Issue, Run, Workspace } from '../src/contracts.js';
import { audienceRule, playbook, runText } from '../src/guide.js';
import { sealSnapshot } from '../src/snapshots.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { translate } from '../web/locales.ts';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-dual-audience-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const owner = store.bootstrap().actor;
  const call = <T>(actor: Actor, op: string, input: object) =>
    flow.execute(actor, op, { idempotencyKey: randomUUID(), ...input }) as T;
  const workspace = call<{ workspace: Workspace }>(owner, 'workspace_register', {
    root,
    name: 'Dual Audience Fixture',
    prefix: 'DA'
  }).workspace;
  const lead = call<{ actor: Actor }>(owner, 'actor_enroll', {
    workspaceId: workspace.id,
    role: 'lead',
    name: 'Lead'
  }).actor;
  return { root, store, flow, owner, lead, workspace, call };
}

test('design_set separates humanSummary and agentSpec, binds both into design.hash, and preserves legacy content compatibility', () => {
  const { root, store, owner, lead, workspace, call } = setup();
  try {
    const issue = call<{ issue: Issue }>(owner, 'issue_create', {
      workspaceId: workspace.id,
      title: 'Dual audience design',
      description: 'Short owner description',
      agentSpec: 'Exact file boundaries for agents',
      criteria: ['AC70']
    }).issue;
    assert.equal(issue.agentSpec, 'Exact file boundaries for agents');

    assert.throws(
      () =>
        call(lead, 'design_set', {
          workspaceId: workspace.id,
          issueId: issue.id,
          expectedVersion: issue.version,
          criteria: ['AC70']
        }),
      (error: any) => error.code === 'INVALID_INPUT'
    );

    const v1 = call<{ issue: Issue }>(lead, 'design_set', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: issue.version,
      humanSummary: 'One-screen summary for owner approval.',
      agentSpec: 'Exact implementation spec v1.',
      criteria: ['AC70']
    }).issue;
    const d1 = store.get<Design>('design', v1.designId!);
    assert.equal(d1.humanSummary, 'One-screen summary for owner approval.');
    assert.equal(d1.agentSpec, 'Exact implementation spec v1.');
    assert.ok(d1.content.includes('One-screen summary for owner approval.'));
    assert.ok(d1.content.includes('Exact implementation spec v1.'));

    const v2 = call<{ issue: Issue }>(lead, 'design_set', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: v1.version,
      humanSummary: 'One-screen summary for owner approval.',
      agentSpec: 'Exact implementation spec v2.',
      criteria: ['AC70']
    }).issue;
    const d2 = store.get<Design>('design', v2.designId!);
    assert.notEqual(d2.hash, d1.hash, 'changing agentSpec must change design.hash');

    const v3 = call<{ issue: Issue }>(owner, 'issue_update', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: v2.version,
      agentSpec: 'Updated agent boundaries'
    }).issue;
    assert.equal(v3.scopeRevision, 2);
    assert.equal(v3.agentSpec, 'Updated agent boundaries');
    const d3 = store.get<Design>('design', v3.designId!);
    assert.equal(d3.humanSummary, 'One-screen summary for owner approval.');
    assert.equal(d3.agentSpec, 'Exact implementation spec v2.');

    const legacy = call<{ issue: Issue }>(lead, 'design_set', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: v3.version,
      content: 'Legacy single-field design content.',
      criteria: ['AC70']
    }).issue;
    const dLegacy = store.get<Design>('design', legacy.designId!);
    assert.equal(dLegacy.content, 'Legacy single-field design content.');
    assert.equal(dLegacy.humanSummary, undefined);
    assert.equal(dLegacy.agentSpec, undefined);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('work_submit and review_submit store optional humanSummary for owner acceptance', () => {
  const { root, store, flow, owner, lead, workspace, call } = setup();
  try {
    const worker = call<{ actor: Actor }>(owner, 'actor_enroll', {
      workspaceId: workspace.id,
      role: 'worker',
      name: 'Worker'
    }).actor;
    const issue = call<{ issue: Issue }>(owner, 'issue_create', {
      workspaceId: workspace.id,
      title: 'Dual audience delivery',
      description: 'Deliver feature',
      criteria: ['AC71']
    }).issue;
    const set = call<{ issue: Issue }>(lead, 'design_set', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: issue.version,
      humanSummary: 'Owner summary',
      agentSpec: 'Worker spec',
      criteria: ['AC71']
    }).issue;
    const sub = call<{ issue: Issue }>(lead, 'design_submit', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: set.version
    }).issue;
    const packet = flow.execute(owner, 'issue_get', { workspaceId: workspace.id, issueId: issue.id }) as any;
    const approved = call<{ issue: Issue }>(owner, 'design_decide', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: sub.version,
      designId: packet.design.id,
      designHash: packet.design.hash,
      riskHash: packet.designRisks.hash,
      decision: 'APPROVED'
    }).issue;
    const assigned = call<{ issue: Issue }>(owner, 'issue_assign', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: approved.version,
      actorId: worker.id,
      harness: 'dsh'
    }).issue;

    // Simulate a running managed worker execution outside the workspace root
    const runRoot = mkdtempSync(join(tmpdir(), 'agiledev-dual-run-'));
    writeFileSync(join(runRoot, 'out.txt'), 'ok\n');
    const runId = randomUUID();
    const execActor: Actor = {
      id: randomUUID(),
      role: 'worker',
      name: 'Run worker',
      workspaceIds: [workspace.id],
      sessionId: randomUUID(),
      principalId: worker.id,
      runId
    };
    const run: Run = {
      id: runId,
      workspaceId: workspace.id,
      issueId: issue.id,
      actorId: worker.id,
      executionActorId: execActor.id,
      coordinatorId: 'coord-fixture',
      harness: 'dsh',
      kind: 'implementation',
      state: 'RUNNING',
      version: 1,
      createdAt: new Date().toISOString(),
      designId: approved.designId!,
      scopeRevision: approved.scopeRevision,
      executionRoot: runRoot,
      providerSessionId: 'prov-1'
    };
    store.put('actor', execActor);
    store.put('run', run, workspace.id);
    const liveIssue = store.get<Issue>('issue', issue.id);
    liveIssue.state = 'IN_PROGRESS';
    liveIssue.fence = 1;
    liveIssue.lease = { actorId: execActor.id, expiresAt: Date.now() + 60000, fence: 1 };
    store.put('issue', liveIssue, workspace.id);

    const submitted = call<{ issue: Issue }>(execActor, 'work_submit', {
      workspaceId: workspace.id,
      issueId: issue.id,
      expectedVersion: assigned.version,
      fence: 1,
      summary: 'Technical diff: added out.txt and verified tests.',
      humanSummary: '已完成输出文件，可直接查看 out.txt 验证。',
      files: ['out.txt']
    }).issue;
    assert.equal(submitted.candidate?.humanSummary, '已完成输出文件，可直接查看 out.txt 验证。');
    assert.equal(submitted.candidate?.summary, 'Technical diff: added out.txt and verified tests.');

    // Seal snapshot with real sealSnapshot and finish run so lead can review
    const snapDir = mkdtempSync(join(tmpdir(), 'agiledev-dual-snaps-'));
    try {
      const snapshot = sealSnapshot(submitted.candidate!, workspace.id, issue.id, snapDir, false);
      store.put('snapshot', snapshot, workspace.id);
      const cur = store.get<Issue>('issue', issue.id);
      cur.candidate!.snapshotId = snapshot.id;
      store.put('issue', cur, workspace.id);
      run.state = 'SUCCEEDED';
      store.put('run', run, workspace.id);

      const reviewed = call<{ issue: Issue }>(lead, 'review_submit', {
        workspaceId: workspace.id,
        issueId: issue.id,
        expectedVersion: submitted.version,
        candidateId: submitted.candidate!.id,
        verdict: 'PASS',
        reason: 'Matches AC71 and design spec.',
        humanSummary: '初审通过，功能与设计一致。'
      }).issue;
      const rev = store.get<any>('review', reviewed.initialReview!);
      assert.equal(rev.humanSummary, '初审通过，功能与设计一致。');
    } finally {
      rmSync(snapDir, { recursive: true, force: true });
      rmSync(runRoot, { recursive: true, force: true });
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('guide, cards, and Chinese translations enforce the dual-audience contract', () => {
  assert.ok(playbook('lead').includes(audienceRule));
  assert.ok(playbook('pm').includes(audienceRule));
  assert.ok(playbook('worker-run').includes(audienceRule));
  assert.ok(runText.lead.design.includes('humanSummary'));
  assert.ok(runText.lead.design.includes('agentSpec'));
  assert.ok(runText.lead.final.includes('humanSummary'));
  assert.ok(runText.worker.submit.includes('humanSummary'));

  const designCard = readFileSync(new URL('../web/DesignCard.tsx', import.meta.url), 'utf8');
  assert.match(designCard, /design\.humanSummary \?\? design\.content/);
  assert.match(designCard, /Agent specification \(technical\)/);

  const deliveryCard = readFileSync(new URL('../web/DeliveryCard.tsx', import.meta.url), 'utf8');
  assert.match(deliveryCard, /card\.data!\.final\?\.humanSummary \?\? candidate\?\.humanSummary/);
  assert.match(deliveryCard, /Acceptance summary/);
  assert.match(deliveryCard, /Technical details \(for agents & audit\)/);

  assert.equal(translate('zh-CN', 'Agent specification (technical)'), 'Agent 详细规格（技术）');
  assert.equal(translate('zh-CN', 'Acceptance summary'), '验收摘要');
  assert.equal(translate('zh-CN', 'Technical details (for agents & audit)'), '技术与审计详情（供 Agent 与复核）');
});
