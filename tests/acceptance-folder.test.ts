import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BUILTIN_RUNNER_PREFIX } from '../src/acceptance.js';
import type { AdapterContext, AdapterResult, ExecutionAdapter } from '../src/adapters.js';
import type { Actor, CheckProfile, CheckRun, Design, Issue, Run, Snapshot, Workspace } from '../src/contracts.js';
import type { InboxEntry } from '../src/inbox.js';
import { Coordinator } from '../src/runner.js';
import { Store, hash } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { matchOpenEntry, runnerCardState } from '../web/card-model.js';
import { cardChange, groupEntries } from '../web/decision-model.js';
import { translate } from '../web/locales.js';
import { parseLocation, routeUrl } from '../web/routes.js';
import { renderSentence } from '../web/sentences.js';
import { decisionActionVerb } from '../web/work-model.js';
import { executeFixture } from './fixtures.js';

async function waitFor<T>(read: () => T | undefined) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('Expected fixture state did not arrive');
    await new Promise(done => setTimeout(done, 20));
  }
}

class FixtureAdapter implements ExecutionAdapter {
  contexts: AdapterContext[] = [];
  finish = new Map<string, (result: AdapterResult) => void>();
  async start(context: AdapterContext) {
    context.onProvider(`fixture-${randomUUID()}`);
    this.contexts.push(context);
    return {
      result: new Promise<AdapterResult>(done => this.finish.set(context.cwd, done)),
      interrupt: async () => { this.finish.get(context.cwd)?.({ outcome: 'cancelled' }); return true; },
    };
  }
}

