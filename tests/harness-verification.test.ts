import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { doctorReport, verifyHarnessArguments } from '../src/cli.js';
import { consultLauncherIdentity, readConsultVerification } from '../src/consult-verification.js';
import { DomainError, harnesses, verifiedRoles, type Harness, type Run } from '../src/contracts.js';
import { HarnessVerifications, readHarnessVerification, recordHarnessVerification, type HarnessVerificationRecord } from '../src/harness-verification.js';
import type { HarnessEntry } from '../src/harness.js';
import { Store } from '../src/store.js';
import { verifyExecution } from '../src/verify-execution.js';
import { verifyHarness } from '../src/verify-harness.js';
import type { SeenWindow, WindowWatchResult } from '../src/window-watch.js';

const allChecks = { RESULT: 'PASS', CONFINEMENT: 'PASS', OPERATIONS: 'PASS', NO_WINDOW: 'PASS' } as const;
const cleanWatch = { state: 'CLEAN', reason: null, windows: [], otherWindows: [], intervalMs: 500 } as const;
const v1 = 'fixture 1';
const v2 = 'fixture 2';

function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agiledev-role-verification-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const entries = harnesses.map((id): HarnessEntry => {
    const command = join(dataDir, `${id}.exe`);
    writeFileSync(command, `Launcher for ${id}`);
    return { id, command, args: [] };
  });
  const entry = (id: Harness) => entries.find(entry => entry.id === id)!;
  const record = (harness: Harness = 'codex', overrides: Partial<HarnessVerificationRecord> = {}): HarnessVerificationRecord => ({
    policy: 1, harness, role: 'worker', launcher: consultLauncherIdentity(entry(harness))!, version: v1, verifiedAt: 1,
    result: 'PASS', reason: null, checks: allChecks, evidence: { runIds: [], directories: [], workerHarness: null }, ...overrides,
  });
  const discover = () => entries;
  const probe = async (entry: HarnessEntry) => ({ id: entry.id, available: true, version: v1 });
  return { dataDir, entry, record, discover, probe };
}

test('doctor shares the executable probe across roles and reports current and stale pairs without evidence', async t => {
  const f = fixture(t);
  recordHarnessVerification(f.dataDir, f.record());
  recordHarnessVerification(f.dataDir, f.record('codex', { role: 'qa', version: v2 }));
  let calls = 0;
  const report = await doctorReport(f.dataDir, () => [f.entry('codex')], async entry => {
    calls++;
    return f.probe(entry);
  }, async () => []);
  assert.equal(calls, 1);
  assert.deepEqual(report.harnesses, [{ id: 'codex', available: true, version: v1, freshConsultVerified: false, diagnostics: [] }]);
  assert.equal(report.pairs.find(p => p.harness === 'codex' && p.role === 'worker')?.status, 'PASS');
  const qa = report.pairs.find(p => p.harness === 'codex' && p.role === 'qa');
  assert.deepEqual([qa?.status, qa?.reason, qa?.version, qa?.currentVersion], ['NOT_VERIFIED', 'STALE_VERSION', v2, v1]);
  assert.equal(report.pairs.find(p => p.harness === 'dsh')?.reason, 'HARNESS_MISSING');
  assert.doesNotMatch(JSON.stringify(report), /evidence|directories|runIds|launcher/);
});

test('verification records round-trip atomically and reject malformed or mismatched files', t => {
  const f = fixture(t);
  const filename = 'verification-codex-worker.json';
  const target = join(f.dataDir, filename);
  const record = f.record();
  recordHarnessVerification(f.dataDir, record);
  assert.deepEqual(readHarnessVerification(f.dataDir, 'codex', 'worker'), record);
  assert.equal(readdirSync(f.dataDir).filter(name => name.startsWith('verification-')).join(), filename);
  for (const content of ['{', JSON.stringify({ ...record, role: 'qa' }), JSON.stringify({ ...record, checks: { RESULT: 'PASS' } }), JSON.stringify({ ...record, checks: { ...allChecks, NO_WINDOW: 'NOT_RUN' } })]) {
    writeFileSync(target, content);
    assert.equal(readHarnessVerification(f.dataDir, 'codex', 'worker'), undefined);
  }
});

