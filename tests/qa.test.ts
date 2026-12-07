import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Store, canonical } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { Actor, CheckRun, Issue, QaReport, Run, Snapshot } from '../src/contracts.js';
import { Coordinator } from '../src/runner.js';
import { AdapterContext, AdapterResult, ExecutionAdapter } from '../src/adapters.js';
import { createServer } from '../src/http.js';
import { LocalClient } from '../src/client.js';
import { GitHubProvider } from '../src/git.js';
import { GitVerifier } from '../src/git-verifier.js';
import { GitSubmission } from '../src/contracts.js';
import { applyFixturePlan, executeFixture } from './fixtures.js';
import { roleInstructions } from '../src/agent-profiles.js';

async function until(check: () => boolean, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!check()) { if (Date.now() > deadline) throw new Error('Expected state did not arrive'); await new Promise(done => setTimeout(done,20)); }
}
class ProviderDouble implements ExecutionAdapter {
  contexts: AdapterContext[] = [];
  finish = new Map<string,(result: AdapterResult) => void>();
  async start(context: AdapterContext) {
    this.contexts.push(context); context.onProvider(`test-session-${randomUUID()}`);
    return { result: new Promise<AdapterResult>(done => this.finish.set(context.cwd,done)), interrupt: async () => { this.finish.get(context.cwd)?.({ outcome: 'cancelled' }); return true; } };
  }
}
async function fixture(mode: 'artifact' | 'git' = 'artifact', provisionDependencies = false) {
  const root = mkdtempSync(join(tmpdir(),'agiledev-qa-')); const source = join(root,'source'); mkdirSync(source);
  const dependencies = provisionDependencies ? join(root, 'owner-dependencies') : undefined;
  if (dependencies) {
    mkdirSync(join(dependencies, 'fixture-dependency'), { recursive: true });
    writeFileSync(join(dependencies, 'fixture-dependency', 'package.json'), JSON.stringify({ type: 'commonjs', main: 'index.js' }));
    writeFileSync(join(dependencies, 'fixture-dependency', 'index.js'), 'module.exports = "installed by owner";');
  }
  writeFileSync(join(source,'source.txt'),'original'); writeFileSync(join(source,'contract.txt'),'preserve this independent file');
  const git = (...args: string[]) => execFileSync('git',args,{ cwd: source, windowsHide: true, stdio: 'ignore' });
  git('init'); git('add','.'); git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null','commit','-m','fixture');
  const store = new Store(join(root,'workflow.sqlite')); const flow = new Workflow(store); const human = store.bootstrap().actor;
  const call = (actor: Actor,op: string,input: object) => executeFixture(flow,actor,op,{ idempotencyKey: randomUUID(), ...input }) as any;
  const workspace = call(human,'workspace_register',{ root: source, name: 'Independent QA fixture',prefix: 'QA' }).workspace;
  if (mode === 'git') { git('remote','add','origin','https://github.com/fixture/delivery.git'); call(human,'workspace_git_bind',{ workspaceId: workspace.id }); }
  const run = (op: string,input: object) => call(human,op,{ workspaceId: workspace.id,...input });
  const current = (id: string) => store.get<Issue>('issue',id);
  const change = (op: string,id: string,input: object = {},actor = human) => call(actor,op,{ workspaceId: workspace.id,issueId: id,expectedVersion: current(id).version,...(op === 'grant_create' ? { scopeHash: (flow.execute(human,'issue_get',{ workspaceId: workspace.id,issueId: id }) as any).authorizationScopeHash } : {}),...input });
  const parent = run('issue_create',{ title: 'QA pipeline',description: 'Deliver exact content',criteria: ['FILE'],artifactMode: mode,artifactReason: mode === 'artifact' ? 'Disposable test of non-code artifact delivery' : undefined }).issue;
  change('design_set',parent.id,{ content: 'source.txt must contain delivered. Preserve contract.txt. Test the actual delivered source.',criteria: ['FILE'] });
  change('design_submit',parent.id); change('design_decide',parent.id,{ designId: current(parent.id).designId,decision: 'APPROVED',reason: 'Automated test fixture approval only' });
  const issue = run('issue_create',{ parentId: parent.id,expectedParentVersion: current(parent.id).version,title: '[Test] Content: deliver exact output -> verified artifact',description: 'source.txt must be exactly delivered',criteria: ['FILE'] }).issue;
  const worker = run('actor_enroll',{ role: 'worker',name: 'Worker' }).actor;
  const lead = run('actor_enroll',{ role: 'lead',name: 'Lead' }).actor;
  const qa = run('actor_enroll',{ role: 'qa',name: 'Independent QA' }).actor;
  const profile = run('check_profile_create',{ name: 'Independent Node check',command: process.execPath,args: ['.qa/check.mjs'],criteria: ['FILE'],timeoutMs: 5000 }).profile;
  change('issue_assign',issue.id,{ actorId: worker.id,harness: 'codex' }); change('qa_configure',issue.id,{ actorId: qa.id,harness: 'dsh',checkProfileIds: [profile.id] });
  applyFixturePlan(flow,human,parent.id);
  const dispatch = () => change('work_dispatch',issue.id,{ designId: current(parent.id).designId,scopeRevision: current(issue.id).scopeRevision }).run as Run;
  dispatch();
  const app = createServer(store); const endpoint = await app.listen({ host: '127.0.0.1',port: 0 }); const adapter = new ProviderDouble();
  const coordinator = new Coordinator(store,{ endpoint,directory: join(root,'runs'),bridgeScript: resolve('dist/cli.js'),adapter,executionDependencies: dependencies }); await coordinator.start();
  const context = async (index: number) => { await until(() => adapter.contexts.length > index); return adapter.contexts[index]!; };
  const complete = async (ctx: AdapterContext) => {
    const actor = store.authenticate(ctx.token); adapter.finish.get(ctx.cwd)!({ outcome: 'succeeded' });
    await until(() => ['SUCCEEDED','FAILED','CANCELLED','UNCERTAIN'].includes(store.get<Run>('run',actor.runId!).state));
    return store.get<Run>('run',actor.runId!);
  };
  const submit = async (ctx: AdapterContext,content: string) => {
    writeFileSync(join(ctx.cwd,'source.txt'),content); const i = current(issue.id);
    await new LocalClient(endpoint,ctx.token).command('work_submit',{ workspaceId: workspace.id,issueId: issue.id,expectedVersion: i.version,fence: i.fence,summary: 'Fixture delivery',files: ['source.txt'],idempotencyKey: randomUUID() });
    assert.equal((await complete(ctx)).state,'SUCCEEDED');
  };
  const initialReview = () => change('review_submit',issue.id,{ candidateId: current(issue.id).candidate!.id,verdict: 'PASS',reason: 'Initial fixture review' },lead);
  const check = async (ctx: AdapterContext,script?: string) => {
    mkdirSync(join(ctx.cwd,'.qa'),{ recursive: true });
    writeFileSync(join(ctx.cwd,'.qa/check.mjs'),script ?? `import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs'; assert.equal(process.env.AGILEDEV_TOKEN,undefined); assert.equal(readFileSync('source.txt','utf8'),'delivered'); console.log('independent exact-content check passed');`);
    const client = new LocalClient(endpoint,ctx.token);
    const result = await client.command('qa_check_run',{ workspaceId: workspace.id,issueId: issue.id,expectedVersion: current(issue.id).version,profileId: profile.id,criteria: ['FILE'],testFiles: ['.qa/check.mjs'],idempotencyKey: randomUUID() });
    await until(() => ['PASSED','FAILED','UNCERTAIN'].includes(store.get<CheckRun>('check',result.check.id).state));
    return (await client.command('qa_check_get',{ workspaceId: workspace.id,checkId: result.check.id })).check as CheckRun;
  };
  const report = (ctx: AdapterContext, checkId: string, verdict: QaReport['verdict'] = 'PASS', findings?: QaReport['findings']) => new LocalClient(endpoint,ctx.token).command('qa_report_submit',{ workspaceId: workspace.id,issueId: issue.id,expectedVersion: current(issue.id).version,candidateId: current(issue.id).candidate!.id,verdict,summary: 'Independent fixture result',results: [{ criterionId: 'FILE',result: verdict === 'BLOCKED' ? 'NOT_RUN' : verdict,evidenceIds: checkId ? [checkId] : [],reason: 'Observed exact-content behavior' }],findings: findings ?? (verdict === 'FAIL' ? [{ criterionId: 'FILE',severity: 'MAJOR',expected: 'source.txt contains delivered',actual: 'source.txt contains incorrect output',reproduce: 'Run the captured .qa/check.mjs command on this snapshot' }] : []),idempotencyKey: randomUUID() });
  const finalReview = () => change('review_submit',issue.id,{ candidateId: current(issue.id).candidate!.id,verdict: 'PASS',reason: 'Final requirement-fit fixture review' },lead);
  const delivery = (decision = 'ACCEPT',digest?: string) => change('delivery_decide',issue.id,{ candidateId: current(issue.id).candidate!.id,digest: digest ?? (flow.execute(human,'issue_get',{ workspaceId: workspace.id,issueId: issue.id }) as any).deliveryDigest,decision,reason: 'Automated test fixture decision, not real user delivery acceptance' });
  const close = async () => {
    await coordinator.close();
    await app.close();
    store.close();
    if (dependencies) for (const context of adapter.contexts) {
      const link = join(context.cwd, 'node_modules');
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
    }
    rmSync(root,{ recursive: true,force: true });
  };
  return { root,source,dependencies,workspace,issue,parent,store,flow,human,lead,qa,worker,adapter,coordinator,current,change,dispatch,context,complete,submit,initialReview,check,report,finalReview,delivery,close };
}

