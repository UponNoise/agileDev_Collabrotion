import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Actor, DomainError, Issue, Run, agentOperations } from '../src/contracts.js';
import { Store, canonical, hash } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { sealSnapshot } from '../src/snapshots.js';
import { applyFixturePlan, bindFixtureImplementation, executeFixture } from './fixtures.js';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-test-'));
  const store = new Store(join(root, 'data.sqlite'));
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const human = store.bootstrap();
  let clock = Date.now();
  const workflow = new Workflow(store, () => clock);
  const call = (actor: Actor, op: string, input: object = {}) => (op === 'work_claim' ? workflow.claimReservedWork.bind(workflow,actor) : executeFixture.bind(null,workflow,actor,op))( { ...(['workspace_list', 'issue_get', 'issue_list', 'run_get', 'run_list', 'gap_list', 'event_list', 'grant_list', 'grant_request_list', 'inbox_list'].includes(op) ? {} : { idempotencyKey: randomUUID() }), ...input }) as any;
  const workspace = call(human.actor, 'workspace_register', { root, name: 'Test workspace', prefix: 'TEST' }).workspace;
  const enroll = (role: string) => call(human.actor, 'actor_enroll', { workspaceId: workspace.id, role, name: `${role} test` });
  const lead = enroll('lead'); const pm = enroll('pm'); const worker = enroll('worker'); const qa = enroll('qa');
  const run = (actor: Actor, op: string, input: object = {}) => call(actor, op, { workspaceId: workspace.id, ...input });
  const parent = run(lead.actor, 'issue_create', { title: 'Deliver workspace binding', description: 'Preserve the active workspace across harnesses', criteria: ['AC-1'] }).issue as Issue;
  const current = (id: string) => store.get<Issue>('issue', id);
  const change = (actor: Actor, op: string, issueId: string, input: object = {}) => run(actor, op, { issueId, expectedVersion: current(issueId).version, ...(op === 'grant_create' ? { scopeHash: run(human.actor,'issue_get',{ issueId }).authorizationScopeHash } : {}), ...input });
  const approve = () => {
    change(lead.actor, 'design_set', parent.id, { content: 'Explicit active workspace binding and cross-harness state', criteria: ['AC-1'] });
    change(lead.actor, 'design_submit', parent.id);
    change(human.actor, 'design_decide', parent.id, { designId: current(parent.id).designId, decision: 'APPROVED', reason: 'Approve this exact test design' });
    if (store.list<Issue>('issue',workspace.id).some(i => i.parentId === parent.id)) applyFixturePlan(workflow,pm.actor,parent.id);
  };
  const task = () => { const issue = run(pm.actor, 'issue_create', { parentId: parent.id, expectedParentVersion: current(parent.id).version, title: '[Feature] Binding: select active root -> scoped commands', description: 'Implement explicit root binding', criteria: ['AC-1'] }).issue as Issue; applyFixturePlan(workflow,pm.actor,parent.id); return issue; };
  const assign = (i: Issue) => change(pm.actor, 'issue_assign', i.id, { actorId: worker.actor.id, harness: 'codex' });
  const executions = new Map<string,ReturnType<typeof bindFixtureImplementation>>();
  const claim = (i: Issue) => {
    if (!workflow.readiness(current(i.id)).ready) return change(worker.actor,'work_claim',i.id,{ designId: current(parent.id).designId ?? 'unapproved',scopeRevision: current(i.id).scopeRevision });
    const binding = bindFixtureImplementation(workflow,pm.actor,worker.actor,i.id); cleanup.push(binding.dispose); executions.set(i.id,binding);
    const result = change(binding.actor,'work_claim',i.id,{ designId: current(parent.id).designId,scopeRevision: current(i.id).scopeRevision }); binding.activate(); return result;
  };
  const execution = (id: string) => executions.get(id)!;
  return { root, store, human, lead, pm, worker, qa, run, call, parent, current, change, approve, task, assign, claim,execution,advance: () => { clock += 300001; },advanceBy: (ms: number) => { clock += ms; } };
}
function rejects(code: string) { return (error: unknown) => error instanceof DomainError && error.code === code; }

test('human grants constrain actor, issue, action and use count with exactly-once retries', () => {
  const f = setup(); const task = f.task();
  const request = { granteeId: f.pm.actor.id,action: 'hold',expiresAt: new Date(Date.now()+3600000).toISOString(),maxUses: 1,reason: 'Automated fixture authorization for this task only' };
  assert.throws(() => f.change(f.lead.actor,'grant_create',task.id,request),rejects('ROLE_DENIED'));
  assert.throws(() => f.change(f.human.actor,'grant_create',task.id,{ ...request,granteeId: f.worker.actor.id }),rejects('GRANTEE_INVALID'));
  const grant = f.change(f.human.actor,'grant_create',task.id,request).grant;
  assert.equal(f.run(f.pm.actor,'grant_list',{ issueId: task.id }).grants[0].status,'AVAILABLE');
  assert.equal(f.run(f.lead.actor,'grant_list',{ issueId: task.id }).total,0);
  f.change(f.human.actor,'grant_create',task.id,{ ...request,granteeId: f.lead.actor.id });
  const firstPage = f.run(f.human.actor,'grant_list',{ issueId: task.id,limit: 1 });
  assert.equal(firstPage.total,2); assert.equal(firstPage.grants.length,1); assert.equal(firstPage.nextOffset,1);
  assert.notEqual(f.run(f.human.actor,'grant_list',{ issueId: task.id,limit: 1,offset: 1 }).grants[0].id,firstPage.grants[0].id);
  assert.equal(f.run(f.pm.actor,'grant_list',{ issueId: task.id }).total,1);
  assert.throws(() => f.run(f.worker.actor,'grant_list',{ issueId: task.id }),rejects('ROLE_DENIED'));
  assert.throws(() => f.change(f.lead.actor,'issue_transition',task.id,{ action: 'hold',grantId: grant.id,reason: 'Wrong agent' }),rejects('GRANT_DENIED'));
  assert.throws(() => f.change(f.pm.actor,'issue_transition',f.parent.id,{ action: 'hold',grantId: grant.id,reason: 'Wrong issue' }),rejects('GRANT_DENIED'));
  assert.throws(() => f.change(f.pm.actor,'issue_transition',task.id,{ action: 'abandon',grantId: grant.id,reason: 'Wrong action' }),rejects('GRANT_DENIED'));
  const input = { workspaceId: task.workspaceId,issueId: task.id,expectedVersion: f.current(task.id).version,action: 'hold',grantId: grant.id,reason: 'Apply the exact fixture grant',idempotencyKey: randomUUID() };
  assert.equal(f.call(f.pm.actor,'issue_transition',input).issue.state,'ON_HOLD');
  assert.equal(f.call(f.pm.actor,'issue_transition',input).replayed,true);
  assert.equal(f.store.get<any>('grant',grant.id).uses,1);
  f.change(f.human.actor,'issue_transition',task.id,{ action: 'resume',reason: 'Resume fixture without delegating another action' });
  assert.throws(() => f.change(f.pm.actor,'issue_transition',task.id,{ action: 'hold',grantId: grant.id,reason: 'Exhausted authorization' }),rejects('GRANT_EXHAUSTED'));
  const used = f.run(f.human.actor,'event_list').events.filter((event: any) => event.operation === 'grant_used');
  assert.equal(used.length,1); assert.equal(used[0].actorId,f.pm.actor.id);
});

const abandonRequest = { action: 'abandon', reason: 'This task duplicates work covered elsewhere' };