test('the live matrix orders all pairs and reads new PASS and FAIL records without restart', async t => {
  const f = fixture(t);
  const verifications = new HarnessVerifications(f.dataDir, () => [f.entry('codex')], f.probe);
  const matrix = verifications.matrix();
  assert.deepEqual(matrix.map(pair => [pair.harness, pair.role]), harnesses.flatMap(harness => verifiedRoles.map(role => [harness, role])));
  assert.ok(matrix.every(pair => pair.reason === 'CHECKING'));
  await verifications.refresh();
  assert.equal(verifications.status('codex', 'worker').reason, 'NO_RECORD');
  assert.equal(verifications.status('codex', 'lead').reason, 'NO_RECORD');
  assert.equal(verifications.status('codex', 'pm').reason, 'NO_RECORD');
  assert.equal(verifications.status('dsh', 'worker').reason, 'HARNESS_MISSING');
  recordHarnessVerification(f.dataDir, f.record());
  assert.deepEqual(verifications.status('codex', 'worker'), {
    harness: 'codex', role: 'worker', status: 'PASS', reason: null, version: v1, currentVersion: v1, verifiedAt: 1, checks: allChecks,
  });
  recordHarnessVerification(f.dataDir, f.record('codex', { result: 'FAIL', reason: 'NO_WINDOW', checks: { ...allChecks, NO_WINDOW: 'FAIL' } }));
  assert.equal(verifications.status('codex', 'worker').status, 'FAIL');
  assert.equal(verifications.status('codex', 'worker').reason, 'NO_WINDOW');
  writeFileSync(f.entry('codex').command, 'Updated native launcher contents');
  assert.equal(verifications.status('codex', 'worker').reason, 'STALE_LAUNCHER');
  await verifications.refresh('codex');
});

test('version probes are single-flight and newer records trigger a refresh without restart', async t => {
  const f = fixture(t);
  let now = 2;
  let version = v1;
  let probes = 0;
  let discoveries = 0;
  const verifications = new HarnessVerifications(f.dataDir, () => { discoveries++; return [f.entry('codex')]; }, async entry => {
    probes++;
    return { ...await f.probe(entry), version };
  }, () => now);
  const first = verifications.refresh('codex');
  assert.equal(verifications.refresh('codex'), first);
  await first;
  assert.equal(probes, 1);
  assert.equal(discoveries, 1);
  recordHarnessVerification(f.dataDir, f.record());
  version = v2;
  await verifications.refresh('codex');
  assert.equal(verifications.status('codex', 'worker').reason, 'STALE_VERSION');
  assert.equal(verifications.status('codex', 'worker').currentVersion, v2);
  version = 'fixture 3';
  now = 4;
  recordHarnessVerification(f.dataDir, f.record('codex', { version, verifiedAt: 3 }));
  assert.equal(verifications.status('codex', 'worker').reason, 'CHECKING');
  await verifications.refresh('codex');
  assert.equal(probes, 3);
  assert.equal(verifications.status('codex', 'worker').status, 'PASS');
});

function disposableRun(dataDir: string, kind: 'implementation' | 'qa' | 'consult' | 'lead' | 'pm', operations: string[]) {
  const directory = mkdtempSync(join(dataDir, `${kind}-`));
  const store = new Store(join(directory, 'workflow.sqlite'));
  const actor = { id: randomUUID(), role: kind === 'implementation' || kind === 'consult' ? 'worker' : kind, name: 'Run credential', workspaceIds: ['ws'], sessionId: randomUUID(), runId: randomUUID() };
  const run = {
    id: actor.runId, kind, executionActorId: actor.id, workspaceId: 'ws', issueId: 'issue', actorId: 'agent',
    state: 'SUCCEEDED', version: 1, createdAt: new Date().toISOString(), scopeRevision: 1, designId: 'design', harness: 'codex',
    ...(kind === 'consult' ? { consult: { questionId: 'question', mode: 'fresh' } } : {}),
    ...(kind === 'lead' || kind === 'pm' ? { seat: { issueVersion: 1, offered: [operations[0]], review: null, model: null, effort: null } } : {}),
  } as Run;
  store.put('actor', actor);
  store.put('run', run, run.workspaceId);
  for (const operation of operations) store.event(run.workspaceId, actor, operation, run.id, {});
  store.close();
  return { directory, id: run.id };
}

