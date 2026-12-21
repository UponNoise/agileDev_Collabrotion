import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { AdapterContext, AdapterResult, ExecutionAdapter } from '../src/adapters.js';
import { activePauses, automationActor, automationSettings } from '../src/automation.js';
import type { Actor, AutomationSettings, AutomationStep, CheckRun, Harness, Issue, PairStatus, Run, VerifiedRole, Workspace } from '../src/contracts.js';
import { automationSweepMs, automationWindowMs } from '../src/flow-driver.js';
import type { InboxEntry } from '../src/inbox.js';
import { Coordinator } from '../src/runner.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { executeFixture } from './fixtures.js';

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

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agiledev-flow-'));
  const source = join(root, 'source');
  mkdirSync(source);
  const store = new Store(':memory:');
  const owner = store.bootstrap().actor;
  const workspace: Workspace = { id: randomUUID(), root: source, name: 'Automation fixture', prefix: 'FLOW', sequence: 0, commonDir: null };
  const workspaceId = workspace.id;
  store.put('workspace', workspace, workspaceId);
  const denied = new Set<string>();
  const verification = {
    status: (harness: Harness, role: VerifiedRole): PairStatus => ({
      harness, role, status: denied.has(`${harness}-${role}`) ? 'NOT_VERIFIED' : 'PASS',
      reason: denied.has(`${harness}-${role}`) ? 'STALE_VERSION' : null,
      version: null, currentVersion: null, verifiedAt: null, checks: null,
    }),
    matrix: () => [],
  };
  let clock = Date.now();
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const flow = new Workflow(store, now, undefined, undefined, verification);
  const write = (actor: Actor, op: string, input: object) =>
    executeFixture(flow, actor, op, { workspaceId, idempotencyKey: randomUUID(), ...input }) as any;
  const read = <T>(actor: Actor, op: string, input: object = {}) =>
    flow.execute(actor, op, { workspaceId, ...input }) as T;
  const enroll = (role: 'lead' | 'pm' | 'worker' | 'qa') =>
    write(owner, 'actor_enroll', { role, name: `Fixture ${role}` }).actor as Actor;
  const lead = enroll('lead'), pm = enroll('pm'), worker = enroll('worker'), qa = enroll('qa');
  const seats = {
    lead: { actorId: lead.id, harness: 'codex', model: 'fixture-sol', effort: 'max' },
    pm: { actorId: pm.id, harness: 'agy', model: 'fixture-neon', effort: 'high' },
    worker: { actorId: worker.id, harness: 'claude-code', model: 'fixture-sonnet', effort: 'medium' },
    qa: { actorId: qa.id, harness: 'dsh', model: 'fixture-qa', effort: 'low' },
  } as const;
  const configure = (enabled = true, limits?: Partial<AutomationSettings['limits']>) => {
    const previous = automationSettings(store, workspaceId);
    write(owner, 'automation_update', { expectedVersion: previous.version, enabled, seats, limits: { ...previous.limits, ...limits } });
  };
  const current = (id: string) => store.get<Issue>('issue', id);
  const change = (actor: Actor, op: string, issueId: string, input: object = {}) =>
    write(actor, op, { issueId, expectedVersion: current(issueId).version, ...input });
  const create = () => write(owner, 'issue_create', {
    title: 'Finish the fixture artifact', criteria: ['AC1'], description: 'Deliver the exact content in artifact.txt',
  }).issue as Issue;
  const draft = (actor: Actor, issueId: string) => {
    change(actor, 'design_set', issueId, { content: 'Deliver artifact.txt with the required contents.', criteria: ['AC1'] });
    change(actor, 'design_submit', issueId);
  };
  const approve = (issueId: string) =>
    change(owner, 'design_decide', issueId, { designId: current(issueId).designId, decision: 'APPROVED' });
  const approved = () => {
    const issue = create();
    draft(lead, issue.id);
    approve(issue.id);
    return current(issue.id);
  };
  const assign = (actor: Actor, issueId: string, assignee = worker) =>
    change(actor, 'issue_assign', issueId, { actorId: assignee.id, harness: seats.worker.harness });
  const dispatch = (actor: Actor, issueId: string) => change(actor, 'work_dispatch', issueId, {
    designId: flow.design(current(issueId))!.id, scopeRevision: current(issueId).scopeRevision,
  }).run as Run;
  const adapter = new ControlledAdapter();
  const coordinator = new Coordinator(store, {
    adapter, verification, now, concurrency: 1, endpoint: 'http://127.0.0.1:1',
    directory: join(root, 'runs'), bridgeScript: resolve('dist/cli.js'),
  });
  t.after(async () => {
    await coordinator.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const tick = () => coordinator.tick();
  const runs = () => store.list<Run>('run', workspaceId);
  const run = (id: string) => store.get<Run>('run', id);
  const steps = () => store.list<AutomationStep>('automation_step', workspaceId);
  const inbox = () => read<{ entries: InboxEntry[] }>(owner, 'inbox_list').entries;
  const pauseCards = () => inbox().filter(entry => entry.kind === 'AUTOMATION_PAUSED');
  const start = async (kind: NonNullable<Run['kind']>, automated = true) => {
    const index = adapter.calls.length;
    if (!runs().some(run => run.state === 'QUEUED')) await tick();
    const queued = runs().filter(run => run.state === 'QUEUED');
    assert.equal(queued.length, 1, `Expected one queued ${kind} run`);
    const next = queued[0]!;
    assert.equal(next.kind, kind);
    assert.equal(next.automation, automated ? true : undefined);
    await tick();
    await until(() => adapter.calls.length > index);
    const { context, finish } = adapter.calls[index]!;
    const actor = store.authenticate(context.token);
    assert.equal(actor.runId, next!.id);
    return {
      run: next, context, actor,
      finish: async (result: AdapterResult = { outcome: 'succeeded' }) => {
        finish(result);
        await until(() => run(next.id).finishedAt !== undefined);
        return run(next.id);
      },
    };
  };
  const implement = async (issueId: string, content: string, previous?: string) => {
    const session = await start('implementation');
    const path = join(session.context.cwd, 'artifact.txt');
    assert.equal(session.run.base?.kind, previous === undefined ? 'workspace' : 'candidate');
    if (previous !== undefined) assert.equal(readFileSync(path, 'utf8'), previous);
    writeFileSync(path, content);
    change(session.actor, 'work_submit', issueId, { fence: current(issueId).fence, files: ['artifact.txt'], summary: 'Fixture delivery' });
    assert.equal((await session.finish()).state, 'SUCCEEDED');
  };
  const review = async (issueId: string, stage: 'PRE_QA' | 'FINAL', verdict: 'PASS' | 'FAIL') => {
    const session = await start('lead');
    assert.ok(session.run.kind === 'lead');
    assert.equal(session.run.seat.review?.stage, stage);
    change(session.actor, 'review_submit', issueId, {
      candidateId: current(issueId).candidate!.id, verdict, reason: `Controlled ${stage} review recorded ${verdict}`,
    });
    assert.equal((await session.finish()).state, 'SUCCEEDED');
  };
  return { owner, lead, pm, workspaceId, seats, store, denied, advance, tick, runs, steps, inbox, pauseCards,
    configure, current, write, read, enroll, change, create, draft, approve, approved, assign, dispatch, start, implement, review };
}

test('automation waits for a parent PM to finish planning children while unrelated requirements proceed', async t => {
  const f = fixture(t);
  f.configure();
  const root = f.approved();
  const planner = await f.start('pm');
  const { taskIds } = f.change(planner.actor, 'plan_apply', root.id, {
    designId: root.designId, mode: 'READY', reason: 'One planned delivery',
    tasks: [{ ref: 'one', title: '[Test] Delivery: implement -> AC1 covered', description: 'Deliver the fixture', criteria: ['AC1'], dependencies: [] }],
  });
  const child = taskIds.one;
  const other = f.approved();
  await f.tick();
  assert.equal(f.runs().filter(run => run.issueId === other.id && run.kind === 'pm').length, 1);
  assert.deepEqual(f.runs().filter(run => run.issueId === child), []);
  f.assign(planner.actor, child);
  f.change(planner.actor, 'qa_configure', child, { actorId: f.seats.qa.actorId, harness: f.seats.qa.harness });
  await f.tick();
  assert.deepEqual(f.runs().filter(run => run.issueId === child), []);
  assert.equal((await planner.finish()).state, 'SUCCEEDED');
  await f.tick();
  assert.deepEqual(f.runs().filter(run => run.issueId === child).map(run => run.kind), ['implementation']);
  f.advance(automationSweepMs);
  await f.tick();
  assert.equal(f.runs().filter(run => run.issueId === root.id && run.kind === 'pm').length, 1);
});

test('existing approved issues wait for the owner to hand them over', async t => {
  const f = fixture(t);
  const issue = f.approved();
  f.configure();
  await f.tick();
  assert.deepEqual(f.steps(), []);
  assert.deepEqual(f.runs(), []);
  const { ended } = f.change(f.owner, 'automation_resume', issue.id);
  assert.equal(ended, 0);
  await f.tick();
  const [run] = f.runs();
  const [step] = f.steps();
  assert.equal(run?.kind, 'pm');
  assert.equal(run.automation, true);
  assert.equal(step?.id, `${issue.id}:${issue.version + 1}:pm`);
  const event = f.store.db.prepare("SELECT data FROM events WHERE operation = 'automation_step' AND target_id = ?").get(issue.id) as { data: string };
  const trigger = f.store.db.prepare("SELECT sequence, operation, actor_id AS actorId FROM events WHERE operation = 'automation_resume' AND target_id = ?").get(issue.id);
  const { seat, harness, model, effort, runId, enabledBy, enabledAt, trigger: recorded } = JSON.parse(event.data);
  assert.deepEqual(recorded, trigger);
  assert.deepEqual({ seat, harness, model, effort, runId, enabledBy }, {
    seat: 'pm', harness: f.seats.pm.harness, model: f.seats.pm.model, effort: f.seats.pm.effort, runId: run.id, enabledBy: f.owner.id,
  });
  assert.ok(Number.isFinite(Date.parse(enabledAt)));
});

test('automation drives design, assignment, initial review, independent QA rework and final review up to owner acceptance', async t => {
  const f = fixture(t);
  const { profile } = f.write(f.owner, 'check_profile_create', {
    name: 'Exact-content fixture', command: process.execPath, timeoutMs: 5000, criteria: ['AC1'],
    args: ['-e', 'require("node:assert/strict").equal(require("node:fs").readFileSync("artifact.txt","utf8"),"delivered")'],
  });
  f.configure();
  const issue = f.create();
  const designer = await f.start('lead');
  f.draft(designer.actor, issue.id);
  assert.equal((await designer.finish()).state, 'SUCCEEDED');
  await f.tick();
  assert.equal(f.runs().length, 1);
  assert.ok(f.inbox().some(entry => entry.kind === 'DESIGN_REVIEW'));
  f.approve(issue.id);
  const planner = await f.start('pm');
  f.assign(planner.actor, issue.id);
  f.change(planner.actor, 'qa_configure', issue.id, { actorId: f.seats.qa.actorId, harness: f.seats.qa.harness, checkProfileIds: [profile.id] });
  assert.equal((await planner.finish()).state, 'SUCCEEDED');

  await f.implement(issue.id, 'incomplete');
  await f.review(issue.id, 'PRE_QA', 'FAIL');
  await f.implement(issue.id, 'still wrong', 'incomplete');
  await f.review(issue.id, 'PRE_QA', 'PASS');

  const audit = async (verdict: 'PASS' | 'FAIL') => {
    const session = await f.start('qa');
    assert.equal(session.actor.principalId, f.seats.qa.actorId);
    assert.deepEqual(session.context.seat, { model: f.seats.qa.model, effort: f.seats.qa.effort });
    const { check } = f.change(session.actor, 'qa_check_run', issue.id, { profileId: profile.id, criteria: ['AC1'] });
    await f.tick();
    await until(() => !['QUEUED', 'RUNNING'].includes(f.store.get<CheckRun>('check', check.id).state));
    assert.equal(f.store.get<CheckRun>('check', check.id).state, verdict === 'PASS' ? 'PASSED' : 'FAILED');
    f.change(session.actor, 'qa_report_submit', issue.id, {
      candidateId: f.current(issue.id).candidate!.id, verdict, summary: `Independent content check: ${verdict}`,
      findings: verdict === 'PASS' ? [] : [{ criterionId: 'AC1', severity: 'MAJOR', expected: 'delivered', actual: 'still wrong', reproduce: 'Read artifact.txt' }],
      results: [{ criterionId: 'AC1', result: verdict, evidenceIds: [check.id], reason: 'Captured the exact-content check' }],
    });
    assert.equal((await session.finish()).state, 'SUCCEEDED');
  };
  await audit('FAIL');
  assert.equal(f.current(issue.id).state, 'QA_REJECTED');
  await f.implement(issue.id, 'delivered', 'still wrong');
  await f.review(issue.id, 'PRE_QA', 'PASS');
  await audit('PASS');
  await f.review(issue.id, 'FINAL', 'PASS');
  assert.equal(f.current(issue.id).state, 'USER_ACCEPTANCE');
  assert.ok(f.inbox().some(entry => entry.kind === 'DELIVERY_ACCEPTANCE'));
  await f.tick();
  f.advance(automationSweepMs);
  await f.tick();
  assert.equal(f.runs().length, 11);
  assert.ok(f.runs().every(run => run.automation === true && run.state === 'SUCCEEDED'));
  assert.deepEqual(f.pauseCards(), []);
  const steps = f.steps();
  assert.equal(steps.length, 9);
  assert.equal(new Set(steps.map(step => step.id)).size, steps.length);
  assert.deepEqual(steps.filter(step => step.operation === 'work_dispatch').map(step => step.start), ['workspace', 'candidate', 'candidate']);
  const events = f.store.db.prepare("SELECT data FROM events WHERE operation = 'automation_step' ORDER BY sequence").all() as { data: string }[];
  assert.equal(events.length, steps.length);
  for (const [index, step] of steps.entries()) {
    const { stepKey, runId, trigger, seat, harness, model, effort } = JSON.parse(events[index]!.data);
    assert.deepEqual({ stepKey, runId, trigger, seat, harness, model, effort }, {
      stepKey: step.id, runId: step.runId, trigger: step.trigger, seat: step.seat,
      harness: f.seats[step.seat].harness, model: f.seats[step.seat].model, effort: f.seats[step.seat].effort,
    });
    assert.ok(trigger?.sequence > 0);
  }
});

test('the rework limit pauses the issue until the owner resumes it', async t => {
  const f = fixture(t);
  f.configure(true, { reworkRounds: 1 });
  const issue = f.approved();
  f.assign(f.pm, issue.id);
  await f.implement(issue.id, 'first');
  await f.review(issue.id, 'PRE_QA', 'FAIL');
  await f.implement(issue.id, 'second', 'first');
  await f.review(issue.id, 'PRE_QA', 'FAIL');
  await f.tick();
  await f.tick();
  assert.equal(f.runs().length, 4);
  const cards = f.pauseCards();
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card?.issueId, issue.id);
  assert.equal(card.target.issueVersion, f.current(issue.id).version);
  assert.equal(card.nextAction, 'automation_resume');
  assert.equal(card.blocking, true);
  assert.deepEqual(card.blockers, ['REWORK_LIMIT']);
  assert.deepEqual(card.automation, { reason: 'REWORK_LIMIT', detail: { rounds: 1, limit: 1 } });
  const { pauseId } = card.target;
  assert.ok(pauseId);
  const audit = f.store.db.prepare("SELECT sequence, at FROM events WHERE operation = 'automation_paused' AND json_extract(data, '$.pauseId') = ?")
    .get(pauseId) as { sequence: number; at: string };
  assert.equal(card.pendingSequence, audit.sequence);
  assert.equal(card.pendingSince, audit.at);
  assert.equal(f.change(f.owner, 'automation_resume', issue.id).ended, 1);
  assert.deepEqual(f.pauseCards(), []);
  await f.tick();
  assert.equal(f.runs().length, 5);
  assert.equal(f.runs().at(-1)?.base?.kind, 'candidate');
});