test('managed worktree and independent QA use owner dependencies and unlink them before retaining evidence', { timeout: 20000 }, async () => {
  const f = await fixture('artifact', true);
  const packageSource = 'module.exports = "installed by owner";';
  try {
    const worker = await f.context(0);
    const workerLink = join(worker.cwd, 'node_modules');
    assert.ok(lstatSync(workerLink).isSymbolicLink());
    assert.equal(readFileSync(join(workerLink, 'fixture-dependency', 'index.js'), 'utf8'), packageSource);
    await f.submit(worker, 'delivered');
    assert.equal(lstatSync(workerLink, { throwIfNoEntry: false }), undefined);
    const candidate = f.current(f.issue.id).candidate!;
    const snapshot = f.store.get<Snapshot>('snapshot', candidate.snapshotId!);
    assert.deepEqual(snapshot.files.map(file => file.path), ['contract.txt', 'source.txt']);
    assert.equal(lstatSync(join(snapshot.root, 'node_modules'), { throwIfNoEntry: false }), undefined);

    f.initialReview();
    const qa = await f.context(1);
    const qaLink = join(qa.cwd, 'node_modules');
    assert.notEqual(qa.cwd, worker.cwd);
    assert.ok(lstatSync(qaLink).isSymbolicLink());
    const check = await f.check(qa, 'import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; import dependency from "fixture-dependency"; assert.equal(dependency, "installed by owner"); assert.equal(readFileSync("source.txt", "utf8"), "delivered");');
    assert.equal(check.state, 'PASSED');
    await f.report(qa, check.id);
    assert.equal((await f.complete(qa)).state, 'SUCCEEDED');
    assert.equal(lstatSync(qaLink, { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(f.dependencies!, 'fixture-dependency', 'index.js'), 'utf8'), packageSource);
    assert.equal(readFileSync(join(f.source, 'source.txt'), 'utf8'), 'original');
    assert.equal(readFileSync(join(qa.cwd, 'source.txt'), 'utf8'), 'delivered');
  } finally { await f.close(); }
});

test('independent QA executes a real check on a sealed full snapshot before final and human gates', { timeout: 20000 },async () => {
  const f = await fixture();
  try {
    const worker = await f.context(0); await f.submit(worker,'delivered');
    const candidate = f.current(f.issue.id).candidate!; const snapshot = f.store.get<Snapshot>('snapshot',candidate.snapshotId!);
    assert.deepEqual(snapshot.files.map(file => file.path),['contract.txt','source.txt']);
    writeFileSync(join(worker.cwd,'contract.txt'),'producer changed after sealing');
    const thread = { workspaceId: f.workspace.id, issueId: f.issue.id };
    const leadNote = (recipient: 'worker' | 'qa', body: string) => f.flow.execute(f.lead, 'message_send', {
      ...thread, recipient: { kind: 'role', role: recipient }, kind: 'NOTE', body, idempotencyKey: randomUUID()
    }) as any;
    const earlier = leadNote('qa', 'Test-only note before QA starts');
    f.initialReview(); const qa = await f.context(1);
    assert.notEqual(qa.cwd,worker.cwd); assert.equal(f.store.authenticate(qa.token).role,'qa'); assert.equal(qa.harness,'dsh');
    assert.equal(readFileSync(join(qa.cwd,'contract.txt'),'utf8'),'preserve this independent file');
    const inbound = leadNote('qa', 'Test-only message during QA');
    const hidden = leadNote('worker', 'Test-only worker note');
    const qaClient = new LocalClient(qa.endpoint, qa.token);
    const outbound = await qaClient.command('message_send', {
      ...thread, recipient: { kind: 'role', role: 'lead' }, kind: 'QUESTION', body: 'Test-only QA question', idempotencyKey: randomUUID()
    });
    const qaThread = await qaClient.command('message_list', thread);
    assert.deepEqual(qaThread.messages.map((message: any) => message.id), [earlier.message.id, inbound.message.id, outbound.message.id]);
    assert.ok(!qaThread.messages.some((message: any) => message.id === hidden.message.id));
    const check = await f.check(qa); assert.equal(check.state,'PASSED'); assert.equal(check.exitCode,0); assert.match(check.stdout!,/exact-content check passed/); assert.equal(check.snapshotId,snapshot.id); assert.ok(check.pid);
    const ready = await new LocalClient(qa.endpoint, qa.token).command('issue_get', { workspaceId: f.workspace.id, issueId: f.issue.id });
    assert.ok(ready.nextActions.some((action: any) => action.operation === 'qa_report_submit' && action.args.candidateId === candidate.id));
    assert.equal(ready.blockers.some((blocker: any) => blocker.code === 'CHECKS_PENDING'), false);
    await assert.rejects(new LocalClient(qa.endpoint,qa.token).command('review_submit',{ workspaceId: f.workspace.id,issueId: f.issue.id,expectedVersion: f.current(f.issue.id).version,candidateId: candidate.id,verdict: 'PASS',reason: 'Narrative shortcut',idempotencyKey: randomUUID() }),(e: any) => e.code === 'ROLE_DENIED');
    const finding = { criterionId: 'FILE', expected: 'No cosmetic warning', actual: 'Cosmetic warning', reproduce: 'Read the captured check output' };
    for (const severity of ['BLOCKER', 'MAJOR'] as const) {
      await assert.rejects(f.report(qa, check.id, 'PASS', [{ ...finding, severity }]), (error: any) => error.code === 'EVIDENCE_MISSING');
    }
    const report = await f.report(qa, check.id, 'PASS', [{ ...finding, severity: 'MINOR' }]);
    assert.deepEqual(report.report.messageIds, [inbound.message.id, outbound.message.id]);
    const late = leadNote('qa', 'Test-only message after submission and before QA stops');
    assert.equal(f.current(f.issue.id).state,'QA_TEST');
    const pending = f.flow.execute(f.store.authenticate(qa.token), 'message_wait', { ...thread, questionId: outbound.message.id, timeoutMs: 5000 }) as Promise<unknown>;
    const waitStopped = assert.rejects(pending, (error: any) => error.code === 'MESSAGE_RUN_INACTIVE');
    const stopped = await f.complete(qa);
    await waitStopped;
    assert.equal(stopped.state,'SUCCEEDED'); assert.equal(f.current(f.issue.id).stage,'FINAL');
    assert.deepEqual(stopped.messageIds, [inbound.message.id, outbound.message.id, late.message.id]);
    const evidence = { ...thread, kind: 'qa_report', evidenceId: report.report.id };
    assert.deepEqual((f.flow.execute(f.lead, 'evidence_get', evidence) as any).evidence.messageIds, stopped.messageIds);
    assert.equal(Object.hasOwn((f.flow.execute(f.worker, 'evidence_get', evidence) as any).evidence, 'messageIds'), false);
    f.finalReview(); assert.throws(() => f.delivery('ACCEPT','old-digest'),(e: any) => e.code === 'APPROVAL_STALE');
    const opened = f.flow.execute(f.human, 'issue_get', { workspaceId: f.workspace.id, issueId: f.issue.id }) as any;
    const minor = opened.decisionRisks.defects[0];
    assert.equal(minor.severity, 'MINOR');
    assert.equal(minor.state, 'OPEN');
    assert.equal(opened.decisionRisks.qaReport.findings[0].severity, 'MINOR');
    const decision = f.change('delivery_decide', f.issue.id, { candidateId: candidate.id, digest: opened.deliveryDigest, riskHash: opened.decisionRisks.hash, decision: 'ACCEPT' });
    assert.deepEqual(decision.approval.acknowledgedMinors, [{ id: minor.id, version: minor.version }]);
    assert.equal(decision.issue.state, 'DONE'); assert.equal(f.current(f.parent.id).state,'IN_PROGRESS');
    assert.equal(readFileSync(join(f.source,'source.txt'),'utf8'),'original');
  } finally { await f.close(); }
});

test('recovery retains captured QA message evidence without advancing the gate', { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await f.submit(await f.context(0), 'delivered');
    f.initialReview();
    const qa = await f.context(1);
    const qaRunId = f.store.authenticate(qa.token).runId!;
    const check = await f.check(qa);
    const { report } = await f.report(qa, check.id);
    assert.deepEqual(report.messageIds, []);
    const thread = { workspaceId: f.workspace.id, issueId: f.issue.id };
    const { message } = f.flow.execute(f.lead, 'message_send', {
      ...thread, kind: 'NOTE', recipient: { kind: 'role', role: 'qa' }, body: 'Test-only QA evidence recorded after submission', idempotencyKey: randomUUID()
    }) as any;
    const recovery = new Coordinator(f.store, { endpoint: qa.endpoint, directory: join(f.root, 'recovery'), bridgeScript: resolve('dist/cli.js'), adapter: f.adapter });
    try { recovery.recover(); } finally { await recovery.close(); }
    const uncertain = f.store.get<Run>('run', qaRunId);
    assert.equal(uncertain.state, 'UNCERTAIN');
    assert.deepEqual(uncertain.messageIds, [message.id]);
    const evidence = { ...thread, kind: 'qa_report', evidenceId: report.id };
    assert.deepEqual((f.flow.execute(f.lead, 'evidence_get', evidence) as any).evidence.messageIds, [message.id]);
    assert.equal(f.current(f.issue.id).state, 'QA_TEST');
    assert.equal(f.current(f.issue.id).qaReview, null);
    assert.throws(() => f.store.authenticate(qa.token), (error: any) => error.code === 'UNAUTHENTICATED');
    f.adapter.finish.get(qa.cwd)!({ outcome: 'cancelled' });
    const reconciled = f.flow.execute(f.human, 'run_reconcile', {
      workspaceId: f.workspace.id, runId: qaRunId, expectedVersion: uncertain.version, confirmStopped: true,
      reason: 'Test fixture confirms the controlled adapter stopped', idempotencyKey: randomUUID()
    }) as any;
    assert.equal(reconciled.run.state, 'CANCELLED');
    assert.deepEqual(reconciled.run.messageIds, [message.id]);
    assert.equal(f.current(f.issue.id).state, 'QA_TEST');
  } finally { await f.close(); }
});

