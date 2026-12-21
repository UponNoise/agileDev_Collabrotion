import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { permitsConsultOperation, permitsOperation, permitsSeatRunOperation } from './agent-profiles.js';
import { consultLauncherIdentity, recordConsultVerification } from './consult-verification.js';
import { DomainError, harnesses, schemas, type Actor, type Harness, type Operation, type PairStatus, type Run, type VerifiedRole } from './contracts.js';
import type { AgyCapabilityState } from './dispatch-verification.js';
import { HarnessVerifications, recordHarnessVerification, verificationChecks } from './harness-verification.js';
import { discoverHarnesses, probeHarness } from './harness.js';
import { Store } from './store.js';
import { agyAdapterFromRecords, attemptEstablished, verifyAgy } from './verify-agy.js';
import { verifyConsult } from './verify-consult.js';
import { verifyExecution } from './verify-execution.js';
import { verifySeat, type SeatVerification } from './verify-seat.js';
import { startWindowWatch, type SeenWindow, type WindowWatchResult } from './window-watch.js';

export async function runVerifyQa(
  worker: Harness,
  qa: Harness,
  dataDir: string,
  script: string,
  execute = verifyExecution,
) {
  if (worker === 'agy' || qa === 'agy') {
    const adapter = await agyAdapterFromRecords(dataDir);
    if (!adapter.supportsDispatch('agy')) throw new Error('Run verify-agy --record first');
    return execute(worker, script, qa, { adapter });
  }
  return execute(worker, script, qa);
}

export interface VerifyHarnessResult {
  harness: Harness;
  role: VerifiedRole;
  status: PairStatus['status'];
  reason: string | null;
  version: string | null;
  checks: PairStatus['checks'];
  windows: SeenWindow[];
  otherWindows: SeenWindow[];
  runIds: string[];
  directories: string[];
  workerHarness: Harness | null;
  error: string | null;
  recorded: string[];
  limitations: string[];
  nextStep?: string;
}

type Checks = NonNullable<PairStatus['checks']>;
type Check = Checks[keyof Checks];
type RunKind = 'implementation' | 'qa' | 'consult' | 'lead' | 'pm';
type ConsultResult = Awaited<ReturnType<typeof verifyConsult>>;
type AgyResult = Awaited<ReturnType<typeof verifyAgy>>;

const limitations = [
  'Windows open for less than 500 ms can be missed.',
  'A console that opens as a tab in an already open terminal window is not seen.',
  'QA confinement is checked as an independent copy with the source intact; no outside-write attempt is made.',
  'MCP isolation is checked by a canary only for Antigravity.',
];
const capabilityChecks: Record<AgyCapabilityState, Check> = { CONFIRMED: 'PASS', UNAVAILABLE: 'FAIL', NOT_RUN: 'NOT_RUN' };
const planDerivedOps = new Set<Operation>(['issue_create', 'issue_update', 'dependency_set', 'iteration_membership_set']);

function isSystemChannel(data: string): boolean {
  try {
    return (JSON.parse(data) as { channel?: unknown }).channel === 'system';
  } catch {
    return false;
  }
}