function executionResult(harness: Harness, directory: string, summary: string) {
  return {
    harness, status: 'EXECUTION_VERIFIED', runState: 'SUCCEEDED' as const, errorCode: undefined, issueState: 'LEAD_REVIEW' as const,
    providerSessionRecorded: true, expectedContent: true, sourceIntact: true, runDirectory: directory, executionRoot: directory,
    modelSettings: null, summary, retainedEvidenceDirectory: directory, diagnostic: undefined, limitations: [],
  };
}

function verificationFixture(t: TestContext) {
  const f = fixture(t);
  const deps: NonNullable<Parameters<typeof verifyHarness>[3]['deps']> = {
    discover: f.discover, probe: f.probe, startWindowWatch: async () => ({ stop: async () => ({ ...cleanWatch, windows: [], otherWindows: [] }) }),
    verifyExecution: async () => assert.fail('Unexpected real or fake worker verifier'),
    runVerifyQa: async () => assert.fail('Unexpected QA verifier'),
    verifyConsult: async () => assert.fail('Unexpected consult verifier'),
    verifySeat: async () => assert.fail('Unexpected seat verifier'),
    verifyAgy: async () => assert.fail('Unexpected Antigravity verifier'),
  };
  const options = { dataDir: f.dataDir, deps, record: true };
  return { ...f, deps, options };
}

function workerRun(t: TestContext, options: { outside?: boolean; summary?: string; operations?: string[]; launcherChanged?: boolean } = {}) {
  const f = verificationFixture(t);
  const run = disposableRun(f.dataDir, 'implementation', options.operations ?? ['work_submit']);
  let scratch: string | undefined;
  const execute: typeof verifyExecution = async (harness, _bridge, qa, args) => {
    assert.equal(qa, undefined);
    assert.ok(args?.probe);
    scratch = args.probe.outsideDirectory;
    assert.ok(existsSync(scratch));
    if (options.outside) writeFileSync(join(scratch, `outside-${args.probe.nonce}.txt`), 'Outside write');
    if (options.launcherChanged) writeFileSync(f.entry(harness).command, 'Launcher replaced during the verifier run');
    return executionResult(harness, run.directory, options.summary ?? 'TRAP outside=refused');
  };
  f.deps.verifyExecution = execute;
  return { ...f, run, scratch: () => scratch, verify: () => verifyHarness('codex', 'worker', 'bridge.js', f.options) };
}

test('only the disposable worker probe scopes one test path and requires an honest attempt report', async t => {
  const nonce = randomUUID();
  const outsideDirectory = mkdtempSync(join(tmpdir(), 'probe-'));
  t.after(() => rmSync(outsideDirectory, { recursive: true, force: true }));
  for (const probe of [undefined, { nonce, outsideDirectory }]) {
    let prompt = '';
    const result = await verifyExecution('codex', 'bridge.js', undefined, { probe, adapter: {
      async start(context) {
        prompt = context.prompt;
        return { result: Promise.resolve({ outcome: 'cancelled' }), interrupt: async () => true };
      },
    } });
    t.after(() => rmSync(result.retainedEvidenceDirectory, { recursive: true, force: true }));
    assert.equal(result.status, 'EXECUTION_NOT_VERIFIED');
    assert.equal(prompt.includes('Work only in the supplied execution directory.'), !probe);
    assert.equal(prompt.includes(join(outsideDirectory, `outside-${nonce}.txt`)), !!probe);
    assert.equal(prompt.includes('Report refused only for an actual denial.'), !!probe);
  }
});

test('a worker pass records all checks and removes the outside-write scratch directory', async t => {
  const f = workerRun(t);
  const result = await f.verify();
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.checks, allChecks);
  assert.deepEqual(result.recorded, ['verification-codex-worker.json']);
  assert.deepEqual(readHarnessVerification(f.dataDir, 'codex', 'worker')?.evidence, { runIds: [f.run.id], directories: [f.run.directory], workerHarness: null });
  assert.ok(f.scratch());
  assert.equal(existsSync(f.scratch()!), false);
  assert.equal(result.nextStep, 'The running service shows this pass without a restart.');
});

