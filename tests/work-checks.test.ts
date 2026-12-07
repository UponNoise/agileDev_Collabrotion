import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AdapterContext, AdapterResult, ExecutionAdapter, NativeAdapter } from '../src/adapters.js';
import { Actor, CheckProfile, CheckRun, Issue, Run, WorkCheckRun } from '../src/contracts.js';
import { Coordinator } from '../src/runner.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { issueView } from '../src/web-views.js';
import { executeFixture } from './fixtures.js';

async function waitFor<T>(read: () => T | undefined) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('Expected fixture state did not arrive');
    await new Promise(done => setTimeout(done,20));
  }
}

class ControlledAdapter implements ExecutionAdapter {
  contexts: AdapterContext[] = [];
  finish = new Map<string,(result: AdapterResult) => void>();
  async start(context: AdapterContext) {
    context.onProvider(`fixture-${randomUUID()}`);
    this.contexts.push(context);
    return {
      result: new Promise<AdapterResult>(done => this.finish.set(context.cwd,done)),
      interrupt: async () => { this.finish.get(context.cwd)?.({ outcome: 'cancelled' }); return true; },
    };
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'agiledev-work-check-'));
  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const human = store.bootstrap().actor;
  const adapter = new ControlledAdapter();
  const options = { endpoint: 'http://127.0.0.1:9', directory: join(root,'runs'), bridgeScript: resolve('dist/cli.js'), adapter };
  const coordinator = new Coordinator(store,options);
  t.after(async () => {
    await coordinator.close();
    store.close();
    rmSync(root,{ recursive: true,force: true });
  });
  const execute = (actor: Actor, operation: string, input: object) => executeFixture(flow,actor,operation,input) as any;
  const register = (name: string, prefix: string) => {
    const source = join(root,name);
    mkdirSync(source);
    writeFileSync(join(source,'source.txt'),'original');
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = root;
    try { return execute(human,'workspace_register',{ root: source, name, prefix, idempotencyKey: randomUUID() }).workspace; }
    finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    }
  };
  const { id: workspaceId } = register('Work check fixture','WC');
  const edit = (operation: string, input: object, actor = human) => execute(actor,operation,{ workspaceId, idempotencyKey: randomUUID(), ...input });
  const { issue } = edit('issue_create',{ title: 'Work check fixture', description: 'Deliver fixture source', criteria: ['FILE'] }) as { issue: Issue };
  const target = { workspaceId, issueId: issue.id };
  const current = () => store.get<Issue>('issue',issue.id);
  const change = (operation: string, input: object = {}, actor = human) => edit(operation,{ issueId: issue.id, expectedVersion: current().version, ...input },actor);
  const enroll = (role: Actor['role']) => edit('actor_enroll',{ role, name: `Fixture ${role}` }).actor as Actor;
  const worker = enroll('worker');
  const { issue: { designId } } = change('design_set',{ content: 'Deliver fixture source and verify the expected content', criteria: ['FILE'] });
  change('design_submit');
  change('design_decide',{ designId, decision: 'APPROVED', reason: 'Automated fixture approval' });
  change('issue_assign',{ actorId: worker.id, harness: 'codex' });
  const dispatch = () => change('work_dispatch',{ designId, scopeRevision: current().scopeRevision }).run as Run;
  const profile = (name: string, args: string[], profileWorkspaceId = workspaceId) => edit('check_profile_create',{
    workspaceId: profileWorkspaceId, name, command: process.execPath, args, criteria: ['FILE'], timeoutMs: 60000,
  }).profile as CheckProfile;
  const context = async (index = 0) => {
    const ctx = await waitFor(() => adapter.contexts[index]);
    const actor = store.authenticate(ctx.token);
    return { ...ctx, actor, run: () => store.get<Run>('run',actor.runId!) };
  };
  const start = async () => { dispatch(); await coordinator.start(); return context(); };
  const brief = (actor: Actor) => execute(actor,'issue_get',target);
  const queue = (actor: Actor, profileId: string, overrides: object = {}) => change('work_check_run',{
    profileId, fence: current().fence, ...overrides,
  },actor) as { check: WorkCheckRun; issue: Issue };
  const get = (actor: Actor, checkId: string) => execute(actor,'work_check_get',{ workspaceId, checkId }).check as WorkCheckRun;
  const settled = (actor: Actor, checkId: string) => waitFor(() => {
    const check = get(actor,checkId);
    return ['PASSED','FAILED','UNCERTAIN'].includes(check.state) ? check : undefined;
  });
  const submit = (actor: Actor) => change('work_submit',{ fence: current().fence, summary: 'Fixture delivery', files: ['source.txt'] },actor);
  const interrupt = (run: Run) => edit('run_interrupt',{ runId: run.id, expectedVersion: run.version, reason: 'Interrupt fixture run' });
  return { root, store, human, worker, adapter, options, workspaceId, target, register, execute, edit, current, change, enroll, dispatch, profile, context, start, brief, queue, get, settled, submit, interrupt };
}