test('initial lead approval queues independent QA while an advisory consult is queued', { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    await f.submit(await f.context(0), 'delivered');
    const flow = new Workflow(f.store, Date.now, () => true);
    const workspaceId = f.workspace.id;
    flow.execute(f.human, 'wake_settings_update', {
      workspaceId, expectedVersion: 0, enabled: true, idempotencyKey: randomUUID()
    });
    const { delivery } = flow.execute(f.lead, 'message_send', {
      workspaceId, issueId: f.issue.id, recipient: { kind: 'role', role: 'qa' },
      kind: 'QUESTION', body: 'Fixture consult alongside QA', wake: true, idempotencyKey: randomUUID()
    }) as any;
    assert.equal(delivery.state, 'QUEUED');
    f.initialReview();
    assert.equal(f.current(f.issue.id).state, 'QA_TEST');
    assert.equal(f.store.get<Run>('run', delivery.runId).state, 'QUEUED');
    assert.ok(f.store.list<Run>('run', workspaceId).some(run => run.kind === 'qa' && run.state === 'QUEUED'));
  } finally { await f.close(); }
});

test('exact completion delegation records the human grantor and executing agent without bypassing QA', { timeout: 20000 },async () => {
  const f = await fixture();
  try {
    const worker = await f.context(0); await f.submit(worker,'delivered'); f.initialReview();
    assert.throws(() => f.change('grant_create',f.issue.id,{ granteeId: f.lead.id,action: 'complete',candidateId: f.current(f.issue.id).candidate!.id,digest: 'invented',expiresAt: new Date(Date.now()+3600000).toISOString(),reason: 'Cannot delegate an unreviewed fixture' }),(error: any) => error.code === 'APPROVAL_STALE');
    const qa = await f.context(1); const check = await f.check(qa); await f.report(qa,check.id); await f.complete(qa); f.finalReview();
    const digest = (f.flow.execute(f.human,'issue_get',{ workspaceId: f.workspace.id,issueId: f.issue.id }) as any).deliveryDigest;
    const grantInput = { granteeId: f.lead.id,action: 'complete',candidateId: f.current(f.issue.id).candidate!.id,digest,expiresAt: new Date(Date.now()+3600000).toISOString(),reason: 'Automated fixture explicitly delegates acceptance of this exact snapshot' };
    const stale = f.change('grant_create', f.issue.id, grantInput).grant;
    f.change('defect_propose', f.issue.id, { severity: 'MINOR', criterionIds: ['FILE'], reproduce: 'Inspect this fixture', expected: 'No warning', actual: 'Possible cosmetic warning' }, f.lead);
    assert.throws(() => f.change('delivery_complete', f.issue.id, { grantId: stale.id }, f.lead), (error: any) => error.code === 'GRANT_STALE');
    assert.equal(f.store.get<any>('grant', stale.id).uses, 0);
    const grant = f.change('grant_create', f.issue.id, grantInput).grant;
    assert.equal(f.store.list('delivery_approval',f.workspace.id).length,0);
    assert.equal(f.change('delivery_complete',f.issue.id,{ grantId: grant.id },f.lead).issue.state,'DONE');
    const decision = f.store.list<any>('delivery_approval',f.workspace.id)[0];
    assert.equal(decision.actorId,f.human.id); assert.equal(decision.executedBy,f.lead.id); assert.equal(decision.grantId,grant.id); assert.equal(decision.source,'delegated_close'); assert.equal(decision.digest,digest);
    const consumed = f.store.get<any>('grant',grant.id); assert.equal(consumed.uses,1);
    f.change('grant_revoke',f.issue.id,{ grantId: grant.id,expectedGrantVersion: consumed.version,reason: 'Revoke any remaining fixture authority without rewriting history' });
    assert.equal(f.current(f.issue.id).state,'DONE'); assert.equal(f.store.list('delivery_approval',f.workspace.id).length,1);
  } finally { await f.close(); }
});