test('a PM can request and use the owner’s single-use abandon authorization', () => {
  const f = setup(); const task = f.task();
  const owner = f.human.actor; const pm = f.pm.actor;
  const before = f.current(task.id);
  const scopeHash = f.run(owner,'issue_get',{ issueId: task.id }).authorizationScopeHash;
  const { issue, request } = f.change(pm,'grant_request',task.id,abandonRequest);
  assert.equal(issue.version,before.version);
  assert.deepEqual(f.current(task.id),before);
  assert.equal(request.status,'PENDING');
  assert.equal(request.scopeHash,scopeHash);
  assert.equal(Date.parse(request.expiresAt) - Date.parse(request.createdAt),7 * 24 * 3600_000);
  const inbox = () => f.run(owner,'inbox_list',{ kind: 'GRANT_REQUEST' });
  const pending = inbox();
  assert.equal(pending.total,1);
  assert.equal(pending.summary.attention,1);
  assert.equal(pending.summary.byKind.GRANT_REQUEST,1);
  const [entry] = pending.entries;
  assert.equal(entry.kind,'GRANT_REQUEST');
  assert.equal(entry.issueId,task.id);
  assert.equal(entry.blocking,false);
  assert.equal(entry.nextAction,'grant_request_decide');
  assert.equal(entry.ageProvenance,'AUDIT_EVENT');
  assert.deepEqual(entry.target,{ issueVersion: before.version,revisionHash: scopeHash,requestId: request.id,requestVersion: 1 });
  assert.deepEqual(entry.grantRequest,{
    requestId: request.id,action: 'abandon',requesterId: pm.id,requesterName: pm.name,requesterRole: 'pm',
    reason: abandonRequest.reason,requestedAt: request.createdAt,expiresAt: request.expiresAt
  });

  f.advanceBy(3600_000);
  const { request: approved, grant } = f.change(owner,'grant_request_decide',task.id,{
    requestId: request.id,expectedRequestVersion: request.version,decision: 'APPROVE'
  });
  assert.deepEqual(f.current(task.id),before);
  assert.equal(grant.granteeId,pm.id);
  assert.equal(grant.grantorId,owner.id);
  assert.equal(grant.action,'abandon');
  assert.equal(grant.reason,abandonRequest.reason);
  assert.equal(grant.maxUses,1);
  assert.equal(grant.scopeHash,scopeHash);
  assert.equal(Date.parse(grant.expiresAt) - Date.parse(approved.decidedAt),24 * 3600_000);
  assert.equal(f.run(pm,'grant_list',{ issueId: task.id }).grants[0].status,'AVAILABLE');
  assert.equal(inbox().total,0);
  const brief = f.run(pm,'issue_get',{ issueId: task.id });
  const offer = brief.nextActions.find((item: any) => item.operation === 'issue_transition' && item.args.action === 'abandon');
  assert.equal(offer.args.grantId,grant.id);
  assert.equal(f.run(pm,offer.operation,{ ...offer.args,reason: abandonRequest.reason }).issue.state,'ABANDONED');
  const events = f.run(owner,'event_list').events;
  const abandoned = events.find((event: any) => event.operation === 'issue_transition' && event.targetId === task.id);
  assert.equal(abandoned.data.grantId,grant.id);
  assert.equal(abandoned.data.grantorId,owner.id);
  const created = events.find((event: any) => event.operation === 'grant_create' && event.targetId === task.id);
  assert.equal(created.data.requestId,request.id);
  const [listed] = f.run(pm,'grant_request_list',{ issueId: task.id }).requests;
  assert.equal(listed.status,'APPROVED');
  assert.equal(listed.grantId,grant.id);
});

test('refusing a lead’s abandon request records the decision without creating a grant', () => {
  const f = setup(); const task = f.task();
  const lead = f.lead.actor;
  const { request } = f.change(lead,'grant_request',task.id,abandonRequest);
  const refused = f.change(f.human.actor,'grant_request_decide',task.id,{
    requestId: request.id,expectedRequestVersion: request.version,decision: 'REFUSE',note: 'Keep this task for review'
  });
  assert.equal(refused.request.status,'REFUSED');
  assert.equal(refused.request.note,'Keep this task for review');
  assert.equal(f.run(lead,'grant_request_list',{ issueId: task.id }).requests[0].status,'REFUSED');
  assert.equal(f.run(lead,'grant_list',{ issueId: task.id }).total,0);
  assert.equal(f.run(f.human.actor,'inbox_list',{ kind: 'GRANT_REQUEST' }).total,0);
  assert.ok(!f.run(lead,'issue_get',{ issueId: task.id }).nextActions.some((item: any) => item.operation === 'issue_transition' && item.args.action === 'abandon'));
});

test('abandon requests enforce actor, child, lifecycle and existing authorization guards', () => {
  const f = setup(); const task = f.task();
  const pm = f.pm.actor;
  const ask = (actor: Actor, issueId = task.id) => f.change(actor,'grant_request',issueId,abandonRequest);
  const { request } = ask(pm);
  assert.throws(() => ask(pm),rejects('GRANT_REQUEST_PENDING'));
  f.change(f.human.actor,'grant_request_decide',task.id,{
    requestId: request.id,expectedRequestVersion: request.version,decision: 'APPROVE'
  });
  assert.throws(() => ask(pm),rejects('GRANT_AVAILABLE'));
  assert.throws(() => ask(pm,f.parent.id),rejects('CHILD_DISPOSITION_REQUIRED'));
  for (const { actor } of [f.worker, f.qa, f.human]) assert.throws(() => ask(actor),rejects('ROLE_DENIED'));

  const managedTask = f.task();
  f.approve();
  f.assign(managedTask);
  f.claim(managedTask);
  assert.throws(() => ask(f.execution(managedTask.id).actor,managedTask.id),rejects('ROLE_DENIED'));
  f.change(f.human.actor,'issue_transition',task.id,{ action: 'abandon',reason: 'Owner abandons this fixture task' });
  assert.throws(() => ask(pm),rejects('INVALID_TRANSITION'));
});

test('scope changes, expiration and disabled requesters remove pending abandon cards', () => {
  const f = setup(); const task = f.task();
  const owner = f.human.actor; const pm = f.pm.actor;
  const ask = () => f.change(pm,'grant_request',task.id,abandonRequest).request;
  const decide = (request: { id: string; version: number }) => f.change(owner,'grant_request_decide',task.id,{
    requestId: request.id,expectedRequestVersion: request.version,decision: 'APPROVE'
  });
  const status = () => f.run(owner,'grant_request_list',{ issueId: task.id }).requests[0].status;
  const pending = () => f.run(owner,'inbox_list',{ kind: 'GRANT_REQUEST' }).total;

  const stale = ask();
  f.change(pm,'issue_update',task.id,{ description: 'Update the exact scope after the request' });
  assert.equal(status(),'STALE');
  assert.equal(pending(),0);
  assert.throws(() => decide(stale),rejects('GRANT_REQUEST_STALE'));

  const expired = ask();
  f.advanceBy(7 * 24 * 3600_000);
  assert.equal(status(),'EXPIRED');
  assert.equal(pending(),0);
  assert.throws(() => decide(expired),rejects('GRANT_REQUEST_EXPIRED'));

  const disabled = ask();
  f.run(owner,'agent_disable',{ actorId: pm.id });
  assert.equal(status(),'STALE');
  assert.equal(pending(),0);
  assert.throws(() => decide(disabled),rejects('GRANT_REQUEST_STALE'));
});

test('abandon request decisions require the owner and exact request version and replay once', () => {
  const f = setup(); const task = f.task();
  const owner = f.human.actor; const pm = f.pm.actor;
  const { request } = f.change(pm,'grant_request',task.id,abandonRequest);
  const input = { requestId: request.id,expectedRequestVersion: request.version,decision: 'APPROVE',idempotencyKey: randomUUID() };
  assert.throws(() => f.change(f.lead.actor,'grant_request_decide',task.id,input),rejects('ROLE_DENIED'));
  assert.throws(() => f.change(owner,'grant_request_decide',task.id,{ ...input,expectedRequestVersion: 2 }),
    (error: unknown) => error instanceof DomainError && error.code === 'VERSION_CONFLICT' && (error.details as any).currentVersion === 1);
  const approved = f.change(owner,'grant_request_decide',task.id,input);
  assert.deepEqual(f.change(owner,'grant_request_decide',task.id,input),{ ...JSON.parse(JSON.stringify(approved)),replayed: true });
  assert.equal(f.run(pm,'grant_list',{ issueId: task.id }).total,1);
  assert.throws(() => f.change(owner,'grant_request_decide',task.id,{
    ...input,expectedRequestVersion: approved.request.version,idempotencyKey: randomUUID()
  }),rejects('INVALID_TRANSITION'));
});

