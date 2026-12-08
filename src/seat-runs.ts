import { randomUUID } from 'node:crypto';
import { seatStepOperations } from './agent-profiles.js';
import { automationSettings, seatProblems } from './automation.js';
import { DomainError, liveRunStates, type Actor, type Issue, type Operation, type Run } from './contracts.js';
import type { HarnessVerificationProvider } from './harness-verification.js';
import type { Store } from './store.js';
import type { Workflow } from './workflow.js';

export function queueSeatRun(
  flow: Workflow,
  verification: HarnessVerificationProvider,
  actor: Actor,
  input: { workspaceId: string; issueId: string; kind: 'lead' | 'pm'; expectedVersion: number },
): Extract<Run, { kind: 'lead' | 'pm' }> {
  const { store } = flow;
  const { workspaceId, issueId, kind, expectedVersion } = input;
  return store.db.transaction(() => {
    let issue: Issue;
    try { issue = store.get<Issue>('issue', issueId); }
    catch (error) {
      if (!(error instanceof DomainError) || error.code !== 'NOT_FOUND') throw error;
      throw new DomainError('SCOPE_DENIED', 'Issue belongs to another workspace', 403);
    }
    if (issue.workspaceId !== workspaceId) throw new DomainError('SCOPE_DENIED', 'Issue belongs to another workspace', 403);
    if (issue.version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Issue changed; reload before retrying', 409, { currentVersion: issue.version });
    }
    const settings = automationSettings(store, workspaceId);
    const seat = settings.seats[kind];
    if (!seat) throw new DomainError('SEAT_REQUIRED', `Set the ${kind} seat of this workspace first`, 409, { seat: kind });
    const [problem] = seatProblems(store, workspaceId, settings, (harness, role) => verification.status(harness, role))[kind];
    if (problem === 'ACTOR_MISSING' || problem === 'SEAT_ACTOR_INVALID') {
      throw new DomainError('SEAT_ACTOR_INVALID', 'Select an enabled agent of this role in this workspace', 409, { seat: kind });
    }
    if (problem === 'ACTOR_DISABLED') throw new DomainError('ACTOR_DISABLED', 'This agent was disabled', 409, { seat: kind });
    if (problem === 'HARNESS_NOT_VERIFIED') {
      const { harness } = seat;
      const { status, reason } = verification.status(harness, kind);
      throw new DomainError(problem, 'This harness has no current verification for this role on this computer', 409, { harness, role: kind, status, reason });
    }
    const runs = store.list<Run>('run', workspaceId).filter(run => run.issueId === issueId);
    const uncertain = runs.find(run => run.state === 'UNCERTAIN');
    if (uncertain) throw new DomainError('RUN_UNCERTAIN', 'Reconcile the uncertain run of this issue first', 409, { runId: uncertain.id });
    const liveSeat = runs.find(run => (run.kind === 'lead' || run.kind === 'pm') && (liveRunStates as readonly string[]).includes(run.state));
    if (liveSeat) throw new DomainError('SEAT_RUN_EXISTS', 'A lead or PM run of this issue is already queued or running', 409, { runId: liveSeat.id });

    const seatActor = store.get<Actor>('actor', seat.actorId);
    const brief = flow.execute(seatActor, 'issue_get', { workspaceId, issueId }) as {
      nextActions: { operation: Operation }[];
      waitingOn: unknown;
    };
    const steps: readonly Operation[] = seatStepOperations[kind];
    const offered = [...new Set(brief.nextActions.map(action => action.operation).filter(operation => steps.includes(operation)))];
    if (!offered.length) {
      throw new DomainError('SEAT_STEP_UNAVAILABLE', `The issue offers no ${kind} step now`, 409, { waitingOn: brief.waitingOn });
    }
    const run: Extract<Run, { kind: 'lead' | 'pm' }> = {
      id: randomUUID(), issueId: issue.id, workspaceId: issue.workspaceId,
      actorId: seat.actorId, harness: seat.harness, kind,
      state: 'QUEUED', version: 1, createdAt: new Date(flow.now()).toISOString(),
      ...(actor.automation ? { automation: true as const } : {}),
      scopeRevision: issue.scopeRevision, designId: flow.design(issue)?.id ?? null,
      seat: {
        issueVersion: issue.version, offered,
        review: kind === 'lead' && offered.includes('review_submit')
          ? { candidateId: issue.candidate!.id, snapshotId: issue.candidate!.snapshotId!, stage: issue.stage as 'PRE_QA' | 'FINAL' }
          : null,
        model: seat.model ?? null, effort: seat.effort ?? null,
      },
    };
    store.put('run', run, workspaceId);
    store.event(workspaceId, actor, 'seat_run_queued', run.id, { issueId, kind, harness: run.harness, model: run.seat.model, effort: run.seat.effort, offered });
    return run;
  }).immediate();
}

export function seatRunDecided(store: Store, executionActorId: string): boolean {
  return !!store.db.prepare('SELECT 1 FROM receipts WHERE actor_id = ? LIMIT 1').get(executionActorId);
}