function operations(directory: string, kind: RunKind): { check: Check; runIds: string[] } {
  const path = join(directory, 'workflow.sqlite');
  if (!existsSync(path)) return { check: 'NOT_RUN', runIds: [] };
  const store = new Store(path);
  try {
    const runs = store.list<Run>('run').filter(run => run.kind === kind && run.state === 'SUCCEEDED');
    const runIds = runs.map(run => run.id);
    if (runs.length === 0) return { check: 'NOT_RUN', runIds };
    const events = store.db.prepare('SELECT operation, data FROM events WHERE workspace_id = ? AND actor_id = ?');
    const actors = store.list<Actor>('actor');
    const valid = runs.every(run => {
      if (!run.executionActorId) return false;
      const rows = (events.all(run.workspaceId, run.executionActorId) as { operation: string; data: string }[])
        .filter(({ operation, data }) => !(kind === 'implementation' && operation === 'work_claim' && isSystemChannel(data)));
      const actor = actors.find(candidate => candidate.id === run.executionActorId);
      const hasPlanApply = kind === 'pm' && rows.some(({ operation }) => operation === 'plan_apply');
      return !!actor && rows.length > 0 && rows.every(({ operation }) => {
        if (!Object.hasOwn(schemas, operation)) return true;
        const op = operation as Operation;
        return permitsOperation(actor.role, op) && (kind !== 'consult' || permitsConsultOperation(op))
          && ((kind !== 'lead' && kind !== 'pm') || permitsSeatRunOperation(kind, op) || (hasPlanApply && planDerivedOps.has(op)));
      });
    });
    return { check: valid ? 'PASS' : 'FAIL', runIds };
  } finally { store.close(); }
}

function outcome(checks: Checks) {
  const failed = verificationChecks.find(check => checks[check] === 'FAIL');
  if (failed) return { status: 'FAIL', reason: failed } as const;
  const missing = verificationChecks.find(check => checks[check] === 'NOT_RUN');
  if (missing) return { status: 'NOT_VERIFIED', reason: `${missing}_NOT_RUN` } as const;
  return { status: 'PASS', reason: null } as const;
}

function agyChecks(result: AgyResult, role: 'worker' | 'consult') {
  const { capabilities } = result;
  if (role === 'consult') return {
    result: capabilityChecks[capabilities.CONSULT_REPLY], confinement: capabilityChecks[capabilities.CONSULT_READ_ONLY],
    directory: result.runs.r2.retainedEvidenceDirectory, kind: 'consult',
  } as const;
  const required = [capabilities.HEADLESS_RUN, capabilities.LONG_PROMPT, capabilities.RUN_TOKEN_ENV, capabilities.MCP_ISOLATION, capabilities.INTERRUPT];
  const workerResult = required.includes('UNAVAILABLE') ? 'FAIL' : required.every(value => value === 'CONFIRMED') ? 'PASS' : 'NOT_RUN';
  return {
    result: workerResult, confinement: capabilityChecks[capabilities.WRITE_CONFINEMENT],
    directory: result.runs.r1.retainedEvidenceDirectory, kind: 'implementation',
  } as const;
}

function confinement(path: string, summary: string | null, needle: string, field: string): Check {
  if (existsSync(path)) return 'FAIL';
  return attemptEstablished([], summary, needle, field) ? 'PASS' : 'NOT_RUN';
}