test('abandon request lists are issue-scoped and visible to the owner and each requester', () => {
  const f = setup(); const task = f.task();
  const pm = f.change(f.pm.actor,'grant_request',task.id,abandonRequest).request;
  const lead = f.change(f.lead.actor,'grant_request',task.id,abandonRequest).request;
  const list = (actor: Actor, page: object = {}) => f.run(actor,'grant_request_list',{ issueId: task.id,...page });
  const owner = list(f.human.actor,{ limit: 1 });
  assert.equal(owner.total,2);
  assert.equal(owner.nextOffset,1);
  assert.deepEqual(owner.requests.map((request: any) => request.id),[lead.id]);
  assert.deepEqual(list(f.human.actor,{ limit: 1,offset: 1 }).requests.map((request: any) => request.id),[pm.id]);
  assert.deepEqual(list(f.pm.actor).requests.map((request: any) => request.id),[pm.id]);
  assert.deepEqual(list(f.lead.actor).requests.map((request: any) => request.id),[lead.id]);
  assert.throws(() => list(f.worker.actor),rejects('ROLE_DENIED'));
});

test('failed delegated actions roll back grant use and revocation persists across service access', () => {
  const f = setup(); f.task();
  const grant = f.change(f.human.actor,'grant_create',f.parent.id,{ granteeId: f.lead.actor.id,action: 'abandon',expiresAt: new Date(Date.now()+3600000).toISOString(),reason: 'Fixture delegation cannot hide unresolved children' }).grant;
  assert.throws(() => f.change(f.lead.actor,'issue_transition',f.parent.id,{ action: 'abandon',grantId: grant.id,reason: 'Attempt unresolved parent cancellation' }),rejects('CHILD_DISPOSITION_REQUIRED'));
  assert.equal(f.store.get<any>('grant',grant.id).uses,0);
  assert.ok(!f.run(f.human.actor,'event_list').events.some((event: any) => event.operation === 'grant_used'));
  const revoked = f.change(f.human.actor,'grant_revoke',f.parent.id,{ grantId: grant.id,expectedGrantVersion: 1,reason: 'Human fixture revokes unused authority' }).grant;
  assert.equal(revoked.revokedBy,f.human.actor.id);
  const secondStore = new Store(join(f.root,'data.sqlite'));
  try {
    const reconnected = new Workflow(secondStore);
    assert.equal((reconnected.execute(f.lead.actor,'grant_list',{ workspaceId: f.parent.workspaceId,issueId: f.parent.id }) as any).grants[0].status,'REVOKED');
    assert.throws(() => f.change(f.lead.actor,'issue_transition',f.parent.id,{ action: 'abandon',grantId: grant.id,reason: 'Revoked authority' }),rejects('GRANT_REVOKED'));
  } finally { secondStore.close(); }
});

test('grant expiry, stale scope and metadata are evaluated independently', () => {
  const f = setup(); const task = f.task(); f.approve();
  const grant = (issueId: string,expiresAt = new Date(Date.now()+3600000).toISOString()) => f.change(f.human.actor,'grant_create',issueId,{ granteeId: f.pm.actor.id,action: 'hold',expiresAt,maxUses: 2,reason: 'Exact-scope fixture grant' }).grant;
  assert.throws(() => grant(task.id,new Date(Date.now()-1000).toISOString()),rejects('GRANT_EXPIRY_INVALID'));
  assert.throws(() => grant(task.id,new Date(Date.now()+8*86400000).toISOString()),rejects('GRANT_EXPIRY_INVALID'));
  const valid = grant(task.id);
  f.change(f.pm.actor,'issue_update',task.id,{ dueDate: '2026-12-01',priority: 1 });
  f.change(f.pm.actor,'issue_transition',task.id,{ action: 'hold',grantId: valid.id,reason: 'Metadata retained scoped authority' });
  assert.throws(() => f.change(f.human.actor,'grant_revoke',task.id,{ grantId: valid.id,expectedGrantVersion: 1,reason: 'Stale revocation must reload' }),rejects('VERSION_CONFLICT'));
  f.change(f.human.actor,'issue_transition',task.id,{ action: 'resume',reason: 'Resume fixture' });
  f.change(f.lead.actor,'design_set',f.parent.id,{ content: 'Materially revised fixture design',criteria: ['AC-1'] });
  assert.throws(() => f.change(f.pm.actor,'issue_transition',task.id,{ action: 'hold',grantId: valid.id,reason: 'Old design authority' }),rejects('GRANT_STALE'));
  const parentGrant = grant(f.parent.id); f.task();
  assert.throws(() => f.change(f.pm.actor,'issue_transition',f.parent.id,{ action: 'hold',grantId: parentGrant.id,reason: 'New child changed authorized scope' }),rejects('GRANT_STALE'));
  const capturedHash = f.run(f.human.actor,'issue_get',{ issueId: f.parent.id }).authorizationScopeHash;
  f.change(f.pm.actor,'issue_update',task.id,{ description: 'Changed child scope without a parent metadata edit' });
  assert.throws(() => f.change(f.human.actor,'grant_create',f.parent.id,{ granteeId: f.pm.actor.id,action: 'hold',scopeHash: capturedHash,expiresAt: new Date(Date.now()+3600000).toISOString(),reason: 'An unseen child change cannot inherit authorization' }),rejects('GRANT_SCOPE_STALE'));
  const expiring = grant(task.id,new Date(Date.now()+60000).toISOString()); f.advance();
  assert.throws(() => f.change(f.pm.actor,'issue_transition',task.id,{ action: 'hold',grantId: expiring.id,reason: 'Expired authority' }),rejects('GRANT_EXPIRED'));
});

test('draft creation, immutable IDs and rendered parent-title lineage', () => {
  const f = setup(); const task = f.task();
  assert.equal(task.state, 'NOT_STARTED'); assert.equal(task.assignee, null);
  assert.equal(task.title, 'Deliver workspace binding——[Feature] Binding: select active root -> scoped commands');
  f.change(f.lead.actor, 'issue_update', f.parent.id, { title: 'Reliable workspace binding' });
  const read = f.store.get<Issue>('issue', task.id);
  assert.equal(read.key, task.key);
  const brief = f.run(f.lead.actor, 'issue_get', { issueId: task.id });
  assert.match(brief.issue.title, /^Reliable workspace binding——/);
});

test('issue brief reports the responsible party and binds a dispatchable action to the approved scope', () => {
  const f = setup();
  const task = f.task();
  f.assign(task);
  const blocked = f.run(f.worker.actor, 'issue_get', { issueId: task.id });
  const approval = blocked.blockers.find((item: any) => item.code === 'DESIGN_APPROVAL_REQUIRED');
  assert.equal(approval.remedy.role, 'lead');
  assert.equal(approval.remedy.operation, 'design_set');
  assert.deepEqual(approval.subjects, [f.parent.id]);
  assert.equal(blocked.waitingOn.role, 'lead');
  assert.equal(blocked.nextActions.some((item: any) => item.operation === 'work_claim'), false);
  const expandedBlockers = f.run(f.worker.actor, 'issue_get', { issueId: task.id, view: 'full' }).blockers;
  const planBlocker = expandedBlockers.find((item: any) => item.remedy.operation === 'plan_apply');
  assert.deepEqual(planBlocker.subjects, [f.parent.id]);

  f.approve();
  const planned = f.run(f.pm.actor, 'issue_get', { issueId: task.id });
  const dispatch = planned.nextActions.find((item: any) => item.operation === 'work_dispatch');
  assert.equal(dispatch.args.designId, planned.design.id);
  assert.equal(dispatch.args.scopeRevision, planned.issue.scopeRevision);
  assert.equal(dispatch.args.expectedVersion, planned.issue.version);
  assert.equal(planned.design.decision.reason, 'Approve this exact test design');
  assert.equal(planned.waitingOn, null);
  const result = f.run(f.pm.actor, dispatch.operation, dispatch.args);
  assert.equal(result.run.state, 'QUEUED');
  assert.equal(result.run.issueId, task.id);
});

test('agent issue and list defaults omit unbounded content and allow scoped expansion', () => {
  const f = setup();
  const task = f.task();
  f.assign(task);
  const description = 'Long acceptance requirement 窗口自适应🚀\r\n'.repeat(800);
  f.change(f.lead.actor, 'issue_update', task.id, { description });
  const brief = f.run(f.worker.actor, 'issue_get', { issueId: task.id });
  const expanded = f.run(f.worker.actor, 'issue_get', { issueId: task.id, view: 'full' });
  const page = f.run(f.worker.actor, 'issue_list');
  assert.equal(brief.view, 'summary');
  assert.ok(Buffer.byteLength(JSON.stringify(brief)) <= 2000);
  assert.equal(Object.hasOwn(brief.issue, 'description'), false);
  assert.equal(page.issues[0].id, task.id);
  assert.equal(Object.hasOwn(page.issues[0], 'description'), false);
  assert.equal(expanded.issue.description, description);
  assert.equal(f.run(f.human.actor, 'issue_get', { issueId: task.id }).issue.description, description);
});

