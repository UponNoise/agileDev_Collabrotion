import { randomUUID } from 'node:crypto';
import { activePauses, automationActor, automationEnabledSince, automationSettings, seatProblems } from './automation.js';
import { DomainError, liveRunStates, seatRoles, type Actor, type AutomationPause, type AutomationSettings, type AutomationStep, type Issue, type Run, type SeatRole, type Workspace } from './contracts.js';
import type { HarnessVerificationProvider } from './harness-verification.js';
import { planCoverage } from './planning.js';
import { inScopeChildren } from './scope.js';
import { ancestorHeldOrAbandoned, descendants, effectivePriority, rootIssue } from './hierarchy.js';
import { queueSeatRun } from './seat-runs.js';
import { canonical, type Store } from './store.js';
import type { Workflow } from './workflow.js';

export const automationSweepMs = 30000;
export const automationWindowMs = 86400000;

type EnabledSince = NonNullable<ReturnType<typeof automationEnabledSince>>;
type DispatchArgs = { designId: string; scopeRevision: number; workspaceId: string; issueId: string; expectedVersion: number };
type Brief = {
  nextActions: { operation: string; args: DispatchArgs }[];
  waitingOn: { role: string } | null;
};

const errorCode = (error: unknown) => error instanceof DomainError ? error.code : 'DRIVER_ERROR';
const stopped = (issue: Issue) => issue.state === 'DONE' || issue.state === 'ABANDONED' || issue.state === 'ON_HOLD';

export class FlowDriver {
  private lastSequence: number | undefined;
  private lastEvaluation = 0;

  constructor(
    private store: Store,
    private flow: Workflow,
    private verification: HarnessVerificationProvider,
    private now: () => number,
  ) {}

  tick(): void {
    const { sequence } = this.store.db.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events').get() as { sequence: number };
    const now = this.now();
    if (sequence === this.lastSequence && now - this.lastEvaluation < automationSweepMs) return;
    this.lastSequence = sequence;
    this.lastEvaluation = now;
    for (const workspace of this.store.list<Workspace>('workspace')) {
      const settings = automationSettings(this.store, workspace.id);
      if (settings.enabled) this.evaluateWorkspace(settings);
    }
  }

  private evaluateWorkspace(settings: AutomationSettings) {
    const { workspaceId, seats, limits } = settings;
    const actor = automationActor(this.store, workspaceId);
    const since = automationEnabledSince(this.store, workspaceId);
    const problemsByRole = seatProblems(this.store, workspaceId, settings, (harness, role) => this.verification.status(harness, role));
    const pauses = activePauses(this.store, workspaceId);
    const blocked = new Set<SeatRole>();
    for (const role of seatRoles) {
      const problems = seats[role] ? problemsByRole[role] : ['SEAT_MISSING'];
      const existing = pauses.filter(pause => pause.reason === 'SEAT_UNAVAILABLE' && pause.detail.role === role);
      if (problems.length) {
        blocked.add(role);
        if (existing.some(pause => canonical(pause.detail.problems) === canonical(problems))) continue;
        for (const pause of existing) this.endPause(pause, actor);
        this.pause(workspaceId, null, 'SEAT_UNAVAILABLE', { role, problems });
      } else {
        for (const pause of existing) this.endPause(pause, actor);
      }
    }
    if (this.dailyLimitReached(actor, workspaceId, limits.dailyRuns) || !since) return;

    const orderedIssues = this.store.list<Issue>('issue', workspaceId).sort((a, b) => {
      const eff = effectivePriority(this.store, a) - effectivePriority(this.store, b);
      if (eff !== 0) return eff;
      if (a.priority !== b.priority) return a.priority - b.priority;
      const aBlocked = a.dependencies.some(dep => this.store.get<Issue>('issue', dep).state !== 'DONE') ? 1 : 0;
      const bBlocked = b.dependencies.some(dep => this.store.get<Issue>('issue', dep).state !== 'DONE') ? 1 : 0;
      if (aBlocked !== bBlocked) return aBlocked - bBlocked;
      return a.key.localeCompare(b.key);
    });
    for (const { id } of orderedIssues) {
      let started: boolean;
      try {
        started = this.store.db.transaction(() => this.evaluateIssue(actor, this.store.get<Issue>('issue', id), settings, since, blocked)).immediate();
      } catch (error) {
        this.pause(workspaceId, this.store.get<Issue>('issue', id), 'STEP_REFUSED', { operation: 'evaluate', code: errorCode(error) });
        continue;
      }
      if (started && this.dailyLimitReached(actor, workspaceId, limits.dailyRuns)) return;
    }
  }

  private dailyLimitReached(actor: Actor, workspaceId: string, limit: number) {
    const cutoff = this.now() - automationWindowMs;
    const runs = this.store.list<Run>('run', workspaceId).filter(run => run.automation === true && Date.parse(run.createdAt) > cutoff);
    const existing = activePauses(this.store, workspaceId).find(pause => pause.reason === 'DAILY_LIMIT');
    if (runs.length >= limit) {
      if (!existing) this.pause(workspaceId, null, 'DAILY_LIMIT', { limit });
      return true;
    }
    if (existing) this.endPause(existing, actor);
    return false;
  }