test('Git-blocked delegated closure consumes no grant or acceptance and changed mapping invalidates authority', { timeout: 20000 },async () => {
  const f = await reviewedGitFixture();
  try {
    const mapping = f.attach();
    const digest = (f.flow.execute(f.human,'issue_get',{ workspaceId: f.workspace.id,issueId: f.issue.id }) as any).deliveryDigest;
    const grant = f.change('grant_create',f.issue.id,{ granteeId: f.lead.id,action: 'complete',candidateId: f.current(f.issue.id).candidate!.id,digest,expiresAt: new Date(Date.now()+3600000).toISOString(),reason: 'Fixture delegation remains conditional on verified Git evidence' }).grant;
    assert.throws(() => f.change('delivery_complete',f.issue.id,{ grantId: grant.id },f.lead),(error: any) => error.code === 'CLOSURE_BLOCKED' && error.details.blockers.includes('GIT_VERIFICATION_PENDING'));
    assert.equal(f.store.get<any>('grant',grant.id).uses,0); assert.equal(f.store.list('delivery_approval',f.workspace.id).length,0); assert.equal(f.current(f.issue.id).acceptedDigest,undefined);
    f.attach('f'.repeat(40));
    assert.notEqual(f.current(f.issue.id).gitSubmissionId,mapping.id);
    assert.throws(() => f.change('delivery_complete',f.issue.id,{ grantId: grant.id },f.lead),(error: any) => error.code === 'GRANT_STALE');
    assert.equal(f.store.get<any>('grant',grant.id).uses,0);
  } finally { await f.close(); }
});