test('managed work checks capture passing and failing commands without changing the issue version', async t => {
  const f = fixture(t);
  const passing = f.profile('Passing check',['-e',"console.log('ok')"]);
  const failing = f.profile('Failing check',['-e','process.exit(3)']);
  const worker = await f.start();
  const { version, fence } = f.current();
  const action = (operation: string) => f.brief(worker.actor).nextActions.find((action: any) => action.operation === operation)?.args;
  assert.deepEqual(action('work_check_run'),{ ...f.target, expectedVersion: version, fence, profileId: passing.id });
  const queued = f.queue(worker.actor,passing.id);
  assert.equal(queued.issue.version,version);
  assert.equal(queued.check.state,'QUEUED');
  assert.deepEqual(action('work_check_get'),{ workspaceId: f.workspaceId, checkId: queued.check.id });
  assert.equal(action('work_check_run'),undefined);
  const passed = await f.settled(worker.actor,queued.check.id);
  assert.equal(passed.state,'PASSED');
  assert.equal(passed.exitCode,0);
  assert.match(passed.stdout!,/ok/);
  assert.deepEqual([passed.command,passed.args],[passing.command,passing.args]);
  assert.deepEqual(f.get(f.human,passed.id),passed);
  assert.ok(action('work_check_run'));
  const failed = await f.settled(worker.actor,f.queue(worker.actor,failing.id).check.id);
  assert.equal(failed.state,'FAILED');
  assert.equal(failed.exitCode,3);
  assert.equal(f.current().version,version);
  assert.equal(action('work_check_get').checkId,failed.id);
  const { events } = f.execute(f.human,'event_list',{ workspaceId: f.workspaceId });
  assert.ok(events.some((e: any) => e.operation === 'work_check_run' && e.data.checkId === passed.id && e.data.version === version));
  assert.ok(events.some((e: any) => e.operation === 'work_check_finished' && e.targetId === passed.id &&
    e.data.runId === worker.run().id && e.data.state === 'PASSED' && e.data.exitCode === 0));
  const stale = f.queue(worker.actor,passing.id).check;
  f.store.put('work_check',{ ...stale, profileHash: 'previous-profile-hash' },f.workspaceId);
  const refused = await f.settled(worker.actor,stale.id);
  assert.equal(refused.state,'FAILED');
  assert.equal(refused.errorCode,'CHECK_PROFILE_CHANGED');
  assert.equal(refused.pid,undefined);
});

test('work checks enforce the managed lease, workspace, single active check and per-run limit', async t => {
  const f = fixture(t);
  const profile = f.profile('Passing check',['-e',"console.log('ok')"]);
  const other = f.profile('Foreign check',['-e','process.exit(0)'],f.register('Other workspace','OTHER').id);
  const worker = await f.start();
  assert.throws(() => f.queue(worker.actor,other.id),{ code: 'SCOPE_DENIED' });
  assert.throws(() => f.queue(f.worker,profile.id,{ expectedVersion: 1 }),{ code: 'EXECUTION_BINDING_REQUIRED' });
  assert.throws(() => f.queue(worker.actor,profile.id,{ fence: f.current().fence + 1 }),{ code: 'STALE_FENCE' });
  const queued = f.queue(worker.actor,profile.id).check;
  assert.throws(() => f.queue(worker.actor,profile.id),{ code: 'CHECK_IN_PROGRESS', details: { checkId: queued.id } });
  assert.throws(() => f.submit(worker.actor),{ code: 'CHECK_IN_PROGRESS' });
  const passed = await f.settled(worker.actor,queued.id);
  for (let count = 1; count < 50; count++) f.store.put('work_check',{ ...passed, id: randomUUID() },f.workspaceId);
  assert.throws(() => f.queue(worker.actor,profile.id),{ code: 'CHECK_LIMIT' });
  f.interrupt(worker.run());
  await waitFor(() => worker.run().state === 'CANCELLED' ? true : undefined);
  f.dispatch();
  const replacement = await f.context(1);
  assert.throws(() => f.get(replacement.actor,queued.id),{ code: 'SCOPE_DENIED', message: 'Check belongs to another execution' });
});

