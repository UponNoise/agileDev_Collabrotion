import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { DomainError, seatRoles, type Actor, type AutomationPause, type AutomationSettings, type Harness, type Issue, type PairStatus, type Run, type Seat, type SeatRole } from './contracts.js';
import type { Store } from './store.js';

type SeatStatus = (harness: Harness, role: SeatRole) => PairStatus;
export type SeatInput = Omit<Seat, 'actorId'> & { actorId?: string };
type AutomationUpdate = Pick<AutomationSettings, 'enabled' | 'limits'> & {
  seats: Record<SeatRole, SeatInput | null>;
  expectedVersion: number;
};

export function automationSettings(store: Store, workspaceId: string): AutomationSettings {
  const row = store.db.prepare("SELECT data FROM records WHERE kind = 'automation_settings' AND id = ? AND workspace_id = ?")
    .get(workspaceId, workspaceId) as { data: string } | undefined;
  if (!row) return {
    workspaceId, enabled: false, seats: { pm: null, lead: null, worker: null, qa: null },
    limits: { reworkRounds: 2, dailyRuns: 30 }, version: 0,
  };
  const { enabled, seats, limits, version } = JSON.parse(row.data) as AutomationSettings;
  return { workspaceId, enabled, seats, limits, version };
}

export function automationActor(store: Store, workspaceId: string): Actor {
  const stored = store.list<Actor>('actor').find(actor => actor.automation && actor.workspaceIds.includes(workspaceId));
  if (stored) return stored;
  const actor: Actor = { id: randomUUID(), role: 'pm', name: 'Automation', workspaceIds: [workspaceId], sessionId: randomUUID(), automation: true };
  store.put('actor', actor);
  return actor;
}

export function automatedActor(store: Store, actor: Actor): boolean {
  return actor.automation === true || (!!actor.runId && store.get<Run>('run', actor.runId).automation === true);
}

export function automationEnabledSince(store: Store, workspaceId: string): { sequence: number; at: string; actorId: string } | null {
  if (!automationSettings(store, workspaceId).enabled) return null;
  return store.db.prepare(`
    SELECT sequence, at, actor_id AS actorId
    FROM events
    WHERE workspace_id = ? AND operation = 'automation_update'
      AND json_extract(data, '$.enabled') = 1 AND json_extract(data, '$.previousEnabled') = 0
    ORDER BY sequence DESC LIMIT 1
  `).get(workspaceId) as { sequence: number; at: string; actorId: string } | undefined ?? null;
}

export function activePauses(store: Store, workspaceId: string): AutomationPause[] {
  return store.list<AutomationPause>('automation_pause', workspaceId).filter(pause =>
    pause.endedAt === null && (pause.issueId === null || store.get<Issue>('issue', pause.issueId).version === pause.issueVersion));
}

function inspectSeat(store: Store, workspaceId: string, role: SeatRole, seat: Seat, status: SeatStatus) {
  const row = store.db.prepare("SELECT data FROM records WHERE kind = 'actor' AND id = ?").get(seat.actorId) as { data: string } | undefined;
  const actor = row ? JSON.parse(row.data) as Actor : null;
  const problems: string[] = [];
  if (!actor) problems.push('ACTOR_MISSING');
  else {
    if (actor.role !== role || actor.runId || !actor.workspaceIds.includes(workspaceId) || actor.automation) problems.push('SEAT_ACTOR_INVALID');
    if (actor.disabledAt) problems.push('ACTOR_DISABLED');
  }
  const pair = status(seat.harness, role);
  if (pair.status !== 'PASS') problems.push('HARNESS_NOT_VERIFIED');
  return { problems, pair };
}

export function seatProblems(store: Store, workspaceId: string, settings: AutomationSettings, status: SeatStatus): Record<SeatRole, string[]> {
  const problems: Record<SeatRole, string[]> = { pm: [], lead: [], worker: [], qa: [] };
  for (const role of seatRoles) {
    const seat = settings.seats[role];
    if (seat) problems[role] = inspectSeat(store, workspaceId, role, seat, status).problems;
  }
  return problems;
}

const AUTO_ROLE_LABEL: Record<SeatRole, string> = {
  pm: 'Auto PM',
  lead: 'Auto Lead',
  worker: 'Auto Worker',
  qa: 'Auto QA',
};