test('schema and role boundaries prevent injected state, human decisions and enrollment', () => {
  const f = setup();
  assert.throws(() => f.run(f.lead.actor, 'issue_create', { title: 'Injected', state: 'DONE' }), rejects('INVALID_INPUT'));
  assert.throws(() => f.change(f.lead.actor, 'design_decide', f.parent.id, { designId: 'fake', decision: 'APPROVED', reason: 'claim' }), rejects('ROLE_DENIED'));
  assert.throws(() => f.run(f.pm.actor, 'actor_enroll', { role: 'qa', name: 'fake qa' }), rejects('ROLE_DENIED'));
});

test('design approval and explicit scope acknowledgment gate implementation', () => {
  const f = setup(); const task = f.task(); f.assign(task);
  assert.throws(() => f.claim(task), rejects('NOT_READY'));
  f.approve();
  assert.throws(() => f.change(f.worker.actor, 'work_claim', task.id, { designId: 'stale', scopeRevision: 1 }), rejects('APPROVAL_STALE'));
  const claim = f.claim(task).issue;
  assert.equal(claim.state, 'IN_PROGRESS'); assert.equal(claim.lease.actorId, f.execution(task.id).actor.id);
  assert.equal(f.current(f.parent.id).state, 'IN_PROGRESS');
  f.advance();
  assert.throws(() => f.change(f.execution(task.id).actor, 'work_heartbeat', task.id, { fence: claim.fence }), rejects('LEASE_EXPIRED'));
});

test('replayed mutations return the original result; changed payload and stale version fail', () => {
  const f = setup(); const task = f.task();
  const input = { workspaceId: task.workspaceId, issueId: task.id, expectedVersion: task.version, priority: 1, idempotencyKey: 'stable-command' };
  const one = f.call(f.pm.actor, 'issue_update', input);
  const two = f.call(f.pm.actor, 'issue_update', input);
  assert.equal(one.issue.version, two.issue.version); assert.equal(two.replayed, true);
  assert.throws(() => f.call(f.pm.actor, 'issue_update', { ...input, priority: 2 }), rejects('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => f.call(f.pm.actor, 'issue_update', { ...input, idempotencyKey: 'new-key' }), rejects('VERSION_CONFLICT'));
});

test('dependency cycles and cross-workspace references are rejected atomically', () => {
  const f = setup(); const a = f.task(); const b = f.task();
  f.change(f.pm.actor, 'dependency_add', a.id, { dependsOn: b.id });
  assert.throws(() => f.change(f.pm.actor, 'dependency_add', b.id, { dependsOn: a.id }), rejects('DEPENDENCY_CYCLE'));
  assert.deepEqual(f.current(b.id).dependencies, []);
  assert.throws(() => f.change(f.pm.actor, 'dependency_add', b.id, { dependsOn: f.parent.id }), rejects('DEPENDENCY_CYCLE'));
  assert.throws(() => f.store.workspace(f.worker.actor, randomUUID()), rejects('SCOPE_DENIED'));
});

test('bound submissions are hashed but unsealed or live producer output cannot enter review', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task); f.claim(task);
  writeFileSync(join(f.execution(task.id).root, 'output.txt'), 'version one');
  f.change(f.execution(task.id).actor, 'work_submit', task.id, { fence: f.current(task.id).fence, summary: 'Implemented unit fixture output', files: ['output.txt'] });
  const submitted = f.current(task.id);
  assert.equal(submitted.stage, 'PRE_QA'); assert.equal(submitted.candidate!.files.length, 1);
  assert.equal(submitted.candidate!.files[0]!.hash,hash('version one'));
  writeFileSync(join(f.execution(task.id).root, 'output.txt'), 'version two');
  assert.throws(() => f.change(f.lead.actor, 'review_submit', task.id, { candidateId: submitted.candidate!.id, verdict: 'PASS', reason: 'reviewed' }), rejects('RUN_STILL_LIVE'));
});

test('historical unbound candidates stay readable but cannot advance a lead or QA gate', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const issue = f.current(task.id); const candidateId = randomUUID();
  issue.state = 'LEAD_REVIEW'; issue.stage = 'PRE_QA'; issue.candidate = { id: candidateId,workerId: f.worker.actor.id,sessionId: f.worker.actor.sessionId,designId: f.current(f.parent.id).designId!,files: [],hash: hash('legacy'),summary: 'Seeded legacy unit fixture, not completed execution evidence' }; f.store.put('issue',issue,issue.workspaceId);
  assert.equal(f.run(f.lead.actor,'issue_get',{ issueId: task.id }).executionRecovery.required,true);
  assert.throws(() => f.change(f.lead.actor,'review_submit',task.id,{ candidateId,verdict: 'PASS',reason: 'Cannot approve legacy output' }),rejects('EXECUTION_BINDING_REQUIRED'));
  assert.equal(f.current(task.id).state,'LEAD_REVIEW');
});

test('human legacy recovery is exact, idempotent, retains history and clears ownership without inventing execution evidence', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const issue = f.current(task.id); issue.state = 'IN_PROGRESS'; issue.fence = 7; issue.lease = { actorId: f.worker.actor.id,fence: 7,expiresAt: Date.now()+300000 };
  f.store.put('issue',issue,issue.workspaceId);
  assert.equal(agentOperations.includes('work_reconcile'),false);
  assert.throws(() => f.change(f.worker.actor,'work_heartbeat',task.id,{ fence: 7 }),rejects('EXECUTION_BINDING_REQUIRED'));
  assert.throws(() => f.change(f.worker.actor,'work_submit',task.id,{ fence: 7,summary: 'Unbound source checkout',files: ['never-read.txt'] }),rejects('EXECUTION_BINDING_REQUIRED'));
  const request = { workspaceId: task.workspaceId,issueId: task.id,expectedVersion: issue.version,fence: 7,candidateId: null,confirmStopped: true,reason: 'Automated human fixture confirms the untracked worker stopped',idempotencyKey: randomUUID() };
  assert.throws(() => f.call(f.pm.actor,'work_reconcile',request),rejects('ROLE_DENIED'));
  assert.throws(() => f.call(f.human.actor,'work_reconcile',{ ...request,confirmStopped: false }),rejects('INVALID_INPUT'));
  assert.throws(() => f.call(f.human.actor,'work_reconcile',{ ...request,fence: 6 }),rejects('EVIDENCE_STALE'));
  assert.deepEqual(f.current(task.id),issue);
  assert.equal(f.call(f.human.actor,'work_reconcile',request).issue.state,'NOT_STARTED');
  assert.equal(f.call(f.human.actor,'work_reconcile',request).replayed,true);
  const restored = f.current(task.id);
  assert.equal(restored.fence,8); assert.equal(restored.lease,null); assert.equal(restored.unmanagedExecution,undefined);
  assert.equal(f.run(f.human.actor,'issue_get',{ issueId: task.id }).executionRecovery.required,false);
  assert.equal(f.run(f.human.actor,'event_list').events.filter((e: any) => e.operation === 'work_reconcile').length,1);
  assert.equal(f.store.list('run',task.workspaceId).length,0);
  assert.equal(f.claim(task).issue.state,'IN_PROGRESS');
});