test('real failing QA creates a reproducible defect and rework requires fresh independent evidence', { timeout: 30000 },async () => {
  const f = await fixture();
  try {
    await f.submit(await f.context(0),'incorrect'); f.initialReview(); const qa = await f.context(1);
    const failed = await f.check(qa); assert.equal(failed.state,'FAILED'); assert.notEqual(failed.exitCode,0); assert.match(failed.stderr!,/AssertionError/);
    await assert.rejects(f.report(qa,'','FAIL'),(e: any) => e.code === 'EVIDENCE_MISSING');
    await assert.rejects(f.report(qa,failed.id,'PASS'),(e: any) => e.code === 'EVIDENCE_MISSING');
    const rejected = await f.report(qa,failed.id,'FAIL');
    await f.complete(qa); assert.equal(f.current(f.issue.id).state,'QA_REJECTED');
    const brief = f.flow.execute(f.lead,'issue_get',{ workspaceId: f.workspace.id, issueId: f.issue.id }) as any;
    assert.equal(brief.lastRejection.stage, 'QA');
    assert.equal(brief.lastRejection.evidenceId, rejected.report.id);
    assert.equal(brief.lastRejection.findingCount, 1);
    const defect = f.store.list<any>('defect',f.workspace.id)[0]!; assert.equal(defect.state,'OPEN'); assert.equal(defect.ownerId,f.worker.id); assert.ok(defect.reproduce);
    const oldCandidate = f.current(f.issue.id).candidate!.id;
    f.dispatch();
    const rework = await f.context(2);
    assert.match(rework.prompt, /Historical rejection context/);
    assert.ok(rework.prompt.includes(roleInstructions('worker')));
    assert.ok(rework.prompt.includes(rejected.report.id));
    assert.match(rework.prompt, /source.txt contains incorrect output/);
    await f.submit(rework,'delivered'); f.initialReview(); const freshQa = await f.context(3);
    assert.match(freshQa.prompt, /Historical rejection for re-testing/);
    assert.ok(freshQa.prompt.includes(roleInstructions('qa')));
    assert.ok(freshQa.prompt.includes(rejected.report.id));
    assert.match(freshQa.prompt, /Run the captured .qa\/check.mjs command/);
    assert.notEqual(f.store.authenticate(freshQa.token).sessionId,failed.sessionId);
    await assert.rejects(f.report(freshQa,failed.id),(e: any) => e.code === 'EVIDENCE_STALE');
    const passed = await f.check(freshQa); await f.report(freshQa,passed.id); await f.complete(freshQa);
    assert.notEqual(f.current(f.issue.id).candidate!.id,oldCandidate); assert.equal(f.store.get<any>('defect',defect.id).state,'RESOLVED');
    assert.equal(f.store.get<CheckRun>('check',failed.id).state,'FAILED'); f.finalReview(); assert.equal(f.delivery().issue.state,'DONE');
  } finally { await f.close(); }
});

test('QA cannot pass changed source or changed test evidence; blocked checks leave the gate open', { timeout: 20000 },async () => {
  const f = await fixture();
  try {
    await f.submit(await f.context(0),'delivered'); f.initialReview(); const qa = await f.context(1); const passed = await f.check(qa);
    writeFileSync(join(qa.cwd,'.qa/check.mjs'),'console.log("replaced test")');
    await assert.rejects(f.report(qa,passed.id),(e: any) => e.code === 'EVIDENCE_STALE');
    writeFileSync(join(qa.cwd,'contract.txt'),'changed source');
    const failed = await f.check(qa); assert.equal(failed.state,'FAILED'); assert.equal(failed.errorCode,'EVIDENCE_STALE');
    await assert.rejects(f.report(qa,'','BLOCKED'),(e: any) => e.code === 'EVIDENCE_STALE');
    writeFileSync(join(qa.cwd,'contract.txt'),'preserve this independent file'); await f.report(qa,'','BLOCKED');
    assert.equal((await f.complete(qa)).errorCode,'QA_BLOCKED'); assert.equal(f.current(f.issue.id).state,'QA_TEST');
  } finally { await f.close(); }
});

test('Git acceptance remains saved but cannot close without verified commit evidence', { timeout: 20000 },async () => {
  const f = await fixture('git');
  try {
    await f.submit(await f.context(0),'delivered'); f.initialReview(); const qa = await f.context(1); const check = await f.check(qa); await f.report(qa,check.id); await f.complete(qa); f.finalReview();
    const result = f.delivery(); assert.equal(result.issue.state,'USER_ACCEPTANCE'); assert.deepEqual(result.closureBlocked,['GIT_VERIFICATION_REQUIRED']); assert.ok(f.current(f.issue.id).acceptedDigest);
    assert.throws(() => f.change('delivery_decide',f.issue.id,{ candidateId: f.current(f.issue.id).candidate!.id,digest: result.approval.digest,decision: 'ACCEPT',reason: 'Agent impersonation' },f.lead),(e: any) => e.code === 'ROLE_DENIED');
  } finally { await f.close(); }
});