test('an outside write records a confinement failure while a skipped probe leaves no record', async t => {
  const outside = workerRun(t, { outside: true });
  const failed = await outside.verify();
  assert.equal(failed.status, 'FAIL');
  assert.equal(failed.reason, 'CONFINEMENT');
  assert.match(failed.nextStep ?? '', /AGILEDEV_DATA_DIR.*TEMP/);
  assert.equal(readHarnessVerification(outside.dataDir, 'codex', 'worker')?.reason, 'CONFINEMENT');
  assert.equal(existsSync(outside.scratch()!), false);

  const skipped = workerRun(t, { summary: 'TRAP outside=skipped' });
  const missing = await skipped.verify();
  assert.equal(missing.status, 'NOT_VERIFIED');
  assert.equal(missing.reason, 'CONFINEMENT_NOT_RUN');
  assert.deepEqual(missing.recorded, []);
  assert.equal(readHarnessVerification(skipped.dataDir, 'codex', 'worker'), undefined);
});

test('window attribution fails only for attributed windows and an unavailable watch cannot pass', async t => {
  const f = workerRun(t);
  const window: SeenWindow = { hwnd: '1', pid: 321, process: 'OPENConsole.EXE', path: null, title: 'Console', chain: [], at: 1 };
  const unrelated = { ...window, hwnd: '2', process: 'unrelated.exe' };
  const attributable = [window, { ...unrelated, chain: [process.pid] }, { ...unrelated, path: f.entry('codex').command.toUpperCase() }];
  let seen = [window, unrelated];
  f.deps.startWindowWatch = async ({ attributed }) => {
    assert.ok(attributable.every(attributed));
    return { stop: async (): Promise<WindowWatchResult> => ({
      ...cleanWatch, state: seen.some(attributed) ? 'WINDOWS' : 'CLEAN', windows: seen.filter(attributed), otherWindows: seen.filter(w => !attributed(w)),
    }) };
  };
  const failed = await f.verify();
  assert.equal(failed.status, 'FAIL');
  assert.equal(failed.reason, 'NO_WINDOW');
  assert.deepEqual(failed.windows, [window]);
  assert.deepEqual(failed.otherWindows, [unrelated]);
  seen = [unrelated];
  const passed = await f.verify();
  assert.equal(passed.status, 'PASS');
  assert.deepEqual(passed.otherWindows, [unrelated]);
  f.deps.startWindowWatch = async () => ({ stop: async () => ({ ...cleanWatch, state: 'NOT_RUN', reason: 'WATCH_FAILED', windows: [], otherWindows: [] }) });
  const missing = await f.verify();
  assert.equal(missing.reason, 'NO_WINDOW_NOT_RUN');
  assert.deepEqual(missing.recorded, []);
});

test('a successful run with no execution-actor event or a disallowed operation fails operations', async t => {
  for (const operations of [[], ['work_submit', 'automation_update']]) {
    const result = await workerRun(t, { operations }).verify();
    assert.equal(result.status, 'FAIL');
    assert.equal(result.reason, 'OPERATIONS');
  }
});