function fixture(t: TestContext, options: { nested?: boolean; ignored?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agiledev-b37-')));
  const repo = join(root, 'repo');
  const source = options.nested ? join(repo, 'app') : repo;
  const runs = join(root, 'runs');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'source.txt'), 'original');
  if (options.ignored) writeFileSync(join(repo, '.gitignore'), '.agiledev/\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture');
  const exclude = join(repo, '.git', 'info', 'exclude');
  writeFileSync(exclude, '# custom exclude without trailing newline');

  const store = new Store(':memory:');
  const flow = new Workflow(store);
  const human = store.bootstrap().actor;
  const adapter = new FixtureAdapter();
  const coordinator = new Coordinator(store, { endpoint: 'http://127.0.0.1:9', directory: runs, bridgeScript: resolve('dist/cli.js'), adapter });
  t.after(async () => {
    await coordinator.close();
    store.close();
    for (const context of adapter.contexts.filter(context => context.kind !== 'qa')) {
      const path = relative(runs, context.cwd);
      assert.ok(path && !isAbsolute(path) && !path.split(sep).includes('..'));
      const dependencies = join(context.cwd, 'node_modules');
      if (lstatSync(dependencies, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(dependencies);
      git('worktree', 'remove', '--force', join(runs, path.split(sep)[0]!, 'workspace'));
    }
    rmSync(root, { recursive: true, force: true });
  });
  const execute = (actor: Actor, op: string, input: object) => executeFixture(flow, actor, op, input) as any;
  const workspace = execute(human, 'workspace_register', { root: source, name: 'Acceptance fixture', prefix: 'TEST', idempotencyKey: randomUUID() }).workspace as Workspace;
  const call = (op: string, input: object = {}, actor = human) => execute(actor, op, { workspaceId: workspace.id, idempotencyKey: randomUUID(), ...input });
  const read = (op: string, input: object = {}, actor = human) => execute(actor, op, { workspaceId: workspace.id, ...input });
  const criteria = ['FILE', 'FORMAT'];
  const issue = call('issue_create', { title: 'Acceptance checks fixture', description: 'Check delivered data', criteria, artifactMode: 'artifact', artifactReason: 'Test fixture without Git delivery policy' }).issue as Issue;
  const current = () => store.get<Issue>('issue', issue.id);
  const change = (op: string, input: object = {}, actor = human) => call(op, { issueId: issue.id, expectedVersion: current().version, ...input }, actor);
  const enroll = (role: Actor['role']) => call('actor_enroll', { name: `Fixture ${role}`, role }).actor as Actor;
  const worker = enroll('worker');
  const lead = enroll('lead');
  const qa = enroll('qa');
  const pm = enroll('pm');
  change('issue_assign', { actorId: worker.id, harness: 'codex' }, pm);
  change('design_set', { content: 'Deliver source content and format', criteria }, lead);
  change('design_submit', {}, lead);
  const designId = current().designId!;
  const approve = () => change('design_decide', { designId, decision: 'APPROVED' });
  const configure = (checkProfileIds?: string[]) => change('qa_configure', { actorId: qa.id, harness: 'dsh', ...(checkProfileIds === undefined ? {} : { checkProfileIds }) }, pm);
  const dispatch = () => change('work_dispatch', { designId, scopeRevision: current().scopeRevision }, pm).run as Run;
  const acceptance = `.agiledev/acceptance/${issue.key}`;
  const folder = join(source, acceptance);
  const builtin = BUILTIN_RUNNER_PREFIX + workspace.id;
  const context = async (index: number) => {
    const ctx = await waitFor(() => adapter.contexts[index]);
    const actor = store.authenticate(ctx.token);
    return { ...ctx, actor, run: () => store.get<Run>('run', actor.runId!), folder: join(ctx.cwd, acceptance) };
  };
  const start = async () => {
    dispatch();
    await coordinator.start();
    return context(0);
  };
  const complete = async (ctx: Awaited<ReturnType<typeof context>>) => {
    adapter.finish.get(ctx.cwd)!({ outcome: 'succeeded' });
    const run = await waitFor(() => ['FAILED', 'SUCCEEDED', 'CANCELLED', 'UNCERTAIN'].includes(ctx.run().state) ? ctx.run() : undefined);
    assert.equal(run.state, 'SUCCEEDED', JSON.stringify({ error: run.errorCode, summary: run.summary }));
  };
  const submit = async (ctx: Awaited<ReturnType<typeof context>>, content: string) => {
    writeFileSync(join(ctx.cwd, 'source.txt'), content);
    change('work_submit', { files: ['source.txt'], summary: 'Fixture delivery', fence: current().fence }, ctx.actor);
    await complete(ctx);
  };
  const review = () => change('review_submit', { candidateId: current().candidate!.id, verdict: 'PASS', reason: 'Fixture initial review' }, lead).run as Run;
  const queueQaCheck = (actor: Actor, input: object = {}) => change('qa_check_run', { profileId: builtin, criteria: ['FILE'], ...input }, actor).check as CheckRun;
  const settled = (actor: Actor, checkId: string) => waitFor(() => {
    const check = read('qa_check_get', { checkId }, actor).check as CheckRun;
    return ['PASSED', 'FAILED', 'UNCERTAIN'].includes(check.state) ? check : undefined;
  });
  return { root, source, exclude, store, workspace, human, worker, lead, qa, pm, issue, current, call, read, change, designId, approve, configure, dispatch, acceptance, folder, builtin, context, start, complete, submit, review, queueQaCheck, settled, git };
}

for (const options of [{}, { nested: true }, { ignored: true }]) {
  test(`design approval writes criteria and preserves tracked Git files (${options.nested ? 'subdirectory' : options.ignored ? 'existing ignore' : 'repository root'})`, t => {
    const f = fixture(t, options);
    const before = f.git('ls-files', '--stage');
    f.approve();
    assert.equal(readFileSync(join(f.folder, 'criteria.md'), 'utf8'), [
      `# ${f.issue.key} ${f.issue.title}`, '', `Design: ${f.designId}`, 'Scope revision: 1', '',
      'This file is written by AgileDev. Edits are replaced.', '', '## Criteria', '', '- FILE', '- FORMAT', '',
    ].join('\n'));
    const prefix = options.nested ? 'app/' : '';
    f.git('check-ignore', '-q', '--no-index', '--', `${prefix}.agiledev/acceptance/`);
    assert.equal(readFileSync(f.exclude, 'utf8'), '# custom exclude without trailing newline' + (options.ignored ? '' : `\n/${prefix}.agiledev/\n`));
    assert.equal(f.git('status', '--porcelain'), '');
    assert.equal(f.git('ls-files', '--stage'), before);
  });
}

test('design approval leaves a previously tracked acceptance file untouched', t => {
  const f = fixture(t, { ignored: true });
  mkdirSync(f.folder, { recursive: true });
  const criteriaPath = `${f.acceptance}/criteria.md`;
  writeFileSync(join(f.source, criteriaPath), 'tracked content');
  f.git('add', '-f', '--', criteriaPath);
  const before = f.git('status', '--porcelain');
  assert.throws(f.approve, { code: 'ACCEPTANCE_IGNORE_FAILED' });
  assert.equal(readFileSync(join(f.source, criteriaPath), 'utf8'), 'tracked content');
  assert.equal(f.git('status', '--porcelain'), before);
  assert.equal(f.store.get<Design>('design', f.designId).status, 'IN_REVIEW');
});

const linkType = process.platform === 'win32' ? 'junction' : 'dir';
for (const level of [1, 2, 3]) {
  test(`design approval refuses linked acceptance folder component ${level}`, t => {
    const f = fixture(t);
    const target = join(f.root, 'external');
    mkdirSync(target);
    const parts = f.acceptance.split('/');
    const parent = join(f.source, ...parts.slice(0, level - 1));
    mkdirSync(parent, { recursive: true });
    symlinkSync(target, join(parent, parts[level - 1]!), linkType);
    const version = f.current().version;
    assert.throws(f.approve, { code: 'ACCEPTANCE_PATH_INVALID' });
    assert.equal(f.current().version, version);
    assert.equal(f.store.get<Design>('design', f.designId).status, 'IN_REVIEW');
    assert.equal(f.store.list('approval', f.workspace.id).length, 0);
    assert.equal(existsSync(join(target, 'criteria.md')), false);
  });
}

test('built-in QA checks cover request criteria and survive rejection and rework outside worker snapshots', async t => {
  const f = fixture(t);
  f.approve();
  const criteria = readFileSync(join(f.folder, 'criteria.md'), 'utf8');
  writeFileSync(join(f.folder, 'discard.mjs'), 'previous check');
  assert.deepEqual(f.configure().issue.checkProfileIds, [f.builtin]);
  const firstWorker = await f.start();
  assert.equal(existsSync(firstWorker.folder), false);
  writeFileSync(join(firstWorker.cwd, '.agiledev'), 'untracked worker file');
  await f.submit(firstWorker, 'incorrect');
  const snapshot = f.store.get<Snapshot>('snapshot', f.current().candidate!.snapshotId!);
  assert.deepEqual(snapshot.files.map(file => file.path), ['source.txt']);
  f.review();
  const firstQa = await f.context(1);
  assert.deepEqual(firstQa.run().checkProfileIds, [f.builtin]);
  assert.equal(readFileSync(join(firstQa.folder, 'criteria.md'), 'utf8'), criteria);
  assert.equal(readFileSync(join(firstQa.folder, 'discard.mjs'), 'utf8'), 'previous check');
  assert.match(firstQa.prompt, /Acceptance folder: \.agiledev\/acceptance\/TEST-\d+/);
  assert.ok(firstQa.prompt.includes(`${f.builtin}: node {check}: ${realpathSync(process.execPath)} {check}`));
  const script = "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; assert.equal(readFileSync('source.txt','utf8'), 'delivered');";
  unlinkSync(join(firstQa.folder, 'discard.mjs'));
  writeFileSync(join(firstQa.folder, 'criteria.md'), 'QA edit');
  writeFileSync(join(firstQa.folder, 'check.mjs'), script);

  const check = (input: object) => f.queueQaCheck(firstQa.actor, input);
  for (const path of ['../x.mjs', resolve(firstQa.folder, 'check.mjs'), './check.mjs', 'some//check.mjs']) {
    assert.throws(() => check({ check: path }), { code: 'CHECK_ENTRY_INVALID' });
  }
  const linked = join(firstQa.folder, 'link');
  symlinkSync(f.folder, linked, linkType);
  assert.throws(() => check({ check: 'link/discard.mjs' }), { code: 'CHECK_ENTRY_INVALID' });
  unlinkSync(linked);
  assert.throws(() => check({ check: 'check.mjs', criteria: ['OTHER'] }), { code: 'CRITERION_UNKNOWN' });
  assert.throws(() => check({}), { code: 'CHECK_ENTRY_REQUIRED' });
  const first = await f.settled(firstQa.actor, check({ check: 'check.mjs', criteria: ['FILE', 'FILE'] }).id);
  assert.equal(first.state, 'FAILED');
  assert.equal(first.command, realpathSync(process.execPath));
  assert.deepEqual(first.args, [`${f.acceptance}/check.mjs`]);
  assert.deepEqual(first.criteria, ['FILE']);
  assert.deepEqual(first.testFiles, [
    { path: `${f.acceptance}/check.mjs`, hash: hash(script) }, { path: `${f.acceptance}/criteria.md`, hash: hash('QA edit') },
  ]);
  const failed = { criterionId: 'FILE', result: 'FAIL', evidenceIds: [first.id], reason: 'Unexpected source content' };
  const notRun = { criterionId: 'FORMAT', result: 'NOT_RUN', evidenceIds: [], reason: 'Format check follows the content fix' };
  const report = (actor: Actor, verdict: string, results: object[], findings: object[] = []) => f.change('qa_report_submit', {
    candidateId: f.current().candidate!.id, verdict, results, findings, summary: 'Captured acceptance checks',
  }, actor);
  const finding = { criterionId: 'FILE', severity: 'MAJOR', expected: 'delivered', actual: 'incorrect', reproduce: 'Run check.mjs' };
  assert.throws(() => report(firstQa.actor, 'FAIL', [failed, failed], [finding]), { code: 'QA_COVERAGE_REQUIRED' });
  assert.throws(() => report(firstQa.actor, 'FAIL', [failed, { ...notRun, evidenceIds: [first.id] }], [finding]), { code: 'EVIDENCE_STALE' });
  symlinkSync(f.folder, join(firstQa.folder, 'extra-link'), linkType);
  assert.throws(() => report(firstQa.actor, 'FAIL', [failed, notRun], [finding]), { code: 'ACCEPTANCE_PATH_INVALID' });
  assert.equal(f.store.list('qa_report', f.workspace.id).length, 0);
  assert.equal(existsSync(join(f.folder, 'discard.mjs')), true);
  unlinkSync(join(firstQa.folder, 'extra-link'));
  report(firstQa.actor, 'FAIL', [failed, notRun], [finding]);
  assert.equal(readFileSync(join(f.folder, 'check.mjs'), 'utf8'), script);
  assert.equal(readFileSync(join(f.folder, 'criteria.md'), 'utf8'), criteria);
  assert.equal(existsSync(join(f.folder, 'discard.mjs')), false);
  await f.complete(firstQa);
  assert.equal(f.current().state, 'QA_REJECTED');

  f.dispatch();
  const secondWorker = await f.context(2);
  assert.equal(existsSync(secondWorker.folder), false);
  await f.submit(secondWorker, 'delivered');
  f.review();
  const secondQa = await f.context(3);
  assert.equal(readFileSync(join(secondQa.folder, 'check.mjs'), 'utf8'), script);
  assert.equal(readFileSync(join(secondQa.folder, 'criteria.md'), 'utf8'), criteria);
  const updated = `${script}\nconsole.log('updated check');\n`;
  mkdirSync(join(secondQa.folder, 'nested'));
  writeFileSync(join(secondQa.folder, 'nested', 'check.mjs'), updated);
  unlinkSync(join(secondQa.folder, 'check.mjs'));
  const passed = await f.settled(secondQa.actor, f.queueQaCheck(secondQa.actor, { check: 'nested\\check.mjs', criteria: f.issue.criteria }).id);
  assert.equal(passed.state, 'PASSED');
  assert.equal(passed.check, 'nested/check.mjs');
  assert.deepEqual(passed.args, [`${f.acceptance}/nested/check.mjs`]);
  assert.match(passed.stdout!, /updated check/);
  report(secondQa.actor, 'PASS', f.issue.criteria.map(criterionId => ({ criterionId, result: 'PASS', evidenceIds: [passed.id], reason: 'Passing captured check' })));
  assert.equal(readFileSync(join(f.folder, 'nested', 'check.mjs'), 'utf8'), updated);
  assert.equal(existsSync(join(f.folder, 'check.mjs')), false);
  await f.complete(secondQa);
  assert.equal(f.current().stage, 'FINAL');
  const events = f.store.db.prepare("SELECT operation,data FROM events WHERE target_id=? AND operation IN ('acceptance_loaded','qa_report_submit') ORDER BY sequence").all(f.issue.id) as { operation: string; data: string }[];
  assert.deepEqual(events.map(event => [event.operation, JSON.parse(event.data)[event.operation === 'acceptance_loaded' ? 'files' : 'acceptanceFiles']]), [
    ['acceptance_loaded', 2], ['qa_report_submit', 1], ['acceptance_loaded', 2], ['qa_report_submit', 1],
  ]);
});

test('fixed QA commands reject a check entry and keep legacy test-file evidence', async t => {
  const f = fixture(t);
  f.approve();
  const { profile } = f.call('check_profile_create', { name: 'Fixed fixture', command: process.execPath, args: ['.qa/check.mjs'], criteria: ['LEGACY'] });
  f.configure([profile.id]);
  await f.submit(await f.start(), 'delivered');
  f.review();
  const qa = await f.context(1);
  assert.throws(() => f.queueQaCheck(qa.actor, { profileId: profile.id, check: 'check.mjs' }), { code: 'CHECK_ENTRY_UNSUPPORTED' });
  mkdirSync(join(qa.cwd, '.qa'));
  const script = 'console.log("legacy evidence");';
  writeFileSync(join(qa.cwd, '.qa', 'check.mjs'), script);
  const queued = f.queueQaCheck(qa.actor, { profileId: profile.id, testFiles: ['.qa/check.mjs', '.qa\\check.mjs'] });
  assert.deepEqual(queued.criteria, ['FILE']);
  assert.deepEqual(queued.testFiles.filter(file => file.path.startsWith('.qa/')), [{ path: '.qa/check.mjs', hash: hash(script) }]);
  assert.equal((await f.settled(qa.actor, queued.id)).state, 'PASSED');
});

test('runner proposals require an owner decision and only approved fixed commands reach workers', async t => {
  const f = fixture(t);
  f.approve();
  const propose = (args: string[], command = process.execPath) => f.call('check_profile_propose', { name: 'Fixture runner', reason: 'Run an acceptance check', command, args }, f.qa).profile as CheckProfile;
  const decide = (profile: CheckProfile, decision: 'APPROVE' | 'REJECT', expectedVersion = profile.version!, actor = f.human) => f.call('check_profile_decide', { profileId: profile.id, expectedVersion, decision }, actor).profile as CheckProfile;
  const pending = propose(['{check}']);
  const fixedPending = propose(['-e', 'process.exit(0)']);
  const legacy = f.call('check_profile_create', { name: 'Legacy approved command', command: process.execPath, args: ['-v'], criteria: ['FILE'] }).profile as CheckProfile;
  assert.equal(pending.state, 'PROPOSED');
  assert.equal(pending.criteria, undefined);
  const inbox = () => f.read('inbox_list', { kind: 'RUNNER_PROPOSAL' });
  assert.equal(inbox().summary.attention, 2);
  const rows = inbox().entries as InboxEntry[];
  const row = rows.find(entry => entry.target.requestId === pending.id)!;
  assert.equal(rows.filter(entry => entry.target.requestId === pending.id).length, 1);
  assert.deepEqual(row.runner, { profileId: pending.id, name: pending.name, command: realpathSync(process.execPath), args: ['{check}'], timeoutMs: 300000, reason: pending.reason, proposerId: f.qa.id, proposerName: f.qa.name, proposedAt: pending.createdAt });
  assert.equal(row.nextAction, 'check_profile_decide');
  assert.equal(row.target.requestVersion, 1);
  assert.equal(row.blocking, false);
  assert.deepEqual(f.read('check_profile_list').profiles.map((profile: CheckProfile) => profile.id), [f.builtin, pending.id, fixedPending.id, legacy.id]);
  assert.equal(f.read('ui_workspace').profiles[0].id, f.builtin);
  assert.throws(() => f.configure([pending.id]), { code: 'PROFILE_NOT_APPROVED' });
  assert.throws(() => propose(['{check}']), { code: 'RUNNER_PROPOSAL_PENDING', details: { profileId: pending.id } });
  assert.throws(() => decide(pending, 'APPROVE', 1, f.qa), { code: 'ROLE_DENIED' });
  const shim = join(f.root, 'check.cmd');
  writeFileSync(shim, '@exit /b 0');
  assert.throws(() => propose([], shim), { code: 'COMMAND_INVALID' });

  const ctx = await f.start();
  const workCheck = (profileId: string) => f.change('work_check_run', { profileId, fence: f.current().fence }, ctx.actor);
  assert.throws(() => workCheck(pending.id), { code: 'PROFILE_NOT_APPROVED' });
  assert.throws(() => workCheck(f.builtin), { code: 'CHECK_ENTRY_UNSUPPORTED' });
  assert.ok(ctx.prompt.includes(legacy.id));
  for (const id of [pending.id, fixedPending.id, f.builtin]) assert.ok(!ctx.prompt.includes(id));
  const next = f.read('issue_get', { issueId: f.issue.id }, ctx.actor).nextActions.find((action: { operation: string }) => action.operation === 'work_check_run');
  assert.equal(next.args.profileId, legacy.id);

  const approved = decide(pending, 'APPROVE');
  assert.equal(approved.state, 'APPROVED');
  assert.equal(approved.version, 2);
  assert.equal(approved.decidedBy, f.human.id);
  assert.deepEqual(f.configure([approved.id]).issue.checkProfileIds, [approved.id]);
  assert.throws(() => decide(pending, 'REJECT'), { code: 'VERSION_CONFLICT', details: { currentVersion: 2 } });
  assert.throws(() => decide(approved, 'REJECT'), { code: 'INVALID_TRANSITION' });
  const rejected = decide(fixedPending, 'REJECT');
  assert.equal(rejected.state, 'REJECTED');
  assert.throws(() => f.configure([rejected.id]), { code: 'PROFILE_NOT_APPROVED' });
  assert.throws(() => workCheck(rejected.id), { code: 'PROFILE_NOT_APPROVED' });
  assert.equal(inbox().entries.length, 0);
  for (let i = 0; i < 5; i++) propose(['-e', `process.exit(${i})`]);
  assert.throws(() => propose(['--version']), { code: 'RUNNER_PROPOSALS_PENDING_LIMIT' });
});

test('runner proposals open as decisions and settings list command states without an add form', () => {
  const route = { dest: 'decisions', workspaceId: 'workspace', entryId: 'proposal', issueId: null, kind: 'RUNNER_PROPOSAL' } as const;
  const { pathname, search } = new URL(routeUrl(route), 'http://localhost');
  assert.deepEqual(parseLocation(pathname, search).route, { ...route, kind: null });
  assert.deepEqual(parseLocation(pathname, `${search}&kind=RUNNER_PROPOSAL`).route, route);
  const entry = { id: 'proposal', kind: 'RUNNER_PROPOSAL', issueId: '', workspaceId: 'workspace', blocking: false, target: { requestId: 'runner', requestVersion: 1, issueVersion: 0, revisionHash: null } } as const;
  assert.deepEqual(groupEntries([entry])[0], { group: 'needs-you', entries: [entry] });
  assert.equal(matchOpenEntry([{ ...entry, id: 'different', target: { ...entry.target, requestId: 'other' } }], entry), null);
  assert.equal(cardChange(runnerCardState(entry, true), runnerCardState(entry, false)), 'changed');
  assert.equal(translate('zh-CN', decisionActionVerb(entry.kind)), '查看检查命令');
  assert.equal(renderSentence({ key: '{name} proposes a check command', values: { name: 'QA' } }, 'zh-CN'), 'QA 提议一条检查命令');

  const card = readFileSync(new URL('../web/RunnerCard.tsx', import.meta.url), 'utf8');
  for (const field of ['runner.command', 'runner.reason', 'runner.proposerName']) assert.ok(card.includes(field));
  assert.match(card, /card\.decide\('check_profile_decide'.*\r?\n\s*workspaceId: entry\.workspaceId, profileId: runner\.profileId, expectedVersion: version, decision/);
  const settings = readFileSync(new URL('../web/WorkspaceViews.tsx', import.meta.url), 'utf8').split('function ChecksSection')[1]!.split('const RUN_STATE_LABEL')[0]!;
  assert.doesNotMatch(settings, /Add a command|check_profile_create|<AsyncForm|<form/);
  assert.match(settings, /data\.profiles\.map/);
});