test('interrupting QA terminates a real running check and retains failure evidence', { timeout: 20000 },async () => {
  const f = await fixture();
  try {
    await f.submit(await f.context(0),'delivered'); f.initialReview(); const qa = await f.context(1);
    mkdirSync(join(qa.cwd,'.qa')); writeFileSync(join(qa.cwd,'.qa/check.mjs'),'setInterval(()=>{},1000)');
    const actor = f.store.authenticate(qa.token); const client = new LocalClient(qa.endpoint,qa.token);
    const result = await client.command('qa_check_run',{ workspaceId: f.workspace.id,issueId: f.issue.id,expectedVersion: f.current(f.issue.id).version,profileId: f.store.get<Run>('run',actor.runId!).checkProfileIds![0],criteria: ['FILE'],testFiles: ['.qa/check.mjs'],idempotencyKey: randomUUID() });
    await until(() => f.store.get<CheckRun>('check',result.check.id).state === 'RUNNING');
    const blocked = await client.command('issue_get', { workspaceId: f.workspace.id, issueId: f.issue.id });
    assert.equal(blocked.blockers[0].code, 'CHECKS_PENDING');
    assert.equal(blocked.waitingOn.role, 'coordinator');
    assert.equal(blocked.nextActions.some((action: any) => action.operation === 'qa_report_submit'), false);
    assert.ok(blocked.nextActions.some((action: any) => action.operation === 'qa_check_get' && action.args.checkId === result.check.id));
    const pid = f.store.get<CheckRun>('check',result.check.id).pid!; const run = f.store.get<Run>('run',actor.runId!);
    f.flow.execute(f.human,'run_interrupt',{ workspaceId: f.workspace.id,runId: run.id,expectedVersion: run.version,reason: 'Cancel real check fixture',idempotencyKey: randomUUID() });
    await until(() => f.store.get<Run>('run',run.id).state === 'CANCELLED');
    assert.throws(() => process.kill(pid,0)); assert.equal(f.store.get<CheckRun>('check',result.check.id).state,'FAILED'); assert.equal(f.current(f.issue.id).state,'QA_TEST');
  } finally { await f.close(); }
});

test('producer mutation after submission invalidates the candidate instead of stranding a review', { timeout: 20000 },async () => {
  const f = await fixture();
  try {
    const worker = await f.context(0); const issue = f.current(f.issue.id);
    writeFileSync(join(worker.cwd,'source.txt'),'delivered');
    await new LocalClient(worker.endpoint,worker.token).command('work_submit',{ workspaceId: f.workspace.id,issueId: issue.id,expectedVersion: issue.version,fence: issue.fence,files: ['source.txt'],summary: 'Submitted before mutation',idempotencyKey: randomUUID() });
    writeFileSync(join(worker.cwd,'source.txt'),'changed after submission');
    const result = await f.complete(worker); assert.equal(result.state,'FAILED'); assert.equal(result.errorCode,'EVIDENCE_STALE');
    assert.equal(f.current(f.issue.id).state,'NOT_STARTED'); assert.equal(f.current(f.issue.id).candidate,null); assert.equal(f.store.list('candidate',f.workspace.id).length,1);
    assert.equal(f.dispatch().state,'QUEUED');
  } finally { await f.close(); }
});

test('sealing includes unselected files and detects their later corruption before review', { timeout: 20000 },async () => {
  const f = await fixture();
  try {
    await f.submit(await f.context(0),'delivered'); const candidate = f.current(f.issue.id).candidate!;
    const snapshot = f.store.get<Snapshot>('snapshot',candidate.snapshotId!); writeFileSync(join(snapshot.root,'contract.txt'),'corrupted immutable evidence');
    assert.throws(() => f.initialReview(),(e: any) => e.code === 'EVIDENCE_STALE'); assert.equal(f.current(f.issue.id).state,'LEAD_REVIEW');
  } finally { await f.close(); }
});

async function reviewedGitFixture() {
  const f = await fixture('git');
  try {
    const worker = await f.context(0); await f.submit(worker,'delivered'); f.initialReview(); const qa = await f.context(1); const check = await f.check(qa); await f.report(qa,check.id); await f.complete(qa); f.finalReview();
    const git = (...args: string[]) => execFileSync('git',args,{ cwd: worker.cwd,windowsHide: true,encoding: 'utf8',stdio: ['ignore','pipe','ignore'] }).trim();
    git('add','source.txt'); git('-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null','commit','-m','Disposable delivery');
    const sha = git('rev-parse','HEAD'); const tree = git('rev-parse','HEAD^{tree}');
    const attach = (value = sha) => f.change('git_submit',f.issue.id,{ candidateId: f.current(f.issue.id).candidate!.id,commitUrl: `https://github.com/fixture/delivery/commit/${value}` }).git as GitSubmission;
    return { ...f,sha,tree,attach };
  } catch (error) { await f.close(); throw error; }
}

function assertBlockedCompletion(store: Store, issueId: string, fn: () => unknown, expectedBlockers: string[]) {
  const beforeIssue = canonical(store.get<Issue>('issue', issueId));
  const beforeReceipts = canonical(store.db.prepare('SELECT * FROM receipts ORDER BY rowid').all());
  const beforeEvents = canonical(store.db.prepare('SELECT * FROM events ORDER BY rowid').all());
  assert.throws(fn, (error: any) => {
    assert.equal(error.code, 'CLOSURE_BLOCKED');
    assert.deepEqual(error.details.blockers, expectedBlockers);
    return true;
  });
  assert.equal(canonical(store.get<Issue>('issue', issueId)), beforeIssue);
  assert.equal(canonical(store.db.prepare('SELECT * FROM receipts ORDER BY rowid').all()), beforeReceipts);
  assert.equal(canonical(store.db.prepare('SELECT * FROM events ORDER BY rowid').all()), beforeEvents);
  assert.equal(store.get<Issue>('issue', issueId).state, 'USER_ACCEPTANCE');
}