test('the daily limit counts automated runs and clears after the rolling window', async t => {
  const f = fixture(t);
  f.configure(true, { dailyRuns: 1 });
  const issue = f.approved();
  const planner = await f.start('pm');
  f.assign(planner.actor, issue.id);
  assert.equal((await planner.finish()).state, 'SUCCEEDED');
  await f.tick();
  await f.tick();
  assert.equal(f.runs().length, 1);
  const [card, ...others] = f.pauseCards();
  assert.equal(others.length, 0);
  assert.equal(card?.issueId, '');
  assert.equal(card.nextAction, 'automation_update');
  assert.deepEqual(card.automation, { reason: 'DAILY_LIMIT', detail: { limit: 1 } });
  f.advance(automationWindowMs + 1);
  await f.tick();
  assert.equal(f.runs().length, 2);
  assert.equal(f.runs()[1]?.kind, 'implementation');
  assert.notEqual(f.pauseCards()[0]?.target.pauseId, card.target.pauseId);
  assert.ok(!activePauses(f.store, f.workspaceId).some(pause => pause.id === card.target.pauseId));
});

test('workspace seat problems share one inbox card while each pause recovers independently', async t => {
  const f = fixture(t);
  const seats = { worker: null, qa: null, lead: null, pm: null };
  f.write(f.owner, 'automation_update', { expectedVersion: 0, enabled: true, seats, limits: { dailyRuns: 30, reworkRounds: 2 } });
  await f.tick();
  const pauses = activePauses(f.store, f.workspaceId);
  assert.equal(pauses.length, 4);
  assert.equal(f.pauseCards().length, 1);
  assert.deepEqual(f.pauseCards()[0]?.automation, { reason: 'SEAT_UNAVAILABLE', detail: { seats: pauses.map(p => p.detail) } });
  f.write(f.owner, 'automation_update', { expectedVersion: 1, enabled: true, seats: { ...f.seats, qa: null }, limits: { dailyRuns: 30, reworkRounds: 2 } });
  f.advance(automationSweepMs);
  await f.tick();
  assert.deepEqual(activePauses(f.store, f.workspaceId), pauses.filter(p => p.detail.role === 'qa'));
  assert.deepEqual(f.pauseCards()[0]?.automation, { reason: 'SEAT_UNAVAILABLE', detail: { role: 'qa', problems: ['SEAT_MISSING'] } });
  f.configure(false);
  assert.deepEqual(f.pauseCards(), []);
});

