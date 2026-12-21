import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { AdapterContext, AdapterResult, ExecutionAdapter } from '../src/adapters.js';
import { automationSettings } from '../src/automation.js';
import type { Actor, CheckRun, Harness, Issue, PairStatus, Run, VerifiedRole, Workspace } from '../src/contracts.js';
import { guide, playbook } from '../src/guide.js';
import { createServer } from '../src/http.js';
import { Coordinator } from '../src/runner.js';
import { queueSeatRun } from '../src/seat-runs.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { executeFixture } from './fixtures.js';

const maxRunMs = 1200000;
const designText = 'Deliver the exact content in artifact.txt.';

class ControlledAdapter implements ExecutionAdapter {
  reportProvider = true;
  calls: { context: AdapterContext; finish(result: AdapterResult): void }[] = [];
  async start(context: AdapterContext) {
    if (this.reportProvider) context.onProvider(randomUUID());
    let finish!: (result: AdapterResult) => void;
    const result = new Promise<AdapterResult>(resolve => { finish = resolve; });
    this.calls.push({ context, finish });
    return { result, interrupt: async () => { finish({ outcome: 'cancelled' }); return true; } };
  }
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Controlled execution did not reach the expected state');
    await delay(10);
  }
}

function fixture(t: TestContext, budget = maxRunMs) {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-seat-'));
  const source = join(root, 'source');
  mkdirSync(source);
  const store = new Store(':memory:');
  const owner = store.bootstrap().actor;
  const workspace: Workspace = { id: randomUUID(), root: source, name: 'Seat fixture', prefix: 'SEAT', sequence: 0, commonDir: null };
  store.put('workspace', workspace);
  const workspaceId = workspace.id;
  const denied = new Set<string>();
  const status = (harness: Harness, role: VerifiedRole): PairStatus => ({
    harness, role, status: denied.has(`${harness}-${role}`) ? 'NOT_VERIFIED' : 'PASS',
    reason: denied.has(`${harness}-${role}`) ? 'STALE_VERSION' : null, version: null, currentVersion: null, verifiedAt: null, checks: null,
  });
  const verification = { status, matrix: () => [] };
  const flow = new Workflow(store, Date.now, undefined, undefined, verification);
  const write = (actor: Actor, op: string, input: object) =>
    executeFixture(flow, actor, op, { workspaceId, idempotencyKey: randomUUID(), ...input }) as any;
  const enroll = (role: Actor['role']) => write(owner, 'actor_enroll', { role, name: `Fixture ${role}` }).actor as Actor;
  const lead = enroll('lead'), pm = enroll('pm'), worker = enroll('worker'), qa = enroll('qa');
  const seats = {
    lead: { actorId: lead.id, harness: 'codex', model: 'fixture-sol', effort: 'max' },
    pm: { actorId: pm.id, harness: 'agy', model: 'fixture-neon', effort: 'high' },
    worker: { actorId: worker.id, harness: 'claude-code' },
    qa: { actorId: qa.id, harness: 'dsh' },
  } as const;
  const settings = () => automationSettings(store, workspaceId);
  write(owner, 'automation_update', { expectedVersion: 0, enabled: false, seats, limits: settings().limits });
  const current = (id: string) => store.get<Issue>('issue', id);
  const create = (title: string, criteria = ['AC1'], parentId?: string) => write(owner, 'issue_create', {
    title, criteria, description: 'Fixture acceptance scope',
    ...(parentId ? { parentId, expectedParentVersion: current(parentId).version } : {}),
  }).issue as Issue;
  const change = (actor: Actor, op: string, issueId: string, input: object = {}) =>
    write(actor, op, { issueId, expectedVersion: current(issueId).version, ...input });
  const approve = (issue: Issue) => {
    change(lead, 'design_set', issue.id, { content: designText, criteria: issue.criteria });
    change(lead, 'design_submit', issue.id);
    change(owner, 'design_decide', issue.id, { designId: current(issue.id).designId, decision: 'APPROVED' });
  };
  const dispatch = (actor: Actor, issueId: string) => change(actor, 'work_dispatch', issueId, {
    designId: flow.design(current(issueId))!.id, scopeRevision: current(issueId).scopeRevision,
  }).run as Run;
  const queue = (issueId: string, kind: 'lead' | 'pm', override: { expectedVersion?: number; workspaceId?: string } = {}) =>
    queueSeatRun(flow, verification, owner, { workspaceId, issueId, kind, expectedVersion: current(issueId).version, ...override });
  const adapter = new ControlledAdapter();
  const app = createServer(store);
  const coordinator = new Coordinator(store, {
    adapter, verification, maxRunMs: budget, concurrency: 1, endpoint: 'http://127.0.0.1:1',
    directory: join(root, 'runs'), bridgeScript: resolve('dist/cli.js'),
  });
  t.after(async () => {
    await coordinator.close();
    await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const run = (id: string) => store.get<Run>('run', id);
  const start = async (queued: Run) => {
    const next = adapter.calls.length;
    await coordinator.tick();
    await until(() => adapter.calls.length > next);
    const { context, finish } = adapter.calls[next]!;
    const actor = store.authenticate(context.token);
    assert.equal(actor.runId, queued.id);
    return {
      context, actor,
      finish: async () => {
        finish({ outcome: 'succeeded' });
        await until(() => run(queued.id).finishedAt !== undefined);
        return run(queued.id);
      },
    };
  };
  return { workspaceId, owner, store, flow, lead, pm, worker, qa, seats, settings, denied, verification, adapter, app, coordinator, current, run, create, approve, write, change, queue, dispatch, start };
}

type SeatFixture = ReturnType<typeof fixture>;

async function assertSession(f: SeatFixture, context: AdapterContext, subject: 'lead-run' | 'pm-run') {
  const headers = { authorization: `Bearer ${context.token}` };
  const session = await f.app.inject({ method: 'GET', url: '/api/session', headers });
  assert.equal(session.statusCode, 200);
  assert.equal(session.json().profile, subject);
  assert.equal(session.json().playbook, playbook(subject));
  const usage = await f.app.inject({ method: 'POST', url: '/api/command/guide_get', headers, payload: {} });
  assert.equal(usage.statusCode, 200);
  assert.deepEqual(usage.json().result, guide(subject));
}

test('seat queue rejects stale scope, missing or wrong actors, unverified pairs and competing runs in order', t => {
  const f = fixture(t);
  const issue = f.create('Queueing fixture');
  const settings = f.settings();
  const saveLeadSeat = (seat: typeof settings.seats.lead) =>
    f.store.put('automation_settings', { id: f.workspaceId, ...settings, seats: { ...settings.seats, lead: seat } }, f.workspaceId);
  saveLeadSeat(null);
  assert.throws(() => queueSeatRun(f.flow, f.verification, f.owner, {
    workspaceId: f.workspaceId, issueId: 'unknown', kind: 'lead', expectedVersion: 1,
  }), { code: 'SCOPE_DENIED' });
  assert.throws(() => f.queue(issue.id, 'lead', { workspaceId: 'outside' }), { code: 'SCOPE_DENIED' });
  assert.throws(() => f.queue(issue.id, 'lead', { expectedVersion: issue.version + 1 }), { code: 'VERSION_CONFLICT', details: { currentVersion: issue.version } });
  assert.throws(() => f.queue(issue.id, 'lead'), { code: 'SEAT_REQUIRED' });
  for (const actorId of ['missing', f.pm.id]) {
    saveLeadSeat({ ...f.seats.lead, actorId });
    assert.throws(() => f.queue(issue.id, 'lead'), { code: 'SEAT_ACTOR_INVALID' });
  }
  saveLeadSeat(f.seats.lead);
  f.store.put('actor', { ...f.lead, disabledAt: new Date().toISOString() });
  f.denied.add('codex-lead');
  assert.throws(() => f.queue(issue.id, 'lead'), { code: 'ACTOR_DISABLED' });
  f.store.put('actor', f.lead);
  assert.throws(() => f.queue(issue.id, 'lead'), { code: 'HARNESS_NOT_VERIFIED', details: {
    harness: 'codex', role: 'lead', status: 'NOT_VERIFIED', reason: 'STALE_VERSION',
  } });
  f.denied.clear();
  const uncertain: Run = {
    id: randomUUID(), kind: 'implementation', workspaceId: f.workspaceId, issueId: issue.id, actorId: f.worker.id,
    harness: 'claude-code', state: 'UNCERTAIN', version: 1, createdAt: new Date().toISOString(),
    scopeRevision: 1, designId: 'fixture-design',
  };
  f.store.put('run', uncertain, f.workspaceId);
  assert.throws(() => f.queue(issue.id, 'lead'), { code: 'RUN_UNCERTAIN', details: { runId: uncertain.id } });
  f.store.put('run', { ...uncertain, state: 'FAILED' }, f.workspaceId);
  const run = f.queue(issue.id, 'lead');
  assert.deepEqual(run.seat, { issueVersion: issue.version, offered: ['design_set'], review: null, model: 'fixture-sol', effort: 'max' });
  assert.throws(() => f.queue(issue.id, 'pm'), { code: 'SEAT_RUN_EXISTS', details: { runId: run.id } });
});

test('a lead seat reviews a sealed copy in initial and final sessions and sees the independent QA report', async t => {
  const f = fixture(t);
  const requirement = f.create('Review fixture');
  f.approve(requirement);
  const task = f.create('[Test] Review: deliver content -> exact file', ['AC1'], requirement.id);
  f.change(f.pm, 'issue_assign', task.id, { actorId: f.worker.id, harness: f.seats.worker.harness });
  const { profile } = f.write(f.owner, 'check_profile_create', {
    name: 'Exact-content fixture', command: process.execPath, timeoutMs: 5000, criteria: ['AC1'],
    args: ['-e', 'require("node:assert/strict").equal(require("node:fs").readFileSync("artifact.txt","utf8"),"delivered")'],
  });
  f.change(f.pm, 'qa_configure', task.id, { actorId: f.qa.id, harness: f.seats.qa.harness, checkProfileIds: [profile.id] });
  f.change(f.pm, 'plan_apply', requirement.id, {
    designId: f.current(requirement.id).designId, mode: 'READY', reason: 'Cover AC1 with the fixture task',
    tasks: [{ ref: 'review', issueId: task.id, expectedVersion: f.current(task.id).version, title: f.current(task.id).title, description: task.description, criteria: task.criteria, dependencies: [] }],
  });
  const implementation = await f.start(f.dispatch(f.pm, task.id));
  assert.throws(() => f.queue(task.id, 'lead'), { code: 'SEAT_STEP_UNAVAILABLE' });
  writeFileSync(join(implementation.context.cwd, 'artifact.txt'), 'delivered');
  f.change(implementation.actor, 'work_submit', task.id, { fence: f.current(task.id).fence, files: ['artifact.txt'], summary: 'Worker fixture handoff' });
  assert.equal((await implementation.finish()).state, 'SUCCEEDED');
  assert.throws(() => f.queue(task.id, 'pm'), { code: 'SEAT_STEP_UNAVAILABLE' });

  const initialRun = f.queue(task.id, 'lead');
  assert.deepEqual(initialRun.seat.review, { candidateId: f.current(task.id).candidate!.id, snapshotId: f.current(task.id).candidate!.snapshotId, stage: 'PRE_QA' });
  const initial = await f.start(initialRun);
  assert.equal(initial.context.kind, 'lead');
  assert.equal(initial.context.tools, 'read');
  assert.equal(initial.context.harness, f.seats.lead.harness);
  assert.equal(initial.actor.principalId, f.lead.id);
  assert.notEqual(initial.actor.sessionId, implementation.actor.sessionId);
  assert.notEqual(initial.context.cwd, implementation.context.cwd);
  assert.equal(readFileSync(join(initial.context.cwd, 'artifact.txt'), 'utf8'), 'delivered');
  assert.match(initial.context.prompt, /review_submit/);
  assert.match(initial.context.prompt, /Criteria: AC1/);
  assert.ok(initial.context.prompt.includes(designText));
  assert.equal(f.run(initialRun.id).budgetMs, maxRunMs);
  const passReview = (actor: Actor) => f.change(actor, 'review_submit', task.id, {
    candidateId: f.current(task.id).candidate!.id, verdict: 'PASS', reason: 'The sealed fixture matches AC1',
  });
  passReview(initial.actor);
  assert.equal(f.current(task.id).state, 'QA_TEST');
  assert.equal((await initial.finish()).state, 'SUCCEEDED');

  const qaRun = f.store.list<Run>('run', f.workspaceId).find(run => run.kind === 'qa')!;
  const qa = await f.start(qaRun);
  const { check } = f.change(qa.actor, 'qa_check_run', task.id, { profileId: profile.id, criteria: ['AC1'] });
  await f.coordinator.tick();
  await until(() => !['QUEUED', 'RUNNING'].includes(f.store.get<CheckRun>('check', check.id).state));
  assert.equal(f.store.get<CheckRun>('check', check.id).state, 'PASSED');
  const summary = 'QA independently confirmed exact artifact content';
  f.change(qa.actor, 'qa_report_submit', task.id, {
    candidateId: f.current(task.id).candidate!.id, verdict: 'PASS', summary, findings: [],
    results: [{ criterionId: 'AC1', result: 'PASS', evidenceIds: [check.id], reason: 'The captured check matched the sealed file' }],
  });
  assert.equal((await qa.finish()).state, 'SUCCEEDED');
  assert.equal(f.current(task.id).stage, 'FINAL');

  const final = await f.start(f.queue(task.id, 'lead'));
  assert.notEqual(final.actor.sessionId, initial.actor.sessionId);
  assert.ok(final.context.prompt.includes(summary));
  assert.match(final.context.prompt, /Independent QA report:/);
  passReview(final.actor);
  assert.equal(f.current(task.id).state, 'USER_ACCEPTANCE');
  assert.equal((await final.finish()).state, 'SUCCEEDED');
});

test('a lead seat drafts and submits a design with scoped tools and its own session profile', async t => {
  const f = fixture(t);
  const issue = f.create('Design fixture');
  const other = f.create('Other requirement');
  const queued = f.queue(issue.id, 'lead');
  const { actor, context, finish } = await f.start(queued);
  assert.deepEqual(context.seat, { model: 'fixture-sol', effort: 'max' });
  assert.equal(context.tools, 'none');
  assert.deepEqual(readdirSync(context.cwd), []);
  assert.equal(f.run(queued.id).budgetMs, 600000);
  await assertSession(f, context, 'lead-run');
  for (const op of ['work_dispatch', 'issue_list', 'plan_apply']) {
    assert.throws(() => f.flow.execute(actor, op, {}), { code: 'ROLE_DENIED' });
  }
  assert.throws(() => f.flow.execute(actor, 'issue_get', { workspaceId: f.workspaceId, issueId: other.id }), { code: 'SCOPE_DENIED' });
  f.change(actor, 'design_set', issue.id, { content: designText, criteria: issue.criteria });
  f.change(actor, 'design_submit', issue.id);
  assert.equal(f.flow.design(f.current(issue.id))!.status, 'IN_REVIEW');
  assert.equal((await finish()).state, 'SUCCEEDED');
  assert.throws(() => f.flow.execute(actor, 'guide_get', {}), { code: 'SEAT_CREDENTIAL_INACTIVE' });
});

test('a PM seat plans, reads and configures its own tasks and dispatches ready work', async t => {
  const f = fixture(t, 400000);
  const issue = f.create('Planning fixture', ['AC1', 'AC2']);
  const other = f.create('Outside the PM run scope');
  const first = f.create('[Test] Plan: deliver one -> AC1 covered', ['AC1'], issue.id);
  f.approve(issue);
  const queued = f.queue(issue.id, 'pm');
  assert.ok(queued.seat.offered.includes('plan_apply'));
  const { actor, context, finish } = await f.start(queued);
  assert.equal(actor.principalId, f.pm.id);
  assert.equal(context.kind, 'pm');
  assert.equal(context.harness, 'agy');
  assert.equal(context.tools, 'none');
  assert.match(context.prompt, /When plan_apply is offered for decomposition, cover the approved criteria/);
  assert.deepEqual(context.seat, { model: 'fixture-neon', effort: 'high' });
  assert.deepEqual(readdirSync(context.cwd), []);
  assert.equal(f.run(queued.id).budgetMs, 400000);
  assert.ok(context.prompt.includes(`${f.worker.id} on claude-code`));
  assert.ok(context.prompt.includes(`${f.qa.id} on dsh`));
  await assertSession(f, context, 'pm-run');
  for (const op of ['design_decide', 'delivery_decide', 'defect_triage', 'issue_create']) {
    assert.throws(() => f.flow.execute(actor, op, {}), { code: 'ROLE_DENIED' });
  }
  assert.throws(() => f.flow.execute(actor, 'issue_get', { workspaceId: f.workspaceId, issueId: other.id }), { code: 'SCOPE_DENIED' });

  const { taskIds } = f.change(actor, 'plan_apply', issue.id, {
    designId: f.current(issue.id).designId, mode: 'READY', reason: 'Split the approved scope over two tasks',
    tasks: [
      { ref: 'first', issueId: first.id, expectedVersion: f.current(first.id).version, title: f.current(first.id).title, description: first.description, criteria: first.criteria, dependencies: [], assigneeId: f.worker.id, harness: f.seats.worker.harness },
      { ref: 'second', title: '[Test] Plan: deliver two -> AC2 covered', description: 'Cover AC2', criteria: ['AC2'], assigneeId: f.worker.id, harness: f.seats.worker.harness },
    ],
  });
  const { profile } = f.write(f.owner, 'check_profile_create', { name: 'Fixture check', command: process.execPath, args: ['--version'], criteria: issue.criteria, timeoutMs: 5000 });
  for (const issueId of [taskIds.first, taskIds.second]) {
    const brief = f.flow.execute(actor, 'issue_get', { workspaceId: f.workspaceId, issueId, view: 'full' }) as { issue: Issue };
    assert.equal(brief.issue.assignee, f.worker.id);
    f.change(actor, 'qa_configure', issueId, { actorId: f.qa.id, harness: f.seats.qa.harness, checkProfileIds: [profile.id] });
    assert.deepEqual(f.current(issueId).checkProfileIds, [profile.id]);
  }
  const implementation = f.dispatch(actor, taskIds.first);
  assert.equal(implementation.state, 'QUEUED');
  assert.equal(implementation.actorId, f.worker.id);
  assert.equal((await finish()).state, 'SUCCEEDED');
});

test('a seat requires a provider session and a recorded write, and an owner question cannot wake another run', async t => {
  const f = fixture(t);
  const issue = f.create('No decision fixture');
  const noDecision = await f.start(f.queue(issue.id, 'lead'));
  assert.throws(() => f.flow.execute(noDecision.actor, 'issue_list', {}), { code: 'ROLE_DENIED' });
  const failed = await noDecision.finish();
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.errorCode, 'SEAT_DECISION_REQUIRED');

  f.adapter.reportProvider = false;
  const noProvider = await f.start(f.queue(issue.id, 'lead'));
  assert.equal((await noProvider.finish()).errorCode, 'PROVIDER_ID_REQUIRED');
  f.adapter.reportProvider = true;
  const question = await f.start(f.queue(issue.id, 'lead'));
  const { delivery } = f.write(question.actor, 'message_send', {
    issueId: issue.id, kind: 'QUESTION', recipient: { kind: 'owner' }, body: 'Which design behavior should this criterion require?', wake: true,
  });
  assert.deepEqual(delivery, { state: 'STORED', reason: 'WAKE_NESTED' });
  assert.equal((await question.finish()).state, 'SUCCEEDED');
  assert.ok(f.store.list<Run>('run', f.workspaceId).every(run => run.kind === 'lead'));
});

test('seat launch rechecks the issue version and harness-role verification', async t => {
  const f = fixture(t);
  const issue = f.create('Stale seat fixture');
  const stale = f.queue(issue.id, 'lead');
  f.change(f.lead, 'design_set', issue.id, { content: designText, criteria: issue.criteria });
  await f.coordinator.tick();
  assert.equal(f.run(stale.id).state, 'FAILED');
  assert.equal(f.run(stale.id).errorCode, 'DISPATCH_STALE');
  const unverified = f.queue(issue.id, 'lead');
  f.denied.add('codex-lead');
  await f.coordinator.tick();
  assert.equal(f.run(unverified.id).state, 'FAILED');
  assert.equal(f.run(unverified.id).errorCode, 'HARNESS_NOT_VERIFIED');
  assert.deepEqual(f.adapter.calls, []);
});