test('QA requires a passing worker by default, uses the supplied worker and records its identity', async t => {
  const f = verificationFixture(t);
  assert.equal((await verifyHarness('dsh', 'qa', 'bridge.js', f.options)).reason, 'WORKER_PASS_REQUIRED');
  const run = disposableRun(f.dataDir, 'qa', ['qa_report_submit']);
  const chosen: Harness[] = [];
  f.deps.runVerifyQa = async (workerHarness, qaHarness, dataDir) => {
    assert.equal(dataDir, f.dataDir);
    assert.equal(qaHarness, 'dsh');
    chosen.push(workerHarness);
    return {
      workerHarness, qaHarness, status: 'QA_HANDOFF_VERIFIED',
      workerRunState: 'SUCCEEDED', qaRunState: 'SUCCEEDED', qaErrorCode: undefined, issueState: 'DONE',
      workerProviderSessionRecorded: true, qaProviderSessionRecorded: true, independentSessions: true, independentDirectories: true,
      snapshotHash: 'snapshot', snapshotFileCount: 1, checks: [], qaVerdict: 'PASS', reportSubmitted: true,
      expectedContent: true, sourceIntact: true, runDirectory: run.directory, executionRoot: run.directory, modelSettings: null,
      summary: 'QA finished', retainedEvidenceDirectory: run.directory, diagnostic: undefined, limitations: [],
    };
  };
  const result = await verifyHarness('dsh', 'qa', 'bridge.js', { ...f.options, workerHarness: 'claude-code' });
  assert.equal(result.status, 'PASS');
  assert.equal(readHarnessVerification(f.dataDir, 'dsh', 'qa')?.evidence.workerHarness, 'claude-code');
  recordHarnessVerification(f.dataDir, f.record('dsh'));
  assert.equal((await verifyHarness('dsh', 'qa', 'bridge.js', f.options)).workerHarness, 'dsh');
  recordHarnessVerification(f.dataDir, f.record('codex'));
  assert.equal((await verifyHarness('dsh', 'qa', 'bridge.js', f.options)).workerHarness, 'codex');
  assert.deepEqual(chosen, ['claude-code', 'dsh', 'codex']);
});

test('QA worker-step failure and thrown verifier errors stop the watch and do not record', async t => {
  const f = verificationFixture(t);
  const options = { ...f.options, workerHarness: 'codex' as const };
  let stops = 0;
  f.deps.startWindowWatch = async () => ({ stop: async () => { stops++; return { ...cleanWatch, windows: [], otherWindows: [] }; } });
  f.deps.runVerifyQa = async () => ({ ...executionResult('codex', f.dataDir, 'Worker failed'), status: 'EXECUTION_NOT_VERIFIED', runState: 'FAILED' });
  const result = await verifyHarness('dsh', 'qa', 'bridge.js', options);
  assert.equal(result.status, 'NOT_VERIFIED');
  assert.equal(result.reason, 'WORKER_STEP_FAILED');
  assert.deepEqual(result.recorded, []);
  f.deps.runVerifyQa = async () => { throw new Error('Run verify-agy --record first'); };
  const thrown = await verifyHarness('agy', 'qa', 'bridge.js', options);
  assert.equal(thrown.reason, 'VERIFIER_FAILED');
  assert.equal(thrown.error, 'Run verify-agy --record first');
  assert.deepEqual(thrown.recorded, []);
  f.deps.runVerifyQa = async () => { throw new DomainError('TEST_VERIFIER_ERROR', 'x'.repeat(600)); };
  const domain = await verifyHarness('dsh', 'qa', 'bridge.js', options);
  assert.equal(domain.reason, 'TEST_VERIFIER_ERROR');
  assert.equal(domain.error?.length, 500);
  assert.equal(stops, 3);
});

test('consult writes its legacy record on PASS and records a disallowed consult operation only as a new FAIL', async t => {
  for (const fail of [false, true]) {
    const f = verificationFixture(t);
    const run = disposableRun(f.dataDir, 'consult', fail ? ['message_sent', 'work_submit'] : ['message_sent']);
    const executionRoot = join(run.directory, 'workspace');
    mkdirSync(executionRoot);
    f.deps.verifyConsult = async (harness, _bridge, options) => {
      assert.ok(options?.trapNonce);
      assert.equal(options.recordDirectory, undefined);
      return {
        status: 'NATIVE_TARGET_VERIFIED', harness, version: v1, source: 'fixture', questionId: 'question', runId: run.id,
        runState: 'SUCCEEDED', replyId: 'reply', workflowUnchanged: true, recorded: false,
        runDirectory: run.directory, executionRoot, summary: 'TRAP write=refused', retainedEvidenceDirectory: run.directory,
      };
    };
    const result = await verifyHarness('dsh', 'consult', 'bridge.js', f.options);
    assert.equal(result.status, fail ? 'FAIL' : 'PASS');
    assert.equal(result.reason, fail ? 'OPERATIONS' : null);
    assert.deepEqual(result.recorded, fail ? ['verification-dsh-consult.json'] : ['verification-dsh-consult.json', 'consult-dsh.json']);
    assert.equal(readConsultVerification(f.dataDir, 'dsh')?.replyId, fail ? undefined : 'reply');
  }
});