function isUsableSeatActor(actor: Actor | undefined, workspaceId: string, role: SeatRole): actor is Actor {
  return Boolean(actor && !actor.disabledAt && !actor.runId && !actor.automation && actor.role === role && actor.workspaceIds.includes(workspaceId));
}

function resolveManagedSeatActor(
  store: Store,
  workspaceId: string,
  role: SeatRole,
  harness: Harness,
  previousSeat: Seat | null,
  now: () => number,
): Actor {
  const allActors = store.list<Actor>('actor');
  if (previousSeat) {
    const prev = allActors.find(item => item.id === previousSeat.actorId);
    if (isUsableSeatActor(prev, workspaceId, role)) return prev;
  }
  const candidates = allActors.filter(item => isUsableSeatActor(item, workspaceId, role));
  const preferred = candidates.find(item => item.harness === harness) ?? candidates[0];
  if (preferred) return preferred;
  const created: Actor = {
    id: randomUUID(),
    role,
    name: `${AUTO_ROLE_LABEL[role]} (${harness})`,
    workspaceIds: [workspaceId],
    sessionId: randomUUID(),
    harness,
    joinedVia: 'owner',
    joinedAt: new Date(now()).toISOString(),
  };
  store.token(created);
  return created;
}

function sameSeatConfig(selected: SeatInput, previous: Seat | null): boolean {
  if (!previous) return false;
  return selected.harness === previous.harness
    && (selected.model ?? undefined) === (previous.model ?? undefined)
    && (selected.effort ?? undefined) === (previous.effort ?? undefined)
    && (!selected.actorId || selected.actorId === previous.actorId);
}

export function updateAutomationSettings(
  store: Store,
  actor: Actor,
  workspaceId: string,
  input: AutomationUpdate,
  status: SeatStatus,
  now: () => number = Date.now,
) {
  const previous = automationSettings(store, workspaceId);
  if (previous.version !== input.expectedVersion) {
    throw new DomainError('VERSION_CONFLICT', 'Workspace automation settings changed; reload before retrying', 409, { currentVersion: previous.version });
  }
  const seats: AutomationSettings['seats'] = { pm: null, lead: null, worker: null, qa: null };
  for (const role of seatRoles) {
    const selected = input.seats[role];
    if (!selected) continue;
    if (!input.enabled && (isDeepStrictEqual(selected, previous.seats[role]) || (!selected.actorId && sameSeatConfig(selected, previous.seats[role])))) {
      seats[role] = previous.seats[role];
      continue;
    }
    const { harness, model, effort } = selected;
    let actorId = selected.actorId;
    if (actorId) {
      const { problems: [problem], pair } = inspectSeat(store, workspaceId, role, { actorId, harness, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }, status);
      if (problem === 'ACTOR_MISSING' || problem === 'SEAT_ACTOR_INVALID') {
        throw new DomainError('SEAT_ACTOR_INVALID', 'Select an enabled agent of this role in this workspace', 409, { seat: role });
      }
      if (problem === 'ACTOR_DISABLED') throw new DomainError('ACTOR_DISABLED', 'This agent was disabled', 409, { seat: role });
      if (problem === 'HARNESS_NOT_VERIFIED') {
        throw new DomainError(problem, `Run agiledev verify-harness ${harness} ${role} --record on this computer first`, 409,
          { seat: role, harness, role, status: pair.status, reason: pair.reason });
      }
    } else {
      const pair = status(harness, role);
      if (pair.status !== 'PASS') {
        throw new DomainError('HARNESS_NOT_VERIFIED', `Run agiledev verify-harness ${harness} ${role} --record on this computer first`, 409,
          { seat: role, harness, role, status: pair.status, reason: pair.reason });
      }
      actorId = resolveManagedSeatActor(store, workspaceId, role, harness, previous.seats[role], now).id;
    }
    seats[role] = { actorId, harness, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
  }
  const { enabled, limits } = input;
  const settings: AutomationSettings = { workspaceId, enabled, seats, limits, version: previous.version + 1 };
  store.put('automation_settings', { id: workspaceId, ...settings }, workspaceId);
  store.event(workspaceId, actor, 'automation_update', workspaceId, { enabled, previousEnabled: previous.enabled, version: settings.version, seats, limits });
  return { settings };
}