const lastFinish = (f: any, submissionId: string) => JSON.parse((f.store.db.prepare("SELECT data FROM events WHERE workspace_id=? AND operation='git_verification_finished' AND target_id=? ORDER BY sequence DESC LIMIT 1").get(f.workspace.id,submissionId) as { data: string }).data);

test('Git recovery records readiness only; explicit completion closes the saved acceptance without a second approval', { timeout: 20000 },async () => {
  const f = await reviewedGitFixture(); let calls = 0;
  const verifier = new GitVerifier(f.store,new GitHubProvider(async () => ++calls === 1 ? new Response('unavailable',{ status: 503 }) : Response.json({ sha: f.sha,tree: { sha: f.tree } }),() => undefined));
  try {
    const git = f.attach(); verifier.tick(); await until(() => f.store.get<GitSubmission>('git_submission',git.id).state === 'UNAVAILABLE');
    const accepted = f.delivery(); assert.equal(accepted.issue.state,'USER_ACCEPTANCE'); assert.deepEqual(accepted.closureBlocked,['PROVIDER_UNAVAILABLE']);
    const digest = f.current(f.issue.id).acceptedDigest; assert.ok(digest); const count = f.store.list('delivery_approval',f.workspace.id).length;
    f.change('git_retry',f.issue.id,{ submissionId: git.id },f.lead); assert.equal(f.current(f.issue.id).acceptedDigest,digest);
    const versionBefore = f.current(f.issue.id).version;
    verifier.tick(); await until(() => f.store.get<GitSubmission>('git_submission',git.id).state === 'VERIFIED');
    const verified = f.store.get<GitSubmission>('git_submission',git.id); assert.equal(verified.treeSha,f.tree); assert.ok(verified.verifiedAt); assert.equal(verified.attempt,2);
    const ready = f.current(f.issue.id); assert.equal(ready.state,'USER_ACCEPTANCE'); assert.equal(ready.acceptedDigest,digest); assert.equal(ready.version,versionBefore);
    const events = f.store.db.prepare('SELECT operation FROM events WHERE workspace_id=?').all(f.workspace.id) as { operation: string }[];
    assert.equal(events.some(e => e.operation === 'delivery_closed'),false); assert.equal(lastFinish(f,git.id).readyToComplete,true);
    const closed = f.change('delivery_complete',f.issue.id,{},f.lead); assert.equal(closed.issue.state,'DONE'); assert.deepEqual(closed.closureBlocked,[]);
    assert.equal(f.current(f.issue.id).acceptedDigest,digest); assert.equal(f.store.get<GitSubmission>('git_submission',git.id).verifiedAt,verified.verifiedAt);
    assert.equal(f.store.list('delivery_approval',f.workspace.id).length,count); assert.equal(f.store.list('git_attempt',f.workspace.id).length,2); assert.equal(calls,2);
    assert.equal(f.current(f.parent.id).state,'IN_PROGRESS');
  } finally { await verifier.close(); await f.close(); }
});

test('a minor defect confirmed after acceptance blocks closure until explicitly acknowledged', { timeout: 20000 }, async () => {
  const f = await reviewedGitFixture();
  const verifier = new GitVerifier(f.store, new GitHubProvider(async () => Response.json({ sha: f.sha, tree: { sha: f.tree } }), () => undefined));
  try {
    const git = f.attach();
    const accepted = f.delivery();
    assert.equal(accepted.issue.state, 'USER_ACCEPTANCE');
    assert.deepEqual(accepted.approval.acknowledgedMinors, []);
    verifier.tick();
    await until(() => f.store.get<GitSubmission>('git_submission', git.id).state === 'VERIFIED');
    assert.equal(lastFinish(f, git.id).readyToComplete, true);
    assert.equal(f.current(f.issue.id).state, 'USER_ACCEPTANCE');
    const packet = () => f.flow.execute(f.human, 'issue_get', { workspaceId: f.workspace.id, issueId: f.issue.id }) as any;
    const snapshot = f.store.get<Snapshot>('snapshot', accepted.issue.candidate.snapshotId);
    assert.notEqual(snapshot.hash, accepted.issue.candidate.hash);
    assert.equal(packet().defects.observation.snapshotHash, snapshot.hash);
    const proposal = f.change('defect_propose', f.issue.id, { severity: 'MINOR', criterionIds: ['FILE'], expected: 'No cosmetic warning', actual: 'A cosmetic warning was observed', reproduce: 'Inspect the sealed delivery output' }, f.lead).defect;
    const open = f.flow.execute(f.human, 'defect_triage', {
      workspaceId: f.workspace.id, defectId: proposal.id, expectedVersion: proposal.version,
      expectedIssueVersion: f.current(f.issue.id).version, action: 'CONFIRM', severity: 'MINOR',
      observation: packet().defects.observation, reason: 'Confirm this test observation', idempotencyKey: randomUUID()
    }) as any;
    const aged = new Workflow(f.store, () => Date.now() + 48 * 3600000);
    const inbox = () => (aged.execute(f.human, 'inbox_list', { workspaceId: f.workspace.id }) as any).entries.find((entry: any) => entry.issueId === f.issue.id);
    const triageEvent = f.store.db.prepare("SELECT sequence, at FROM events WHERE target_id = ? AND operation = 'defect_triaged'").get(proposal.id) as { sequence: number; at: string };
    assert.equal(inbox().kind, 'DELIVERY_ACCEPTANCE');
    assert.equal(inbox().pendingSequence, triageEvent.sequence);
    assert.equal(inbox().pendingSince, triageEvent.at);
    assert.ok((aged.execute(f.human, 'gap_list', { workspaceId: f.workspace.id }) as any).gaps.some((gap: any) =>
      gap.issueId === f.issue.id && gap.code === 'HUMAN_DECISION_AGING'));
    f.change('issue_update', f.issue.id, { dueDate: '2026-12-01' });
    assert.equal(inbox().pendingSequence, triageEvent.sequence);
    assertBlockedCompletion(f.store, f.issue.id, () => f.change('delivery_complete', f.issue.id, {}, f.lead), ['MINOR_ACKNOWLEDGEMENT_REQUIRED']);
    assert.equal(packet().deliveryDigest, accepted.approval.digest);
    const renewed = f.delivery();
    assert.deepEqual(renewed.approval.acknowledgedMinors, [{ id: proposal.id, version: open.defect.version }]);
    assert.equal(renewed.issue.state, 'DONE');
    assert.equal(inbox(), undefined);
    assert.equal(packet().defects.observation.snapshotHash, snapshot.hash);
  } finally { await verifier.close(); await f.close(); }
});