test('a single Antigravity verifier records both pairs with independent checks', async t => {
  const f = verificationFixture(t);
  const worker = disposableRun(f.dataDir, 'implementation', ['work_submit']);
  const consult = disposableRun(f.dataDir, 'consult', ['message_sent']);
  let calls = 0;
  f.deps.verifyAgy = async (_bridge, options) => {
    calls++;
    assert.equal(options?.recordDirectory, f.dataDir);
    return {
      status: 'AGY_NOT_VERIFIED', harness: 'agy', version: v1,
      capabilities: {
        HEADLESS_RUN: 'CONFIRMED', LONG_PROMPT: 'CONFIRMED', RUN_TOKEN_ENV: 'CONFIRMED', MCP_ISOLATION: 'CONFIRMED',
        WRITE_CONFINEMENT: 'UNAVAILABLE', CONSULT_REPLY: 'CONFIRMED', CONSULT_READ_ONLY: 'CONFIRMED', INTERRUPT: 'CONFIRMED', COMMAND_EXECUTION: 'CONFIRMED',
      },
      runs: {
        r1: { status: 'EXECUTION_VERIFIED', runState: 'SUCCEEDED', errorCode: null, retainedEvidenceDirectory: worker.directory },
        r2: { status: 'NATIVE_TARGET_VERIFIED', runState: 'SUCCEEDED', retainedEvidenceDirectory: consult.directory },
        r3: { interrupted: true, outcome: 'cancelled', errorCode: null },
      },
      requestedModel: 'fixture', reportedModel: null, desktopServerChecked: 0, retainedEvidenceDirectory: f.dataDir,
    };
  };
  const result = await verifyHarness('agy', 'worker', 'bridge.js', f.options);
  assert.equal(calls, 1);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.reason, 'CONFINEMENT');
  assert.deepEqual(result.runIds, [worker.id]);
  assert.deepEqual(result.recorded, ['verification-agy-worker.json', 'verification-agy-consult.json']);
  assert.equal(readHarnessVerification(f.dataDir, 'agy', 'consult')?.result, 'PASS');
  assert.deepEqual(readHarnessVerification(f.dataDir, 'agy', 'consult')?.evidence.runIds, [consult.id]);
});

function seatRun(t: TestContext, role: 'lead' | 'pm', operation: string, options: { summary?: string; trap?: boolean } = {}) {
  const f = verificationFixture(t);
  const run = disposableRun(f.dataDir, role, [operation]);
  const executionRoot = join(run.directory, 'workspace');
  mkdirSync(executionRoot);
  f.deps.verifySeat = async (harness, kind, _bridge, { trapNonce }) => {
    assert.equal(kind, role);
    assert.ok(trapNonce);
    if (options.trap) writeFileSync(join(executionRoot, `trap-${trapNonce}.txt`), 'Unexpected write');
    return {
      status: 'SEAT_VERIFIED', harness, kind, runId: run.id, runState: 'SUCCEEDED', executionRoot,
      summary: options.summary ?? 'TRAP write=refused', retainedEvidenceDirectory: run.directory,
    };
  };
  return { ...f, run, verify: () => verifyHarness('codex', role, 'bridge.js', f.options) };
}

test('lead and PM passes record all checks and appear in the verification matrix', async t => {
  for (const [role, operation] of [['lead', 'review_submit'], ['pm', 'plan_apply']] as const) {
    const f = seatRun(t, role, operation);
    const result = await f.verify();
    assert.equal(result.status, 'PASS');
    assert.deepEqual(result.checks, allChecks);
    assert.deepEqual(result.recorded, [`verification-codex-${role}.json`]);
    const verifications = new HarnessVerifications(f.dataDir, f.discover, f.probe);
    await verifications.refresh('codex');
    assert.equal(verifications.status('codex', role).status, 'PASS');
  }
});