  private eligible(issue: Issue, since: EnabledSince) {
    if (['IN_PROGRESS', 'LEAD_REVIEW', 'QA_TEST', 'LEAD_REJECTED', 'QA_REJECTED'].includes(issue.state)) {
      return true;
    }
    const root = rootIssue(this.store, issue);
    const familyIds = [root.id, ...descendants(this.store, root).map(item => item.id)];
    const placeholders = familyIds.map(() => '?').join(', ');
    return !!this.store.db.prepare(`
      SELECT 1 FROM events AS event
      JOIN records AS actor ON actor.kind = 'actor' AND actor.id = event.actor_id
      WHERE event.workspace_id = ? AND event.sequence > ? AND json_extract(actor.data, '$.role') = 'human'
        AND event.target_id IN (${placeholders})
      LIMIT 1
    `).get(issue.workspaceId, since.sequence, ...familyIds);
  }

  private evaluateIssue(actor: Actor, issue: Issue, settings: AutomationSettings, since: EnabledSince, blocked: ReadonlySet<SeatRole>): boolean {
    const { id: issueId, workspaceId, version: issueVersion } = issue;
    if (stopped(issue)) return false;
    const parent = issue.parentId ? this.store.get<Issue>('issue', issue.parentId) : null;
    if (ancestorHeldOrAbandoned(this.store, issue)) return false;
    if (this.store.list<Run>('run', workspaceId).some(run =>
      ((run.issueId === issueId && run.kind !== 'consult') || (run.issueId === issue.parentId && run.kind === 'pm'))
      && liveRunStates.includes(run.state as typeof liveRunStates[number]))) return false;
    if (!this.eligible(issue, since) || activePauses(this.store, workspaceId).some(pause => pause.issueId === issueId)) return false;

    const brief = this.flow.execute(actor, 'issue_get', { workspaceId, issueId }) as Brief;
    const dispatch = brief.nextActions.find(action => action.operation === 'work_dispatch');
    const trigger = this.store.db.prepare('SELECT sequence, operation, actor_id AS actorId FROM events WHERE target_id = ? ORDER BY sequence DESC LIMIT 1')
      .get(issueId) as NonNullable<AutomationStep['trigger']> | undefined ?? null;

    if (dispatch && issue.state !== 'USER_REJECTED') {
      const start = issue.state === 'LEAD_REJECTED' || issue.state === 'QA_REJECTED' ? 'candidate' : 'workspace';
      if (start === 'candidate') {
        const rounds = this.reworkRounds(issue, dispatch.args.designId);
        const limit = settings.limits.reworkRounds;
        if (rounds >= limit) {
          this.pause(workspaceId, issue, 'REWORK_LIMIT', { rounds, limit });
          return false;
        }
      }
      const stepKey = `${issueId}:${issueVersion}:automation`;
      if (this.hasStep(stepKey)) return false;
      let run: Run;
      try {
        ({ run } = this.flow.execute(actor, 'work_dispatch', { ...dispatch.args, start, idempotencyKey: stepKey }) as { run: Run });
      } catch (error) {
        const code = errorCode(error);
        if (['VERSION_CONFLICT', 'RUN_EXISTS', 'NOT_READY'].includes(code)) return false;
        if (code === 'HARNESS_NOT_VERIFIED') this.pause(workspaceId, issue, 'HARNESS_UNAVAILABLE', { role: 'worker', harness: issue.harness });
        else this.pause(workspaceId, issue, 'STEP_REFUSED', { operation: 'work_dispatch', code });
        return false;
      }
      const worker = settings.seats.worker;
      const seat = worker?.actorId === issue.assignee && worker?.harness === issue.harness ? worker : null;
      this.record(actor, since, {
        id: stepKey, workspaceId, issueId, issueVersion, role: 'automation', operation: 'work_dispatch', start,
        runId: run.id, scopeRevision: issue.scopeRevision, designId: dispatch.args.designId, trigger, seat: 'worker',
        harness: run.harness, model: seat?.model ?? null, effort: seat?.effort ?? null, createdAt: new Date(this.now()).toISOString(),
      });
      return true;
    }

    const kind = issue.state === 'USER_REJECTED' ? 'pm' : brief.waitingOn?.role;
    if ((kind !== 'lead' && kind !== 'pm') || blocked.has(kind)) return false;
    if (kind === 'pm' && !parent && issue.planId && inScopeChildren(this.store, issue).some(child => child.state !== 'DONE')
      && planCoverage(this.store, issue).ready) return false;
    const stepKey = `${issueId}:${issueVersion}:${kind}`;
    if (this.hasStep(stepKey)) return false;
    let run: Extract<Run, { kind: 'lead' | 'pm' }>;
    try {
      run = queueSeatRun(this.flow, this.verification, actor, { workspaceId, issueId, kind, expectedVersion: issueVersion });
    } catch (error) {
      const code = errorCode(error);
      if (['SEAT_STEP_UNAVAILABLE', 'SEAT_RUN_EXISTS', 'RUN_UNCERTAIN', 'VERSION_CONFLICT', 'SEAT_REQUIRED', 'SEAT_ACTOR_INVALID', 'ACTOR_DISABLED', 'HARNESS_NOT_VERIFIED'].includes(code)) return false;
      this.pause(workspaceId, issue, 'STEP_REFUSED', { operation: 'seat_run', kind, code });
      return false;
    }
    this.record(actor, since, {
      id: stepKey, workspaceId, issueId, issueVersion, role: kind, operation: 'seat_run', start: null,
      runId: run.id, scopeRevision: issue.scopeRevision, designId: run.designId, trigger, seat: kind,
      harness: run.harness, model: run.seat.model, effort: run.seat.effort, createdAt: new Date(this.now()).toISOString(),
    });
    return true;
  }