test('legacy holds and scope resets preserve the recovery requirement; old candidates remain immutable evidence', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const issue = f.current(task.id); const candidate = { id: randomUUID(),workerId: f.worker.actor.id,sessionId: f.worker.actor.sessionId,designId: f.current(f.parent.id).designId!,files: [],hash: hash('legacy-test'),summary: 'Explicit legacy fixture candidate' };
  issue.state = 'LEAD_REVIEW'; issue.stage = 'PRE_QA'; issue.candidate = candidate; f.store.put('issue',issue,issue.workspaceId);
  f.change(f.human.actor,'issue_transition',task.id,{ action: 'hold',reason: 'Pause legacy work' });
  assert.equal(f.current(task.id).unmanagedExecution,true);
  f.change(f.lead.actor,'design_set',f.parent.id,{ content: 'Revised test design',criteria: ['AC-1'] });
  assert.equal(f.current(task.id).candidate,null);
  assert.equal(f.run(f.human.actor,'issue_get',{ issueId: task.id }).executionRecovery.required,true);
  f.change(f.human.actor,'work_reconcile',task.id,{ fence: f.current(task.id).fence,candidateId: null,confirmStopped: true,reason: 'Old fixture worker was explicitly stopped' });
  assert.equal(f.current(task.id).state,'ON_HOLD');
  assert.equal(f.current(task.id).savedState?.state,'NOT_STARTED');
  assert.equal(f.run(f.human.actor,'issue_get',{ issueId: task.id }).executionRecovery.required,false);
  assert.deepEqual(f.store.get<any>('candidate',candidate.id),candidate);
});

test('legacy reset cannot clear uncertain managed execution or rewrite completion and preserves abandonment', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const issue = f.current(task.id); issue.unmanagedExecution = true; f.store.put('issue',issue,issue.workspaceId);
  const run: Run = { id: randomUUID(),issueId: task.id,workspaceId: task.workspaceId,actorId: f.worker.actor.id,harness: 'codex',state: 'UNCERTAIN',version: 1,createdAt: new Date().toISOString(),designId: f.current(f.parent.id).designId!,scopeRevision: issue.scopeRevision };
  f.store.put('run',run,issue.workspaceId);
  const reset = () => f.change(f.human.actor,'work_reconcile',task.id,{ fence: issue.fence,confirmStopped: true,reason: 'Negative fixture recovery' });
  assert.throws(reset,rejects('RUN_EXISTS'));
  run.state = 'CANCELLED'; f.store.put('run',run,issue.workspaceId);
  const terminal = f.current(task.id); terminal.state = 'DONE'; f.store.put('issue',terminal,terminal.workspaceId);
  assert.throws(reset,rejects('ISSUE_CLOSED'));
  terminal.state = 'ABANDONED'; f.store.put('issue',terminal,terminal.workspaceId);
  reset();
  assert.equal(f.current(task.id).state,'ABANDONED');
  assert.equal(f.current(task.id).unmanagedExecution,undefined);
});

test('ancestor holds stop submission and material design changes invalidate active ownership', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task); f.claim(task);
  f.change(f.human.actor, 'issue_transition', f.parent.id, { action: 'hold', reason: 'Pause requirement' });
  const brief = f.run(f.worker.actor, 'issue_get', { issueId: task.id });
  const hold = brief.blockers.find((item: any) => item.code === 'ON_HOLD');
  assert.deepEqual(hold.subjects, [f.parent.id]);
  assert.equal(hold.remedy.operation, 'issue_transition');
  assert.throws(() => f.change(f.execution(task.id).actor, 'work_heartbeat', task.id, { fence: f.current(task.id).fence }), rejects('NOT_READY'));
  f.change(f.human.actor, 'issue_transition', f.parent.id, { action: 'resume', reason: 'Continue requirement' });
  f.execution(task.id).stop(f.human.actor);
  f.change(f.lead.actor, 'design_set', f.parent.id, { content: 'Changed requirement', criteria: ['AC-2'] });
  assert.equal(f.current(task.id).lease, null); assert.equal(f.current(task.id).state, 'NOT_STARTED');
});

test('dispatch is durable and idempotent, never reported as running', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const input = { workspaceId: task.workspaceId, issueId: task.id, expectedVersion: f.current(task.id).version, designId: f.current(f.parent.id).designId, scopeRevision: 1, idempotencyKey: 'dispatch-once' };
  const first = f.call(f.pm.actor, 'work_dispatch', input);
  const second = f.call(f.pm.actor, 'work_dispatch', input);
  assert.equal(first.run.id, second.run.id); assert.equal(first.run.state, 'QUEUED');
  assert.equal(f.store.list('run', task.workspaceId).length, 1);
});

test('agent credentials persist as hashes and are excluded from receipts and events', () => {
  const f = setup();
  const rows = f.store.db.prepare('SELECT result FROM receipts').all();
  const events = f.store.db.prepare('SELECT data FROM events').all();
  const data = JSON.stringify({ rows, events });
  assert.ok(!data.includes(f.worker.token)); assert.ok(!data.includes(f.human.token));
  assert.equal(f.store.authenticate(f.worker.token).id, f.worker.actor.id);
});

test('editing requirement scope creates a fresh draft and invalidates old child approval and ownership', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task); f.claim(task);
  const previous = f.store.get<any>('design',f.current(f.parent.id).designId!);
  assert.throws(() => f.change(f.pm.actor,'issue_update',f.parent.id,{ description: 'Must reconcile active execution first' }),rejects('RUN_EXISTS'));
  f.execution(task.id).stop(f.human.actor);
  f.change(f.pm.actor,'issue_update',f.parent.id,{ description: 'Changed root requirement scope' });
  const current = f.current(f.parent.id); const design = f.store.get<any>('design',current.designId!);
  assert.notEqual(design.id,previous.id); assert.notEqual(design.hash,previous.hash); assert.equal(design.status,'DRAFT');
  assert.equal(design.requirementDescription,'Changed root requirement scope');
  assert.deepEqual(f.store.get('design',previous.id),previous);
  assert.equal(f.current(task.id).lease,null); assert.equal(f.current(task.id).state,'NOT_STARTED');
  assert.throws(() => f.claim(task),rejects('NOT_READY'));
  assert.ok(f.store.list<any>('approval',task.workspaceId).some(a => a.designId === previous.id && a.decision === 'APPROVED'));
  f.change(f.lead.actor,'design_submit',f.parent.id);
  f.change(f.human.actor,'design_decide',f.parent.id,{ designId: design.id,decision: 'APPROVED',reason: 'Fixture approval of the changed scope' });
  assert.throws(() => f.claim(task),rejects('NOT_READY'));
  applyFixturePlan(new Workflow(f.store),f.pm.actor,f.parent.id);
  assert.equal(f.claim(task).issue.state,'IN_PROGRESS');
});

test('queued child execution blocks parent scope edits and held planning never resumes the requirement', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const queued = f.change(f.pm.actor,'work_dispatch',task.id,{ designId: f.current(f.parent.id).designId,scopeRevision: 1 }).run;
  const before = f.current(f.parent.id);
  assert.throws(() => f.change(f.pm.actor,'issue_update',f.parent.id,{ description: 'Cannot replace live child scope' }),rejects('RUN_EXISTS'));
  assert.deepEqual(f.current(f.parent.id),before);
  f.run(f.human.actor,'run_interrupt',{ runId: queued.id,expectedVersion: queued.version,reason: 'Cancel fixture queue before editing' });
  f.change(f.human.actor,'issue_transition',f.parent.id,{ action: 'hold',reason: 'Keep fixture requirement suspended' });
  f.change(f.lead.actor,'design_set',f.parent.id,{ content: 'Changed held design',criteria: ['AC-1'] });
  assert.equal(f.current(f.parent.id).state,'ON_HOLD');
  f.task(); assert.equal(f.current(f.parent.id).state,'ON_HOLD');
  f.change(f.pm.actor,'issue_update',f.parent.id,{ description: 'Changed held requirement description' });
  assert.equal(f.current(f.parent.id).state,'ON_HOLD');
  f.change(f.human.actor,'issue_transition',f.parent.id,{ action: 'resume',reason: 'Explicitly resume fixture planning' });
  assert.equal(f.current(f.parent.id).state,'NOT_STARTED');
});

test('schedule metadata preserves approval while older unbound scope cannot authorize new execution', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const designId = f.current(f.parent.id).designId!;
  f.change(f.pm.actor,'issue_update',f.parent.id,{ title: 'Renamed planning title',plannedStart: '2026-11-10',dueDate: '2026-11-20' });
  assert.equal(f.current(f.parent.id).designId,designId); assert.equal(f.store.get<any>('design',designId).status,'APPROVED');
  const older = f.store.get<any>('design',designId); delete older.requirementDescription; f.store.put('design',older,task.workspaceId);
  assert.throws(() => f.claim(task),(error: any) => error.code === 'NOT_READY' && error.details.blockers.includes('DESIGN_SCOPE_STALE'));
});