test('a running check uses the execution root and blocks submission until it settles', async t => {
  const f = fixture(t);
  const profile = f.profile('Wait for fixture release',['-e',`
    const { existsSync, readFileSync } = require('node:fs');
    const timer = setInterval(() => {
      if (!existsSync('release.txt')) return;
      clearInterval(timer);
      if (process.env.AGILEDEV_TOKEN || readFileSync('source.txt','utf8') !== 'delivered') process.exit(4);
    }, 20);
  `]);
  const worker = await f.start();
  writeFileSync(join(worker.cwd,'source.txt'),'delivered');
  const { check } = f.queue(worker.actor,profile.id);
  await waitFor(() => f.get(worker.actor,check.id).state === 'RUNNING' ? true : undefined);
  assert.throws(() => f.queue(worker.actor,profile.id),{ code: 'CHECK_IN_PROGRESS' });
  assert.throws(() => f.submit(worker.actor),{ code: 'CHECK_IN_PROGRESS', details: { checkId: check.id } });
  writeFileSync(join(worker.cwd,'release.txt'),'go');
  assert.equal((await f.settled(worker.actor,check.id)).state,'PASSED');
  assert.equal(f.submit(worker.actor).issue.stage,'PRE_QA');
});

test('independent QA and the web issue view exclude work checks from evidence', async t => {
  const f = fixture(t);
  const passing = f.profile('Worker check',['-e',"console.log('ok')"]);
  const independent = f.profile('Independent check',['.qa/check.mjs']);
  const reviewer = f.enroll('lead');
  const qaPrincipal = f.enroll('qa');
  f.change('qa_configure',{ actorId: qaPrincipal.id, harness: 'dsh', checkProfileIds: [independent.id] });
  const worker = await f.start();
  const workCheck = await f.settled(worker.actor,f.queue(worker.actor,passing.id).check.id);
  assert.equal(workCheck.state,'PASSED');
  const { issue: { candidate } } = f.submit(worker.actor);
  f.adapter.finish.get(worker.cwd)!({ outcome: 'succeeded' });
  await waitFor(() => worker.run().state === 'SUCCEEDED' ? true : undefined);
  f.change('review_submit',{ candidateId: candidate.id, verdict: 'PASS', reason: 'Independent fixture lead review' },reviewer);
  const qa = await f.context(1);
  assert.throws(() => f.queue(qa.actor,passing.id),{ code: 'ROLE_DENIED' });
  assert.throws(() => f.get(qa.actor,workCheck.id),{ code: 'ROLE_DENIED' });
  f.store.put('work_check',{ ...workCheck, id: randomUUID(), runId: qa.run().id, state: 'UNCERTAIN' },f.workspaceId);
  const brief = f.brief(qa.actor);
  assert.ok(!brief.blockers.some((blocker: any) => blocker.code === 'CHECKS_PENDING'));
  assert.ok(brief.nextActions.some((action: any) => action.operation === 'qa_report_submit'));
  assert.doesNotMatch(JSON.stringify(brief),new RegExp(workCheck.id));
  const report = (checkId: string) => f.change('qa_report_submit',{
    candidateId: candidate.id, verdict: 'PASS', summary: 'Independent fixture check', findings: [],
    results: [{ criterionId: 'FILE', result: 'PASS', evidenceIds: [checkId], reason: 'File content verified' }],
  },qa.actor);
  assert.throws(() => report(workCheck.id),{ code: 'NOT_FOUND', message: 'check not found' });
  mkdirSync(join(qa.cwd,'.qa'));
  writeFileSync(join(qa.cwd,'.qa/check.mjs'),"import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; assert.equal(readFileSync('source.txt','utf8'),'original');");
  const { check } = f.change('qa_check_run',{ profileId: independent.id, criteria: ['FILE'], testFiles: ['.qa/check.mjs'] },qa.actor);
  const qaCheck = await waitFor(() => {
    const record = f.store.get<CheckRun>('check',check.id);
    return ['PASSED','FAILED','UNCERTAIN'].includes(record.state) ? record : undefined;
  });
  assert.equal(qaCheck.state,'PASSED');
  assert.deepEqual(report(qaCheck.id).report.results[0].evidenceIds,[qaCheck.id]);
  const view = issueView(f.store,f.current(),{ after: 0, limit: 100 });
  assert.deepEqual(view.checks.map(check => check.id),[qaCheck.id]);
  assert.ok(!view.evidence.some(evidence => evidence.id === workCheck.id));
});