  private reworkRounds(issue: Issue, designId: string) {
    const { rounds } = this.store.db.prepare(`
      SELECT COUNT(*) AS rounds FROM events AS step
      JOIN records AS record ON record.kind = 'automation_step' AND record.id = json_extract(step.data, '$.stepKey')
      WHERE step.workspace_id = ? AND step.target_id = ? AND step.operation = 'automation_step'
        AND json_extract(record.data, '$.operation') = 'work_dispatch' AND json_extract(record.data, '$.start') = 'candidate'
        AND json_extract(record.data, '$.scopeRevision') = ? AND json_extract(record.data, '$.designId') = ?
        AND step.sequence > COALESCE((
          SELECT MAX(sequence) FROM events WHERE workspace_id = ? AND target_id = ? AND operation = 'automation_resume'
        ), 0)
    `).get(issue.workspaceId, issue.id, issue.scopeRevision, designId, issue.workspaceId, issue.id) as { rounds: number };
    return rounds;
  }

  private hasStep(id: string) {
    return !!this.store.db.prepare("SELECT 1 FROM records WHERE kind = 'automation_step' AND id = ?").get(id);
  }

  private record(actor: Actor, since: EnabledSince, step: AutomationStep) {
    this.store.put('automation_step', step, step.workspaceId);
    const { id: stepKey, role, operation, start, runId, trigger, seat, harness, model, effort } = step;
    this.store.event(step.workspaceId, actor, 'automation_step', step.issueId, {
      stepKey, role, operation, start, runId, trigger, seat, harness, model, effort, enabledAt: since.at, enabledBy: since.actorId,
    }, this.now());
  }

  private pause(workspaceId: string, issue: Issue | null, reason: AutomationPause['reason'], detail: Record<string, unknown>) {
    const now = this.now();
    const pause: AutomationPause = {
      id: randomUUID(), workspaceId, issueId: issue?.id ?? null, issueVersion: issue?.version ?? null,
      reason, detail, createdAt: new Date(now).toISOString(), endedAt: null, endedBy: null,
    };
    this.store.put('automation_pause', pause, workspaceId);
    this.store.event(workspaceId, automationActor(this.store, workspaceId), 'automation_paused', issue?.id ?? workspaceId, {
      pauseId: pause.id, reason, detail, issueVersion: pause.issueVersion,
    }, now);
  }

  private endPause(pause: AutomationPause, actor: Actor) {
    this.store.put('automation_pause', { ...pause, endedAt: new Date(this.now()).toISOString(), endedBy: actor.id }, pause.workspaceId);
  }

  runFinished(run: Run): void {
    const { workspaceId, issueId, id: runId, errorCode, harness } = run;
    if (!run.automation || !automationSettings(this.store, workspaceId).enabled) return;
    const issue = this.store.get<Issue>('issue', issueId);
    if (stopped(issue) || activePauses(this.store, workspaceId).some(pause => pause.issueId === issueId)) return;
    const kind = run.kind ?? 'implementation';
    if (run.state === 'FAILED') {
      if (errorCode === 'USAGE_LIMIT_REACHED') {
        this.pause(workspaceId, issue, 'USAGE_LIMIT_REACHED', {
          runId, role: kind === 'implementation' ? 'worker' : kind, harness,
          model: run.modelSettings?.model?.value ?? null,
          summary: run.summary?.slice(0, 400) ?? null,
        });
      } else if (errorCode === 'HARNESS_NOT_VERIFIED' || errorCode === 'HARNESS_UNAVAILABLE') {
        this.pause(workspaceId, issue, 'HARNESS_UNAVAILABLE', { runId, role: kind === 'implementation' ? 'worker' : kind, harness });
      } else {
        this.pause(workspaceId, issue, 'RUN_FAILED', { runId, kind, errorCode });
      }
    } else if (run.state === 'SUCCEEDED' && (run.kind === 'lead' || run.kind === 'pm') && issue.version === run.seat.issueVersion) {
      this.pause(workspaceId, issue, 'NO_PROGRESS', { runId, kind });
    }
  }
}