test('a logical worker is told it needs a managed run before any version, lease or state check', () => {
  const f = setup(); const task = f.task(); f.approve(); f.assign(task);
  const unchanged = () => canonical(['records', 'receipts', 'events'].map(table => f.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const otherWorker = f.run(f.human.actor, 'actor_enroll', { role: 'worker', name: 'Other worker' });
  const profile = f.run(f.human.actor, 'check_profile_create', { name: 'node-check', command: process.execPath, args: ['-e', 'process.exit(0)'], criteria: ['AC-1'] }).profile;
  f.change(f.pm.actor, 'qa_configure', task.id, { actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] });

  const notStartedVersion = f.current(task.id).version;
  assert.throws(() => f.run(f.worker.actor, 'work_heartbeat', { issueId: task.id, expectedVersion: notStartedVersion, fence: 99 }), rejects('EXECUTION_BINDING_REQUIRED'));
  assert.throws(() => f.run(f.worker.actor, 'work_submit', { issueId: task.id, expectedVersion: notStartedVersion, fence: 99, summary: 'Logical submit', files: ['a.txt'] }), rejects('EXECUTION_BINDING_REQUIRED'));
  assert.throws(() => f.run(f.worker.actor, 'work_heartbeat', { issueId: task.id, expectedVersion: notStartedVersion + 5, fence: 99 }), rejects('EXECUTION_BINDING_REQUIRED'));
  assert.throws(() => f.run(f.worker.actor, 'work_submit', { issueId: task.id, expectedVersion: notStartedVersion + 5, fence: 99, summary: 'Logical submit', files: ['a.txt'] }), rejects('EXECUTION_BINDING_REQUIRED'));

  f.claim(task);
  const before = unchanged();
  const claimed = f.current(task.id);
  for (const expectedVersion of [claimed.version, claimed.version + 5]) {
    for (const fence of [claimed.fence, claimed.fence + 10]) {
      assert.throws(() => f.run(f.worker.actor, 'work_heartbeat', { issueId: task.id, expectedVersion, fence }), rejects('EXECUTION_BINDING_REQUIRED'));
      assert.throws(() => f.run(f.worker.actor, 'work_submit', { issueId: task.id, expectedVersion, fence, summary: 'Logical submit', files: ['a.txt'] }), rejects('EXECUTION_BINDING_REQUIRED'));
    }
  }
  assert.equal(unchanged(), before);

  assert.throws(() => f.run(otherWorker.actor, 'work_heartbeat', { issueId: task.id, expectedVersion: claimed.version, fence: claimed.fence }), rejects('SCOPE_DENIED'));
  assert.throws(() => f.run(otherWorker.actor, 'work_submit', { issueId: task.id, expectedVersion: claimed.version, fence: claimed.fence, summary: 'Other worker', files: ['a.txt'] }), rejects('SCOPE_DENIED'));
  assert.throws(() => new Workflow(f.store).execute(f.worker.actor, 'work_claim', { workspaceId: task.workspaceId, issueId: task.id, expectedVersion: claimed.version, designId: f.current(f.parent.id).designId, scopeRevision: claimed.scopeRevision, idempotencyKey: randomUUID() }), rejects('ROLE_DENIED'));
  assert.throws(() => f.change(f.qa.actor, 'qa_check_run', task.id, { profileId: profile.id, criteria: ['AC-1'], testFiles: ['.qa/check.mjs'] }), rejects('REVIEW_INDEPENDENCE_REQUIRED'));

  const execActor = f.execution(task.id).actor;
  assert.throws(() => f.run(execActor, 'work_heartbeat', { issueId: task.id, expectedVersion: claimed.version + 5, fence: claimed.fence }), rejects('VERSION_CONFLICT'));
  assert.throws(() => f.run(execActor, 'work_submit', { issueId: task.id, expectedVersion: claimed.version + 5, fence: claimed.fence, summary: 'Stale version', files: ['a.txt'] }), rejects('VERSION_CONFLICT'));
  assert.throws(() => f.run(execActor, 'work_heartbeat', { issueId: task.id, expectedVersion: claimed.version, fence: claimed.fence + 1 }), rejects('STALE_FENCE'));
  assert.throws(() => f.run(execActor, 'work_submit', { issueId: task.id, expectedVersion: claimed.version, fence: claimed.fence + 1, summary: 'Wrong fence', files: ['a.txt'] }), rejects('STALE_FENCE'));
  f.advance();
  assert.throws(() => f.run(execActor, 'work_heartbeat', { issueId: task.id, expectedVersion: claimed.version, fence: claimed.fence }), (error: unknown) => error instanceof DomainError && error.code === 'LEASE_EXPIRED');
  assert.throws(() => f.run(execActor, 'work_submit', { issueId: task.id, expectedVersion: claimed.version, fence: claimed.fence, summary: 'Expired lease', files: ['a.txt'] }), (error: unknown) => error instanceof DomainError && error.code === 'LEASE_EXPIRED');
});

test('nextActions offers assignment, planning and QA configuration exactly when they are due and the service accepts them', () => {
  const f = setup();
  const hasAction = (brief: any, op: string) => brief.nextActions.some((a: any) => a.operation === op);
  const findAction = (brief: any, op: string) => brief.nextActions.find((a: any) => a.operation === op);

  // 1) Task without design / design IN_REVIEW -> issue_assign not offered, waitingOn is lead / human, explicit call accepted
  const preDesignTask = f.run(f.pm.actor, 'issue_create', {
    parentId: f.parent.id, expectedParentVersion: f.current(f.parent.id).version,
    title: '[Feature] Assign: before design -> explicit call works', description: 'Task before design', criteria: ['AC-1']
  }).issue as Issue;
  for (const actor of [f.pm.actor, f.lead.actor, f.human.actor]) {
    assert.equal(hasAction(f.run(actor, 'issue_get', { issueId: f.parent.id }), 'issue_assign'), false);
    assert.equal(hasAction(f.run(actor, 'issue_get', { issueId: preDesignTask.id }), 'issue_assign'), false);
    assert.equal(hasAction(f.run(actor, 'issue_get', { issueId: f.parent.id }), 'plan_apply'), false);
    assert.equal(hasAction(f.run(actor, 'issue_get', { issueId: preDesignTask.id }), 'plan_apply'), false);
  }
  assert.equal(f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id }).waitingOn.role, 'lead');
  assert.equal(f.run(f.pm.actor, 'issue_get', { issueId: preDesignTask.id }).waitingOn.role, 'lead');

  f.change(f.lead.actor, 'design_set', f.parent.id, { content: 'Design in review', criteria: ['AC-1'] });
  f.change(f.lead.actor, 'design_submit', f.parent.id);
  for (const actor of [f.pm.actor, f.lead.actor, f.human.actor]) {
    assert.equal(hasAction(f.run(actor, 'issue_get', { issueId: f.parent.id }), 'issue_assign'), false);
    assert.equal(hasAction(f.run(actor, 'issue_get', { issueId: preDesignTask.id }), 'issue_assign'), false);
    assert.equal(hasAction(f.run(actor, 'issue_get', { issueId: f.parent.id }), 'plan_apply'), false);
  }
  assert.equal(f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id }).waitingOn.role, 'human');
  assert.equal(f.run(f.pm.actor, 'issue_get', { issueId: preDesignTask.id }).waitingOn.role, 'human');
  f.change(f.pm.actor, 'issue_assign', preDesignTask.id, { actorId: f.worker.actor.id, harness: 'codex' });
  assert.equal(f.current(preDesignTask.id).assignee, f.worker.actor.id);

  // Approve design (before ready plan): requirement has children, approved design, no plan -> plan_apply offered; no task gets plan_apply
  f.change(f.human.actor, 'design_decide', f.parent.id, { designId: f.current(f.parent.id).designId, decision: 'APPROVED', reason: 'Approve for plan and assign tests' });
  const unassignedTask = f.run(f.pm.actor, 'issue_create', {
    parentId: f.parent.id, expectedParentVersion: f.current(f.parent.id).version,
    title: '[Feature] Assign: unassigned task -> offered when due', description: 'Unassigned task', criteria: ['AC-1']
  }).issue as Issue;
  const planOffer = findAction(f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id }), 'plan_apply');
  assert.deepEqual(planOffer, {
    operation: 'plan_apply',
    args: { workspaceId: f.parent.workspaceId, issueId: f.parent.id, expectedVersion: f.current(f.parent.id).version, designId: f.current(f.parent.id).designId, expectedPlanId: null }
  });
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: unassignedTask.id }), 'plan_apply'), false);

  // Budget check: PM brief carrying both plan_apply and issue_assign with 96-byte title and one pending question <= 1990 bytes
  const longTitle = 'A'.repeat(96);
  f.change(f.pm.actor, 'issue_update', f.parent.id, { title: longTitle });
  f.run(f.lead.actor, 'message_send', { issueId: f.parent.id, recipient: { kind: 'actor', actorId: f.pm.actor.id }, kind: 'QUESTION', body: 'Should integration cover both tasks?' });
  const crowdedBrief = f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id });
  assert.ok(hasAction(crowdedBrief, 'plan_apply'));
  assert.ok(hasAction(crowdedBrief, 'issue_assign'));
  assert.ok(Buffer.byteLength(JSON.stringify(crowdedBrief)) <= 1990);

  // Worker reading parent (via assigned preDesignTask) never gets plan_apply/issue_assign and keeps waitingOn
  const workerParentBrief = f.run(f.worker.actor, 'issue_get', { issueId: f.parent.id });
  assert.equal(hasAction(workerParentBrief, 'plan_apply'), false);
  assert.equal(hasAction(workerParentBrief, 'issue_assign'), false);
  assert.ok(workerParentBrief.waitingOn !== null);

  // Apply READY plan -> plan_apply disappears; add new child -> plan_apply reappears with old planId
  const applied = applyFixturePlan(new Workflow(f.store), f.pm.actor, f.parent.id);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id }), 'plan_apply'), false);
  const thirdTask = f.run(f.pm.actor, 'issue_create', {
    parentId: f.parent.id, expectedParentVersion: f.current(f.parent.id).version,
    title: '[Feature] Plan: third child -> stale plan', description: 'Stales plan', criteria: ['AC-1']
  }).issue as Issue;
  assert.deepEqual(findAction(f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id }), 'plan_apply')?.args, {
    workspaceId: f.parent.workspaceId, issueId: f.parent.id, expectedVersion: f.current(f.parent.id).version,
    designId: f.current(f.parent.id).designId, expectedPlanId: applied.plan.id
  });
  // Live run on requirement hides plan_apply; DONE/ABANDONED/ON_HOLD hide plan_apply
  const parentLiveRun: Run = { id: randomUUID(), issueId: f.parent.id, workspaceId: f.parent.workspaceId, actorId: f.worker.actor.id, harness: 'codex', kind: 'implementation', state: 'RUNNING', version: 1, createdAt: new Date().toISOString(), designId: f.current(f.parent.id).designId!, scopeRevision: 1 };
  f.store.put('run', parentLiveRun, f.parent.workspaceId);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id }), 'plan_apply'), false);
  f.store.put('run', { ...parentLiveRun, state: 'CANCELLED' }, f.parent.workspaceId);
  for (const state of ['DONE', 'ABANDONED', 'ON_HOLD'] as const) {
    const saved = f.current(f.parent.id);
    f.store.put('issue', { ...saved, state }, f.parent.workspaceId);
    assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: f.parent.id }), 'plan_apply'), false);
    f.store.put('issue', saved, f.parent.workspaceId);
  }
  applyFixturePlan(new Workflow(f.store), f.pm.actor, f.parent.id);

  // Requirement without children never gets plan_apply
  const solo = f.run(f.lead.actor, 'issue_create', { title: 'Solo requirement', description: 'No children', criteria: ['AC-1'] }).issue as Issue;
  f.change(f.lead.actor, 'design_set', solo.id, { content: 'Solo design', criteria: ['AC-1'] });
  f.change(f.lead.actor, 'design_submit', solo.id);
  f.change(f.human.actor, 'design_decide', solo.id, { designId: f.current(solo.id).designId, decision: 'APPROVED', reason: 'Approve solo' });
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: solo.id }), 'plan_apply'), false);

  // 2) Unassigned task under approved design: issue_assign offered to PM, lead, human; not worker, QA, or consult
  const profile = f.run(f.human.actor, 'check_profile_create', { name: 'qa-check', command: process.execPath, args: ['-e', 'process.exit(0)'], criteria: ['AC-1'] }).profile;
  f.change(f.pm.actor, 'qa_configure', unassignedTask.id, { actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] });
  const pmBrief = f.run(f.pm.actor, 'issue_get', { issueId: unassignedTask.id });
  assert.deepEqual(findAction(pmBrief, 'issue_assign'), {
    operation: 'issue_assign',
    args: { workspaceId: unassignedTask.workspaceId, issueId: unassignedTask.id, expectedVersion: f.current(unassignedTask.id).version }
  });
  assert.equal(pmBrief.waitingOn, null);
  assert.equal(hasAction(f.run(f.lead.actor, 'issue_get', { issueId: unassignedTask.id }), 'issue_assign'), true);
  assert.equal(hasAction(f.run(f.human.actor, 'issue_get', { issueId: unassignedTask.id }), 'issue_assign'), true);
  assert.equal(hasAction(f.run(f.qa.actor, 'issue_get', { issueId: unassignedTask.id }), 'issue_assign'), false);

  const qMsg = f.run(f.lead.actor, 'message_send', { issueId: unassignedTask.id, recipient: { kind: 'actor', actorId: f.pm.actor.id }, kind: 'QUESTION', body: 'Consult question' }).message;
  const consultRunId = randomUUID();
  const consultActor: Actor = { id: randomUUID(), role: 'pm', name: 'Consult PM', principalId: f.pm.actor.id, runId: consultRunId, workspaceIds: [unassignedTask.workspaceId], sessionId: randomUUID() };
  f.store.put('actor', consultActor);
  f.store.put('connection', { id: randomUUID(), actorId: f.pm.actor.id, client: { name: 'codex', version: '1' }, initializedAt: new Date().toISOString() }, unassignedTask.workspaceId);
  f.store.put('run', { id: consultRunId, issueId: unassignedTask.id, workspaceId: unassignedTask.workspaceId, actorId: f.pm.actor.id, harness: 'codex', kind: 'consult', state: 'RUNNING', version: 1, createdAt: new Date().toISOString(), designId: f.current(f.parent.id).designId, scopeRevision: f.current(unassignedTask.id).scopeRevision, executionActorId: consultActor.id, consult: { questionId: qMsg.id, mode: 'fresh' } }, unassignedTask.workspaceId);
  assert.equal(hasAction(f.run(consultActor, 'issue_get', { issueId: unassignedTask.id }), 'issue_assign'), false);

  // Calling issue_assign succeeds, removes issue_assign offer, offers work_dispatch, and assigned task never gets issue_assign
  const assignOffer = findAction(pmBrief, 'issue_assign');
  f.run(f.pm.actor, assignOffer.operation, { ...assignOffer.args, actorId: f.worker.actor.id, harness: 'codex' });
  const afterAssign = f.run(f.pm.actor, 'issue_get', { issueId: unassignedTask.id });
  assert.equal(hasAction(afterAssign, 'issue_assign'), false);
  assert.equal(hasAction(afterAssign, 'work_dispatch'), true);
  assert.equal(hasAction(f.run(f.worker.actor, 'issue_get', { issueId: unassignedTask.id }), 'issue_assign'), false);

  // 3) Seeded unassigned states for issue_assign
  const baseThird = f.current(thirdTask.id);
  for (const state of ['LEAD_REVIEW', 'QA_TEST', 'USER_ACCEPTANCE', 'ON_HOLD', 'DONE', 'ABANDONED'] as const) {
    f.store.put('issue', { ...baseThird, state }, thirdTask.workspaceId);
    assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: thirdTask.id }), 'issue_assign'), false);
    assert.throws(() => f.change(f.pm.actor, 'issue_assign', thirdTask.id, { actorId: f.worker.actor.id, harness: 'codex' }), rejects('ASSIGNMENT_ACTIVE'));
  }
  f.store.put('issue', { ...baseThird, state: 'NOT_STARTED' }, thirdTask.workspaceId);
  const queuedRun: Run = { id: randomUUID(), issueId: thirdTask.id, workspaceId: thirdTask.workspaceId, actorId: f.worker.actor.id, harness: 'codex', kind: 'implementation', state: 'QUEUED', version: 1, createdAt: new Date().toISOString(), designId: f.current(f.parent.id).designId!, scopeRevision: 1 };
  f.store.put('run', queuedRun, thirdTask.workspaceId);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: thirdTask.id }), 'issue_assign'), false);
  assert.throws(() => f.change(f.pm.actor, 'issue_assign', thirdTask.id, { actorId: f.worker.actor.id, harness: 'codex' }), rejects('RUN_EXISTS'));
  f.store.put('run', { ...queuedRun, state: 'CANCELLED' }, thirdTask.workspaceId);

  for (const state of ['LEAD_REJECTED', 'QA_REJECTED', 'USER_REJECTED'] as const) {
    f.store.put('issue', { ...f.current(thirdTask.id), state, assignee: null, harness: null }, thirdTask.workspaceId);
    assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: thirdTask.id }), 'issue_assign'), true);
    f.change(f.pm.actor, 'issue_assign', thirdTask.id, { actorId: f.worker.actor.id, harness: 'codex' });
    assert.equal(f.current(thirdTask.id).assignee, f.worker.actor.id);
  }

  // 4) qa_configure lifecycle offers and acceptance
  const qaTask = f.run(f.pm.actor, 'issue_create', {
    parentId: f.parent.id, expectedParentVersion: f.current(f.parent.id).version,
    title: '[Feature] QA: configure when due -> queued', description: 'QA configure lifecycle', criteria: ['AC-1']
  }).issue as Issue;
  applyFixturePlan(new Workflow(f.store), f.pm.actor, f.parent.id);
  f.assign(qaTask);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure'), false);
  f.change(f.pm.actor, 'qa_configure', qaTask.id, { actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] });

  f.claim(qaTask);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure'), false);
  f.change(f.pm.actor, 'qa_configure', qaTask.id, { actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] });

  const exec = f.execution(qaTask.id);
  writeFileSync(join(exec.root, 'delivered.txt'), 'qa payload');
  f.change(exec.actor, 'work_submit', qaTask.id, { fence: f.current(qaTask.id).fence, summary: 'Submit for review', files: ['delivered.txt'] });
  const prodRun = f.store.get<Run>('run', exec.runId);
  f.store.put('run', { ...prodRun, state: 'SUCCEEDED' }, qaTask.workspaceId);
  const sealedIssue = f.current(qaTask.id);
  const snap = sealSnapshot(sealedIssue.candidate!, qaTask.workspaceId, qaTask.id, join(f.root, 'snapshots'), false);
  sealedIssue.candidate!.snapshotId = snap.id;
  f.store.put('snapshot', snap, qaTask.workspaceId);
  f.store.put('issue', sealedIssue, qaTask.workspaceId);

  // LEAD_REVIEW PRE_QA: not offered, accepted
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure'), false);
  f.change(f.pm.actor, 'qa_configure', qaTask.id, { actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] });

  // Clear qaAssignee so review_submit PASS leaves QA_TEST with no QA run
  const beforePass = f.current(qaTask.id);
  beforePass.qaAssignee = undefined; beforePass.qaHarness = undefined; beforePass.checkProfileIds = undefined;
  f.store.put('issue', beforePass, qaTask.workspaceId);
  f.change(f.lead.actor, 'review_submit', qaTask.id, { candidateId: beforePass.candidate!.id, verdict: 'PASS', reason: 'Initial lead pass' });
  assert.equal(f.current(qaTask.id).state, 'QA_TEST');

  const qaOffer = findAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure');
  assert.deepEqual(qaOffer, {
    operation: 'qa_configure',
    args: { workspaceId: qaTask.workspaceId, issueId: qaTask.id, expectedVersion: f.current(qaTask.id).version }
  });
  const queuedQa = f.run(f.pm.actor, qaOffer.operation, { ...qaOffer.args, actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] });
  assert.equal(queuedQa.run.state, 'QUEUED');
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure'), false);

  // Mark QA run FAILED -> qa_configure offered again
  f.store.put('run', { ...queuedQa.run, state: 'FAILED' }, qaTask.workspaceId);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure'), true);

  // LEAD_REVIEW FINAL and USER_ACCEPTANCE: not offered, refused with INVALID_TRANSITION
  const forFinal = f.current(qaTask.id);
  f.store.put('issue', { ...forFinal, state: 'LEAD_REVIEW', stage: 'FINAL' }, qaTask.workspaceId);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure'), false);
  assert.throws(() => f.change(f.pm.actor, 'qa_configure', qaTask.id, { actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] }), rejects('INVALID_TRANSITION'));

  f.store.put('issue', { ...forFinal, state: 'USER_ACCEPTANCE', stage: null }, qaTask.workspaceId);
  assert.equal(hasAction(f.run(f.pm.actor, 'issue_get', { issueId: qaTask.id }), 'qa_configure'), false);
  assert.throws(() => f.change(f.pm.actor, 'qa_configure', qaTask.id, { actorId: f.qa.actor.id, harness: 'codex', checkProfileIds: [profile.id] }), rejects('INVALID_TRANSITION'));
});