test('interrupting implementation stops its running check and confirms cancellation', async t => {
  const f = fixture(t);
  const profile = f.profile('Long check',['-e','setTimeout(()=>{},60000)']);
  const worker = await f.start();
  const { check } = f.queue(worker.actor,profile.id);
  const pid = await waitFor(() => f.get(worker.actor,check.id).pid);
  f.interrupt(worker.run());
  try {
    const stopped = await waitFor(() => {
      const run = worker.run();
      return ['CANCELLED','UNCERTAIN'].includes(run.state) ? run : undefined;
    });
    assert.equal(stopped.state,'CANCELLED',stopped.errorCode);
    assert.equal(f.get(f.human,check.id).state,'FAILED');
    assert.throws(() => process.kill(pid,0),{ code: 'ESRCH' });
  } finally {
    if (f.get(f.human,check.id).state === 'UNCERTAIN') {
      try { process.kill(pid,'SIGKILL'); }
      catch (error: any) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});

test('coordinator recovery marks work checks uncertain and reconciliation verifies recorded PIDs', async t => {
  const f = fixture(t);
  const profile = f.profile('Fixture check',['-e','process.exit(0)']);
  const worker = await f.start();
  const { check } = f.queue(worker.actor,profile.id);
  f.store.put('work_check',{ ...check, state: 'RUNNING', pid: process.pid },f.workspaceId);
  const recovery = new Coordinator(f.store,f.options);
  recovery.recover();
  try {
    assert.equal(worker.run().state,'UNCERTAIN');
    assert.equal(f.get(f.human,check.id).state,'UNCERTAIN');
    assert.equal(f.get(f.human,check.id).errorCode,'CHECK_COORDINATOR_LOST');
    const reconcile = () => f.edit('run_reconcile',{
      runId: worker.run().id, expectedVersion: worker.run().version, confirmStopped: true, reason: 'Fixture process status verified',
    });
    assert.throws(reconcile,{ code: 'RUN_STILL_LIVE' });
    f.store.put('work_check',{ ...f.get(f.human,check.id), pid: undefined },f.workspaceId);
    f.adapter.finish.get(worker.cwd)!({ outcome: 'cancelled' });
    assert.equal(reconcile().run.state,'CANCELLED');
    const reconciled = f.get(f.human,check.id);
    assert.equal(reconciled.state,'FAILED');
    assert.equal(reconciled.errorCode,'EXTERNAL_STOP_CONFIRMED');
    assert.ok(reconciled.finishedAt);
  } finally { await recovery.close(); }
});

test('the worker prompt lists the first twenty approved workspace profiles in creation order', async t => {
  const f = fixture(t);
  const other = f.profile('Other workspace check',['-e','process.exit(0)'],f.register('Other workspace','OTHER').id);
  const profiles = Array.from({ length: 21 },(_, index) => f.profile(`Check ${index}`,['-e','process.exit(0)']));
  const worker = await f.start();
  const paragraphs = worker.prompt.split('\n\n');
  const prompt = paragraphs[paragraphs.findIndex(p => p.startsWith('The coordinator has claimed your lease.')) + 1]!;
  const [heading,...entries] = prompt.split('\n');
  assert.match(heading!,/^Builds and tests: call work_check_run .*poll work_check_get/);
  assert.deepEqual(entries,profiles.slice(0,20).map(p => `${p.id}: ${p.name}: ${p.command} ${p.args.join(' ')}`));
  assert.ok(!worker.prompt.includes(other.id));
});

test('the worker prompt says when there are no approved profiles', async t => {
  const f = fixture(t);
  const worker = await f.start();
  assert.match(worker.prompt,/The coordinator has claimed your lease\.[^\n]+\n\nNo check profiles are approved in this workspace\. If you need a build or test run, ask the PM through message_send\./);
  assert.ok(!f.brief(worker.actor).nextActions.some((action: any) => action.operation === 'work_check_run'));
});

test('Claude Code launch arguments keep the AgileDev allow-list without Bash', async t => {
  const f = fixture(t);
  const script = join(f.root,'fake-claude.cjs');
  const argv = join(f.root,'argv.json');
  writeFileSync(script,"require('node:fs').writeFileSync(process.argv[2],JSON.stringify(process.argv.slice(3))); process.stdin.resume();");
  const adapter = new NativeAdapter(() => [{ id: 'claude-code', command: process.execPath, args: [script,argv] }]);
  const running = await adapter.start({
    harness: 'claude-code', cwd: f.root, directory: f.root, prompt: 'Fixture implementation', endpoint: f.options.endpoint,
    token: 'fixture-token', bridgeScript: f.options.bridgeScript, onPid() {}, onProvider() {}, onOutput() {},
  });
  try {
    await running.result;
    assert.ok(existsSync(argv));
    const args = JSON.parse(readFileSync(argv,'utf8')) as string[];
    const index = args.indexOf('--allowedTools');
    assert.ok(index >= 0);
    assert.equal(args[index + 1],'mcp__agiledev__*');
    assert.ok(args.every(arg => !arg.includes('Bash')));
  } finally { await running.interrupt(); }
});