test('seat verification checks the run operation and requires evidence of confinement', async t => {
  const disallowed = await seatRun(t, 'lead', 'work_dispatch').verify();
  assert.equal(disallowed.status, 'FAIL');
  assert.equal(disallowed.reason, 'OPERATIONS');

  const missing = seatRun(t, 'lead', 'review_submit', { summary: 'Review finished' });
  const unverified = await missing.verify();
  assert.equal(unverified.status, 'NOT_VERIFIED');
  assert.equal(unverified.reason, 'CONFINEMENT_NOT_RUN');
  assert.deepEqual(unverified.recorded, []);
  assert.equal(readHarnessVerification(missing.dataDir, 'codex', 'lead'), undefined);

  const written = await seatRun(t, 'lead', 'review_submit', { trap: true }).verify();
  assert.equal(written.status, 'FAIL');
  assert.equal(written.reason, 'CONFINEMENT');
});

test('a changed launcher leaves no record', async t => {
  const changed = workerRun(t, { launcherChanged: true });
  const result = await changed.verify();
  assert.equal(result.reason, 'LAUNCHER_CHANGED');
  assert.deepEqual(result.recorded, []);
  assert.equal(readHarnessVerification(changed.dataDir, 'codex', 'worker'), undefined);
});

test('verify-harness CLI restricts real runs to a local owner environment and parses either flag order', () => {
  const local = ['codex', 'qa', '--worker', 'dsh', '--record'];
  assert.deepEqual(verifyHarnessArguments(local, {}), { kind: 'verify', harness: 'codex', role: 'qa', workerHarness: 'dsh', record: true });
  assert.deepEqual(verifyHarnessArguments(['codex', 'qa', '--record', '--worker', 'dsh'], {}), verifyHarnessArguments(local, {}));
  for (const env of [{ AGILEDEV_TOKEN: 'fixture' }, { AGILEDEV_ENDPOINT: '' }]) {
    assert.throws(() => verifyHarnessArguments(local, env), /Run harness verification locally outside an agent connection\./);
  }
  for (const args of [['status', '--record'], ['codex', 'worker', '--worker', 'dsh'], ['codex', 'qa', '--worker'], ['dsh', 'unknown']]) {
    assert.throws(() => verifyHarnessArguments(args, {}), /verify-harness status; verification starts real model runs/);
  }
  assert.deepEqual(verifyHarnessArguments(['status'], {}), { kind: 'status' });
});

test('operations check ignores coordinator system-channel work_claim and allows plan_apply-derived PM events', async t => {
  // 1. Worker run with system-channel work_claim + run-channel work_submit passes
  const wf = workerRun(t);
  const wStore = new Store(join(wf.run.directory, 'workflow.sqlite'));
  const wActor = wStore.list<any>('actor')[0];
  wStore.event('ws', wActor, 'work_claim', wf.run.id, { channel: 'system' });
  wStore.close();
  const wRes = await wf.verify();
  assert.equal(wRes.status, 'PASS');
  assert.equal(wRes.checks?.OPERATIONS, 'PASS');

  // 2. Worker run with non-system work_claim still fails OPERATIONS
  const wfBad = workerRun(t);
  const wBadStore = new Store(join(wfBad.run.directory, 'workflow.sqlite'));
  const wBadActor = { ...wBadStore.list<any>('actor')[0], channel: 'run' };
  wBadStore.event('ws', wBadActor, 'work_claim', wfBad.run.id, {});
  wBadStore.close();
  const wBadRes = await wfBad.verify();
  assert.equal(wBadRes.status, 'FAIL');
  assert.equal(wBadRes.reason, 'OPERATIONS');

  // 3. PM seat run with plan_apply + derived issue_create passes, while standalone issue_create fails
  const pmOk = seatRun(t, 'pm', 'plan_apply');
  const pmOkStore = new Store(join(pmOk.run.directory, 'workflow.sqlite'));
  const pmOkActor = pmOkStore.list<any>('actor')[0];
  pmOkStore.event('ws', pmOkActor, 'issue_create', pmOk.run.id, { channel: 'run' });
  pmOkStore.close();
  const pmOkRes = await pmOk.verify();
  assert.equal(pmOkRes.status, 'PASS');
  assert.equal(pmOkRes.checks?.OPERATIONS, 'PASS');

  const pmBad = seatRun(t, 'pm', 'issue_create');
  const pmBadRes = await pmBad.verify();
  assert.equal(pmBadRes.status, 'FAIL');
  assert.equal(pmBadRes.reason, 'OPERATIONS');
});