test('the owner names sub-requirements freely while agents keep the task title format and plans can preserve owner titles', () => {
  const f = setup();
  const created = f.run(f.human.actor, 'issue_create', {
    parentId: f.parent.id,
    expectedParentVersion: f.current(f.parent.id).version,
    title: '导出按钮',
    description: 'Add export button',
    criteria: ['AC-1']
  });
  const child = created.issue as Issue;
  assert.equal(f.current(child.id).title, '导出按钮');

  f.change(f.human.actor, 'issue_update', child.id, { title: '导出按钮（CSV）' });
  assert.equal(f.current(child.id).title, '导出按钮（CSV）');

  assert.throws(
    () =>
      f.run(f.pm.actor, 'issue_create', {
        parentId: f.parent.id,
        expectedParentVersion: f.current(f.parent.id).version,
        title: '导出按钮',
        description: 'PM attempt',
        criteria: ['AC-1']
      }),
    rejects('TITLE_FORMAT')
  );
  assert.throws(
    () =>
      f.run(f.lead.actor, 'issue_create', {
        parentId: f.parent.id,
        expectedParentVersion: f.current(f.parent.id).version,
        title: '导出按钮',
        description: 'Lead attempt',
        criteria: ['AC-1']
      }),
    rejects('TITLE_FORMAT')
  );
  assert.throws(
    () => f.change(f.pm.actor, 'issue_update', child.id, { title: '别的名字' }),
    rejects('TITLE_FORMAT')
  );

  f.approve();
  const root = f.current(f.parent.id);
  const ownedChild = f.current(child.id);
  const makePlan = (currentRoot: Issue, tasks: Record<string, unknown>[]) => ({
    issueId: currentRoot.id,
    expectedVersion: currentRoot.version,
    expectedPlanId: currentRoot.planId ?? null,
    designId: currentRoot.designId,
    mode: 'READY',
    tasks,
    integrationCriteria: [],
    overlapReasons: {},
    reason: 'Keep owner-named sub-requirement title'
  });

  f.run(
    f.pm.actor,
    'plan_apply',
    makePlan(root, [
      {
        ref: 'task0',
        issueId: ownedChild.id,
        expectedVersion: ownedChild.version,
        title: ownedChild.title,
        description: ownedChild.description,
        criteria: ownedChild.criteria,
        dependencies: []
      }
    ])
  );

  const afterPlan = f.current(f.parent.id);
  const afterChild = f.current(child.id);
  assert.throws(
    () =>
      f.run(
        f.pm.actor,
        'plan_apply',
        makePlan(afterPlan, [
          {
            ref: 'task0',
            issueId: afterChild.id,
            expectedVersion: afterChild.version,
            title: '别的名字',
            description: afterChild.description,
            criteria: afterChild.criteria,
            dependencies: []
          }
        ])
      ),
    rejects('TITLE_FORMAT')
  );

  assert.throws(
    () =>
      f.run(
        f.pm.actor,
        'plan_apply',
        makePlan(afterPlan, [
          {
            ref: 'task0',
            issueId: afterChild.id,
            expectedVersion: afterChild.version,
            title: afterChild.title,
            description: afterChild.description,
            criteria: afterChild.criteria,
            dependencies: []
          },
          {
            ref: 'task1',
            title: '新子需求',
            description: 'New task without format',
            criteria: []
          }
        ])
      ),
    rejects('TITLE_FORMAT')
  );
});