test('an uncertain run retains only the existing reconciliation card', async t => {
  const f = fixture(t);
  f.configure();
  const issue = f.approved();
  f.assign(f.pm, issue.id);
  const session = await f.start('implementation');
  assert.equal((await session.finish({ outcome: 'uncertain', errorCode: 'CONTROLLED_DISCONNECT' })).state, 'UNCERTAIN');
  await f.tick();
  assert.equal(f.runs().length, 1);
  assert.deepEqual(f.pauseCards(), []);
  const cards = f.inbox().filter(entry => entry.kind === 'RUN_RECONCILE');
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.target.runId, session.run.id);
});

test('a lead seat waits for its selected harness verification to recover', async t => {
  const f = fixture(t);
  f.configure();
  const issue = f.approved();
  f.assign(f.pm, issue.id);
  await f.implement(issue.id, 'delivered');
  assert.equal(f.current(issue.id).state, 'LEAD_REVIEW');
  f.denied.add(`${f.seats.lead.harness}-lead`);
  await f.tick();
  await f.tick();
  assert.equal(f.runs().length, 1);
  const cards = f.pauseCards();
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0]?.automation, { reason: 'SEAT_UNAVAILABLE', detail: { role: 'lead', problems: ['HARNESS_NOT_VERIFIED'] } });
  assert.equal(cards[0]?.issueId, '');
  f.denied.clear();
  f.advance(automationSweepMs);
  await f.tick();
  assert.deepEqual(f.pauseCards(), []);
  assert.equal(f.runs().length, 2);
  assert.equal(f.runs()[1]?.kind, 'lead');
  assert.equal(f.runs()[1]?.harness, f.seats.lead.harness);
});