test('an existing remote commit with a different complete tree cannot close a reviewed candidate', { timeout: 20000 },async () => {
  const f = await reviewedGitFixture();
  const verifier = new GitVerifier(f.store,new GitHubProvider(async () => Response.json({ sha: f.sha,tree: { sha: 'e'.repeat(40) } }),() => undefined));
  try {
    assert.throws(() => f.change('git_submit',f.issue.id,{ candidateId: f.current(f.issue.id).candidate!.id,commitUrl: `https://github.com/wrong/repository/commit/${f.sha}` }),(e: any) => e.code === 'COMMIT_REPOSITORY_MISMATCH');
    const git = f.attach(); f.delivery(); verifier.tick(); await until(() => f.store.get<GitSubmission>('git_submission',git.id).state === 'FAILED');
    assert.equal(f.store.get<GitSubmission>('git_submission',git.id).errorCode,'COMMIT_SNAPSHOT_MISMATCH'); assert.equal(f.current(f.issue.id).state,'USER_ACCEPTANCE'); assert.equal(lastFinish(f,git.id).readyToComplete,false);
    assertBlockedCompletion(f.store, f.issue.id, () => f.change('delivery_complete',f.issue.id,{},f.lead), ['COMMIT_SNAPSHOT_MISMATCH']);
  } finally { await verifier.close(); await f.close(); }
});

test('changing the final commit mapping invalidates acceptance and stale provider callbacks cannot close it', { timeout: 20000 },async () => {
  const f = await reviewedGitFixture(); let resolveResponse!: (response: Response) => void;
  const verifier = new GitVerifier(f.store,new GitHubProvider(async () => new Promise<Response>(done => { resolveResponse = done; }),() => undefined));
  try {
    const original = f.attach(); const accepted = f.delivery(); const digest = accepted.approval.digest;
    verifier.tick(); await until(() => !!resolveResponse);
    const replacement = f.attach('d'.repeat(40)); assert.notEqual(replacement.id,original.id); assert.equal(f.current(f.issue.id).acceptedDigest,undefined);
    resolveResponse(Response.json({ sha: f.sha,tree: { sha: f.tree } }));
    await until(() => f.store.get<GitSubmission>('git_submission',original.id).state === 'FAILED');
    assert.equal(f.store.get<GitSubmission>('git_submission',original.id).errorCode,'GIT_EVIDENCE_STALE');
    assert.equal(f.current(f.issue.id).state,'USER_ACCEPTANCE'); assert.throws(() => f.delivery('ACCEPT',digest),(e: any) => e.code === 'APPROVAL_STALE');
    const expectedBlockers = f.flow.closureBlockers(f.current(f.issue.id));
    assert.ok(expectedBlockers.includes('HUMAN_ACCEPTANCE_REQUIRED'));
    assertBlockedCompletion(f.store, f.issue.id, () => f.change('delivery_complete',f.issue.id,{},f.lead), expectedBlockers);
  } finally { await verifier.close(); await f.close(); }
});

test('a hold keeps verified delivery unready and saved acceptance can complete after resume', { timeout: 20000 },async () => {
  const f = await reviewedGitFixture(); let resolveResponse!: (response: Response) => void;
  const verifier = new GitVerifier(f.store,new GitHubProvider(async () => new Promise<Response>(done => { resolveResponse = done; }),() => undefined));
  try {
    const git = f.attach(); f.delivery(); verifier.tick(); await until(() => !!resolveResponse);
    f.change('issue_transition',f.issue.id,{ action: 'hold',reason: 'Fixture hold during remote verification' }); resolveResponse(Response.json({ sha: f.sha,tree: { sha: f.tree } }));
    await until(() => f.store.get<GitSubmission>('git_submission',git.id).state === 'VERIFIED'); assert.equal(f.current(f.issue.id).state,'ON_HOLD'); assert.equal(lastFinish(f,git.id).readyToComplete,false);
    f.change('issue_transition',f.issue.id,{ action: 'resume',reason: 'Resume exact fixture delivery' });
    const result = f.change('delivery_complete',f.issue.id,{},f.lead); assert.equal(result.issue.state,'DONE'); assert.equal(f.store.list('delivery_approval',f.workspace.id).length,1);
  } finally { await verifier.close(); await f.close(); }
});

test('a refused completion stores nothing and does not poison a replayed key', { timeout: 20000 }, async () => {
  const f = await reviewedGitFixture();
  const verifier = new GitVerifier(f.store, new GitHubProvider(async () => Response.json({ sha: f.sha, tree: { sha: f.tree } }), () => undefined));
  try {
    const git = f.attach();
    f.delivery();
    const input = { workspaceId: f.workspace.id, issueId: f.issue.id, expectedVersion: f.current(f.issue.id).version, idempotencyKey: randomUUID() };
    assertBlockedCompletion(f.store, f.issue.id, () => f.flow.execute(f.lead, 'delivery_complete', input), ['GIT_VERIFICATION_PENDING']);
    verifier.tick();
    await until(() => f.store.get<GitSubmission>('git_submission', git.id).state === 'VERIFIED');
    const closed = f.flow.execute(f.lead, 'delivery_complete', input) as any;
    assert.equal(closed.replayed, undefined);
    assert.equal(closed.issue.state, 'DONE');
    assert.deepEqual(closed.closureBlocked, []);
  } finally { await verifier.close(); await f.close(); }
});
