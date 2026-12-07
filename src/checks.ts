import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Actor, CheckProfile, CheckRun, DomainError, Issue, Run, Snapshot, WorkCheckRun } from './contracts.js';
import { Store, hash } from './store.js';
import { inside } from './paths.js';
import { verifySnapshot } from './snapshots.js';
import { terminateTree } from './execution.js';
import { checkEntryArgs, getCheckProfile } from './acceptance.js';

type CheckKind = 'check' | 'work_check';
type CheckRecord = { kind: 'check'; check: CheckRun } | { kind: 'work_check'; check: WorkCheckRun };

export class CheckExecutor {
  private active = new Map<string, { kind: CheckKind; runId: string; stop(): Promise<boolean>; result: Promise<void> }>();
  private closing = false;
  constructor(private store: Store) {}
  private unsettledChecks(): CheckRecord[] {
    const rows = this.store.db.prepare(`
      SELECT kind,data FROM records WHERE kind IN ('check','work_check')
      AND json_extract(data,'$.state') IN ('QUEUED','RUNNING','UNCERTAIN') ORDER BY kind,rowid
    `).all() as { kind: CheckKind; data: string }[];
    return rows.map(({ kind, data }) => kind === 'check'
      ? { kind, check: JSON.parse(data) as CheckRun }
      : { kind, check: JSON.parse(data) as WorkCheckRun });
  }
  recover() {
    for (const { kind, check } of this.unsettledChecks().filter(({ check }) => check.state === 'RUNNING')) {
      check.state = 'UNCERTAIN'; check.errorCode = 'CHECK_COORDINATOR_LOST'; this.store.put(kind,check,check.workspaceId);
    }
  }
  tick() {
    if (this.closing) return;
    const records = this.unsettledChecks();
    const queued = records.filter(({ check }) => check.state === 'QUEUED');
    let activeCount = records.length - queued.length;
    for (const { kind, check } of queued) {
      if (activeCount >= 2) break;
      const run = this.store.get<Run>('run',check.runId);
      if (run.state !== 'RUNNING') {
        check.state = 'FAILED'; check.errorCode = kind === 'check' ? 'QA_RUN_UNAVAILABLE' : 'WORK_RUN_UNAVAILABLE';
        this.store.put(kind,check,check.workspaceId); continue;
      }
      try {
        if (kind === 'check') this.startQa(check,run);
        else {
          const profile = getCheckProfile(this.store,check.profileId);
          if (profile.hash !== check.profileHash) {
            this.store.put(kind,{ ...check, state: 'FAILED', errorCode: 'CHECK_PROFILE_CHANGED' },check.workspaceId);
            continue;
          }
          this.start(kind,check,run,profile,profile.args);
        }
        activeCount++;
      } catch (error) {
        check.state = 'FAILED'; check.errorCode = error instanceof DomainError ? error.code : 'CHECK_PREPARATION_FAILED';
        this.store.put(kind,check,check.workspaceId);
      }
    }
  }
  private startQa(check: CheckRun, run: Run) {
    const snapshot = this.store.get<Snapshot>('snapshot',check.snapshotId); const profile = getCheckProfile(this.store,check.profileId);
    verifySnapshot(snapshot); verifySnapshot(snapshot,run.executionRoot!,true);
    if (profile.hash !== check.profileHash) throw new DomainError('EVIDENCE_STALE','Check profile changed');
    for (const file of check.testFiles) if (hash(readFileSync(inside(run.executionRoot!,file.path))) !== file.hash) throw new DomainError('EVIDENCE_STALE','QA test file changed before execution');
    const args = check.check === undefined ? profile.args : checkEntryArgs(profile,this.store.get<Issue>('issue',check.issueId).key,check.check);
    this.start('check',check,run,profile,args,{ snapshotId: snapshot.id, validate: () => {
      verifySnapshot(snapshot); verifySnapshot(snapshot,run.executionRoot!,true);
      for (const file of check.testFiles) if (hash(readFileSync(inside(run.executionRoot!,file.path))) !== file.hash) throw new DomainError('EVIDENCE_STALE','QA test changed during execution');
      const current = this.store.get<Issue>('issue',check.issueId);
      if (current.candidate?.id !== check.candidateId || this.store.get<Run>('run',run.id).state !== 'RUNNING') return 'EVIDENCE_STALE';
    } });
  }
  private start(kind: CheckKind, check: WorkCheckRun, run: Run, profile: CheckProfile, args: string[], qa?: { snapshotId: string; validate(): string | undefined }) {
    const allowedEnv = new Set(['PATH','SYSTEMROOT','WINDIR','TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','COMSPEC','PATHEXT','LANG']);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key,value]) => allowedEnv.has(key.toUpperCase()) && value !== undefined)) as Record<string,string>;
    const child = spawn(profile.command,args,{ cwd: run.executionRoot!, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore','pipe','pipe'] });
    check.state = 'RUNNING'; check.startedAt = new Date().toISOString(); check.command = profile.command; check.args = args; check.pid = child.pid;
    this.store.put(kind,check,check.workspaceId);
    let stdout: string | Buffer = qa ? '' : Buffer.alloc(0);
    let stderr: string | Buffer = qa ? '' : Buffer.alloc(0);
    let outputBytes = 0; let errorCode: string | undefined; let termination: Promise<boolean> | undefined; let closed = false;
    const stop = async () => {
      if (closed) return true;
      termination ??= child.pid ? terminateTree(child.pid) : Promise.resolve(false);
      return termination;
    };
    const append = (tail: string | Buffer, data: Buffer) => typeof tail === 'string'
      ? (tail + data.toString()).slice(-65536) : Buffer.concat([tail,data]).subarray(-65536);
    const collect = (data: Buffer, channel: 'stdout' | 'stderr') => {
      outputBytes += data.length;
      if (channel === 'stdout') stdout = append(stdout,data); else stderr = append(stderr,data);
      if (outputBytes > 1048576) { errorCode = 'CHECK_OUTPUT_LIMIT'; void stop(); }
    };
    child.stdout.on('data',data => collect(data,'stdout')); child.stderr.on('data',data => collect(data,'stderr'));
    child.once('error',() => { errorCode = 'CHECK_LAUNCH_FAILED'; });
    const timer = setTimeout(() => { errorCode = 'CHECK_TIMEOUT'; void stop(); },profile.timeoutMs);
    const result = new Promise<void>(done => child.once('close',async code => {
      closed = true; clearTimeout(timer);
      const stopped = termination ? await termination : true;
      if (!this.store.db.open) { done(); return; }
      if (qa) {
        try { const stale = qa.validate(); errorCode ??= stale; }
        catch (error) { errorCode = error instanceof DomainError ? error.code : 'EVIDENCE_STALE'; }
      }
      check.state = !stopped ? 'UNCERTAIN' : code === 0 && !errorCode ? 'PASSED' : 'FAILED';
      check.exitCode = code; check.stdout = stdout.toString(); check.stderr = stderr.toString(); check.errorCode = errorCode; check.finishedAt = new Date().toISOString();
      this.store.put(kind,check,check.workspaceId);
      const actor = this.store.get<Actor>('actor',check.actorId);
      if (qa) this.store.event(check.workspaceId,actor,'qa_check_finished',check.id,{ state: check.state, exitCode: code, snapshotId: qa.snapshotId, errorCode });
      else this.store.event(check.workspaceId,actor,'work_check_finished',check.id,{ state: check.state, exitCode: code, errorCode, runId: run.id });
      this.active.delete(check.id); done();
    }));
    this.active.set(check.id,{ kind, runId: run.id, stop, result });
  }
  async cancelRun(runId: string) {
    let confirmed = true;
    for (const { kind, check } of this.unsettledChecks().filter(({ check }) => check.runId === runId && check.state === 'QUEUED')) {
      check.state = 'FAILED'; check.errorCode = kind === 'check' ? 'QA_RUN_STOPPED' : 'WORK_RUN_STOPPED'; this.store.put(kind,check,check.workspaceId);
    }
    for (const [id,check] of [...this.active].filter(([,c]) => c.runId === runId)) {
      const stopped = await check.stop();
      let timer: NodeJS.Timeout | undefined;
      const settled = stopped && await Promise.race([check.result.then(() => true),new Promise<false>(done => { timer = setTimeout(() => done(false),2000); })]);
      if (timer) clearTimeout(timer);
      if (!settled) {
        confirmed = false; const record = this.store.get<WorkCheckRun>(check.kind,id);
        record.state = 'UNCERTAIN'; record.errorCode = 'CHECK_STOP_UNCONFIRMED'; this.store.put(check.kind,record,record.workspaceId);
      }
    }
    if (this.unsettledChecks().some(({ check }) => check.runId === runId && check.state === 'UNCERTAIN')) confirmed = false;
    return confirmed;
  }
  async close() {
    this.closing = true;
    for (const runId of new Set([...this.active.values()].map(c => c.runId))) await this.cancelRun(runId);
  }
}