test('a PM message alone pauses the issue and one new PM run can start after resume', async t => {
  const f = fixture(t);
  f.configure();
  const issue = f.approved();
  const planner = await f.start('pm');
  f.write(planner.actor, 'message_send', { issueId: issue.id, kind: 'QUESTION', recipient: { kind: 'owner' }, body: 'How should this fixture be assigned?' });
  assert.equal((await planner.finish()).state, 'SUCCEEDED');
  await f.tick();
  f.advance(automationSweepMs);
  await f.tick();
  assert.equal(f.runs().length, 1);
  assert.deepEqual(f.pauseCards().map(card => card.automation), [{ reason: 'NO_PROGRESS', detail: { runId: planner.run.id, kind: 'pm' } }]);
  assert.equal(f.change(f.owner, 'automation_resume', issue.id).ended, 1);
  const retry = await f.start('pm');
  assert.notEqual(retry.run.id, planner.run.id);
  assert.equal(f.runs().length, 2);
  assert.deepEqual(f.pauseCards(), []);
});

test('a failed automated implementation pauses on its failure code', async t => {
  const f = fixture(t);
  f.configure();
  const issue = f.approved();
  f.assign(f.pm, issue.id);
  const session = await f.start('implementation');
  assert.equal((await session.finish({ outcome: 'failed', errorCode: 'FIXTURE_FAILED' })).state, 'FAILED');
  await f.tick();
  assert.equal(f.runs().length, 1);
  assert.deepEqual(f.pauseCards().map(card => card.automation), [{
    reason: 'RUN_FAILED', detail: { runId: session.run.id, kind: 'implementation', errorCode: 'FIXTURE_FAILED' },
  }]);
});