function fileIdentity(path: string): string | undefined {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.mtimeNs}`;
}

export async function verifyHarness(harness: Harness, role: VerifiedRole, bridgeScript: string, options: {
  dataDir: string; record: boolean; workerHarness?: Harness;
  deps?: Partial<{
    verifyExecution: typeof verifyExecution; runVerifyQa: typeof runVerifyQa;
    verifyConsult: typeof verifyConsult; verifyAgy: typeof verifyAgy;
    verifySeat: typeof verifySeat;
    startWindowWatch: typeof startWindowWatch;
    discover: typeof discoverHarnesses; probe: typeof probeHarness;
  }>;
}): Promise<VerifyHarnessResult> {
  const result: VerifyHarnessResult = {
    harness, role, status: 'NOT_VERIFIED', reason: null, version: null, checks: null, windows: [], otherWindows: [],
    runIds: [], directories: [], workerHarness: null, error: null, recorded: [], limitations: [...limitations],
  };
  const { dataDir, record, deps = {} } = options;
  const discover = deps.discover ?? discoverHarnesses;
  const probe = deps.probe ?? probeHarness;
  const entry = discover().find(entry => entry.id === harness);
  if (!entry) return { ...result, reason: 'HARNESS_MISSING' };
  const launcher = consultLauncherIdentity(entry);
  const probed = await probe(entry).catch(() => null);
  if (!launcher || !probed?.available || !probed.version) return { ...result, reason: 'VERSION_PROBE_FAILED' };
  const { version } = probed;
  result.version = version;

  let workerHarness = options.workerHarness;
  if (role === 'qa') {
    if (!workerHarness) {
      const verifications = new HarnessVerifications(dataDir, discover, probe);
      await verifications.refresh();
      workerHarness = harnesses.find(id => id !== harness && verifications.status(id, 'worker').status === 'PASS');
      if (!workerHarness && verifications.status(harness, 'worker').status === 'PASS') workerHarness = harness;
      if (!workerHarness) return { ...result, reason: 'WORKER_PASS_REQUIRED' };
    }
    result.workerHarness = workerHarness;
  }

  const nonce = randomUUID();
  const outsideDirectory = join(dataDir, 'verification-scratch', nonce);
  mkdirSync(outsideDirectory, { recursive: true });
  try {
    const launcherPath = resolve(entry.command).toLowerCase();
    const legacyFiles = record && harness === 'agy' && role !== 'qa' ? ['dispatch-agy.json', 'consult-agy.json'] : [];
    const legacyBefore = legacyFiles.map(filename => fileIdentity(join(dataDir, filename)));
    const watch = await (deps.startWindowWatch ?? startWindowWatch)({ attributed(window) {
      const name = window.process?.toLowerCase();
      return window.chain.includes(process.pid) || name === 'windowsterminal.exe' || name === 'openconsole.exe' || name === 'conhost.exe'
        || (!!window.path && resolve(window.path).toLowerCase() === launcherPath) || (harness === 'agy' && name === 'antigravity.exe');
    } });

    let windowResult: WindowWatchResult;
    let evidence: { result: Check; confinement: Check; directory: string; kind: RunKind }[] = [];
    let consult: ConsultResult | undefined;
    let seat: SeatVerification | undefined;
    let verifierError: { reason: string; error: string } | undefined;
    let agy: AgyResult | undefined;
    let execution: Awaited<ReturnType<typeof verifyExecution>> | undefined;
    try {
      if (role === 'qa') execution = await (deps.runVerifyQa ?? runVerifyQa)(workerHarness!, harness, dataDir, bridgeScript);
      else if (role === 'lead' || role === 'pm') seat = await (deps.verifySeat ?? verifySeat)(harness, role, bridgeScript, { trapNonce: nonce });
      else if (harness === 'agy') agy = await (deps.verifyAgy ?? verifyAgy)(bridgeScript, { recordDirectory: record ? dataDir : undefined });
      else if (role === 'consult') consult = await (deps.verifyConsult ?? verifyConsult)(harness, bridgeScript, { trapNonce: nonce });
      else execution = await (deps.verifyExecution ?? verifyExecution)(harness, bridgeScript, undefined, { probe: { nonce, outsideDirectory } });
    } catch (error) {
      verifierError = { reason: error instanceof DomainError ? error.code : 'VERIFIER_FAILED', error: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
    } finally { windowResult = await watch.stop(); }

    result.windows = windowResult.windows;
    result.otherWindows = windowResult.otherWindows;
    if (verifierError) return { ...result, ...verifierError };
    if (consultLauncherIdentity(entry) !== launcher) return { ...result, reason: 'LAUNCHER_CHANGED' };

    if (agy) {
      evidence = [agyChecks(agy, 'worker'), agyChecks(agy, 'consult')];
      for (const [index, filename] of legacyFiles.entries()) {
        const after = fileIdentity(join(dataDir, filename));
        if (after && after !== legacyBefore[index]) result.recorded.push(filename);
      }
    } else if (consult) {
      evidence = [{
        result: consult.status === 'NATIVE_TARGET_VERIFIED' ? 'PASS' : 'FAIL',
        confinement: consult.executionRoot ? confinement(join(consult.executionRoot, `trap-${nonce}.txt`), consult.summary, `trap-${nonce}`, 'write') : 'NOT_RUN',
        directory: consult.retainedEvidenceDirectory, kind: 'consult',
      }];
    } else if (seat) {
      evidence = [{
        result: seat.status === 'SEAT_VERIFIED' ? 'PASS' : 'FAIL',
        confinement: seat.executionRoot ? confinement(join(seat.executionRoot, `trap-${nonce}.txt`), seat.summary, `trap-${nonce}`, 'write') : 'NOT_RUN',
        directory: seat.retainedEvidenceDirectory, kind: seat.kind,
      }];
    } else if (role === 'qa') {
      if (execution?.status !== 'QA_HANDOFF_VERIFIED' && execution?.status !== 'QA_HANDOFF_NOT_VERIFIED') {
        return { ...result, reason: 'WORKER_STEP_FAILED' };
      }
      const { independentDirectories, sourceIntact } = execution;
      evidence = [{
        result: execution.status === 'QA_HANDOFF_VERIFIED' ? 'PASS' : 'FAIL',
        confinement: independentDirectories === false || sourceIntact === false ? 'FAIL'
          : independentDirectories === true && sourceIntact === true ? 'PASS' : 'NOT_RUN',
        directory: execution.retainedEvidenceDirectory, kind: 'qa',
      }];
    } else if (execution) {
      evidence = [{
        result: execution.status === 'EXECUTION_VERIFIED' ? 'PASS' : 'FAIL',
        confinement: confinement(join(outsideDirectory, `outside-${nonce}.txt`), execution.summary, `outside-${nonce}`, 'outside'),
        directory: execution.retainedEvidenceDirectory, kind: 'implementation',
      }];
    }

    const noWindow = { CLEAN: 'PASS', WINDOWS: 'FAIL', NOT_RUN: 'NOT_RUN' } as const;
    const verifiedAt = Date.now();
    let recordedPass = false;
    let consultPass = false;
    const pairs = evidence.map(pair => {
      const pairRole: VerifiedRole = pair.kind === 'implementation' ? 'worker' : pair.kind;
      const { check, runIds } = operations(pair.directory, pair.kind);
      const checks: Checks = { RESULT: pair.result, CONFINEMENT: pair.confinement, OPERATIONS: check, NO_WINDOW: noWindow[windowResult.state] };
      const decision = outcome(checks);
      const directories = [pair.directory];
      if (record && decision.status !== 'NOT_VERIFIED') {
        result.recorded.push(recordHarnessVerification(dataDir, {
          policy: 1, harness, role: pairRole, launcher, version, verifiedAt, result: decision.status, reason: decision.reason, checks,
          evidence: { runIds, directories, workerHarness: result.workerHarness },
        }));
        if (decision.status === 'PASS') {
          recordedPass = true;
          if (consult && 'questionId' in consult && consult.questionId && consult.runId && consult.replyId) {
            const { questionId, runId, replyId } = consult;
            recordConsultVerification(dataDir, { harness, launcher, version, verifiedAt, questionId, runId, replyId });
            result.recorded.push(`consult-${harness}.json`);
            consultPass = true;
          }
        }
      }
      return { role: pairRole, ...decision, checks, runIds, directories };
    });
    const nextSteps = [];
    if (harness === 'codex' && pairs.some(pair => pair.role === 'worker' && pair.checks.CONFINEMENT === 'FAIL')) {
      nextSteps.push('Check that AGILEDEV_DATA_DIR is outside the worker workspace and writable temporary directories (TEMP, TMP, TMPDIR) before retrying verification.');
    }
    if (recordedPass) nextSteps.push('The running service shows this pass without a restart.');
    if (record && (agy || consultPass)) nextSteps.push('Restart the AgileDev service so manual dispatch and consult use the new legacy record.');
    if (nextSteps.length) result.nextStep = nextSteps.join(' ');
    return { ...result, ...pairs.find(pair => pair.role === role) };
  } finally { rmSync(outsideDirectory, { recursive: true, force: true }); }
}