test('owner-controlled automation off and issue hold do not create pause cards', async t => {
  const f = fixture(t);
  f.configure();
  const issue = f.approved();
  const planner = await f.start('pm');
  f.configure(false);
  assert.throws(() => f.change(f.owner, 'automation_resume', issue.id), { code: 'AUTOMATION_OFF' });
  f.assign(planner.actor, issue.id);
  assert.equal((await planner.finish()).state, 'SUCCEEDED');
  await f.tick();
  assert.equal(f.runs().length, 1);
  assert.deepEqual(f.pauseCards(), []);

  f.configure();
  const held = f.approved();
  f.assign(f.pm, held.id);
  f.change(f.owner, 'issue_transition', held.id, { action: 'hold', reason: 'Owner pauses the fixture' });
  await f.tick();
  assert.equal(f.current(held.id).state, 'ON_HOLD');
  assert.equal(f.runs().length, 1);
  assert.deepEqual(f.pauseCards(), []);
});

test('the automation identity cannot change assignments, appear as a role recipient or occupy a seat', t => {
  const f = fixture(t);
  const actor = automationActor(f.store, f.workspaceId);
  assert.equal(automationActor(f.store, f.workspaceId).id, actor.id);
  assert.deepEqual(f.store.db.prepare('SELECT actor_id FROM credentials WHERE actor_id = ?').all(actor.id), []);
  const issue = f.approved();
  assert.throws(() => f.assign(actor, issue.id), { code: 'ROLE_DENIED' });
  assert.ok(!f.read<{ agents: Actor[] }>(f.owner, 'agent_list').agents.some(agent => agent.id === actor.id));
  const { message } = f.write(f.lead, 'message_send', {
    issueId: issue.id, kind: 'QUESTION', recipient: { kind: 'role', role: 'pm' }, body: 'Who will implement the fixture?',
  });
  assert.deepEqual(message.recipient, { kind: 'actor', actorId: f.pm.id, role: 'pm' });
  assert.throws(() => f.write(f.owner, 'automation_update', {
    expectedVersion: 0, enabled: true, seats: { ...f.seats, pm: { ...f.seats.pm, actorId: actor.id } },
    limits: { dailyRuns: 30, reworkRounds: 2 },
  }), { code: 'SEAT_ACTOR_INVALID' });
});

test('manual implementation launches use the seat profile only for its matching agent and harness', async t => {
  const f = fixture(t);
  f.configure(false);
  const issue = f.approved();
  f.assign(f.pm, issue.id);
  f.dispatch(f.pm, issue.id);
  const session = await f.start('implementation', false);
  assert.deepEqual(session.context.seat, { model: f.seats.worker.model, effort: f.seats.worker.effort });
  await session.finish({ outcome: 'failed', errorCode: 'FIXTURE_FINISHED' });

  const other = f.enroll('worker');
  const otherIssue = f.approved();
  f.assign(f.pm, otherIssue.id, other);
  f.dispatch(f.pm, otherIssue.id);
  const unmatched = await f.start('implementation', false);
  assert.equal(unmatched.context.seat, undefined);
  await unmatched.finish({ outcome: 'failed', errorCode: 'FIXTURE_FINISHED' });
});
