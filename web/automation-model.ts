import type { Actor, AutomationPause, AutomationSettings, PairStatus, Seat, SeatRole } from '../src/contracts';

export const roles = ['pm', 'lead', 'worker', 'qa'] as const satisfies readonly SeatRole[];
export const efforts = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly Seat['effort'][];

export type SeatInput = Omit<Seat, 'actorId'> & { actorId?: string };

export interface AutomationData {
  settings: AutomationSettings;
  verification: PairStatus[];
  seatProblems: Record<SeatRole, string[]>;
  pauses: AutomationPause[];
}

export function seatOptions(data: AutomationData, actors: Actor[], role: SeatRole) {
  const agents = actors.filter(actor => actor.role === role && actor.workspaceIds.includes(data.settings.workspaceId)
    && !actor.disabledAt && !actor.runId && !actor.automation);
  const pairs = data.verification.filter(pair => pair.role === role);
  return { agents, pairs, verified: pairs.filter(pair => pair.status === 'PASS') };
}

export function toggleEnabledInput(settings: AutomationSettings, enabled: boolean) {
  const { workspaceId, version: expectedVersion, seats, limits } = settings;
  return { workspaceId, expectedVersion, enabled, seats, limits };
}

export function settingsInput(settings: AutomationSettings, form?: FormData) {
  const { workspaceId, version: expectedVersion } = settings;
  if (!form) return { workspaceId, expectedVersion, enabled: false, seats: settings.seats, limits: settings.limits };
  const seats: Record<SeatRole, SeatInput | null> = { ...settings.seats };
  for (const role of roles) {
    const actorId = String(form.get(role) ?? '').trim();
    const harness = form.get(role + '-harness') as Seat['harness'] | '';
    const model = String(form.get(role + '-model') ?? '').trim();
    const effort = form.get(role + '-effort') as Seat['effort'] | '';
    if (actorId && !harness) throw new Error('Incomplete seat');
    seats[role] = harness
      ? { ...(actorId ? { actorId } : {}), harness, ...(model && { model }), ...(effort && { effort }) }
      : null;
  }
  const reworkRaw = form.get('reworkRounds');
  const dailyRaw = form.get('dailyRuns');
  return {
    workspaceId,
    expectedVersion,
    enabled: form.has('enabled'),
    seats,
    limits: {
      reworkRounds: reworkRaw !== null && reworkRaw !== '' ? Number(reworkRaw) : settings.limits.reworkRounds,
      dailyRuns: dailyRaw !== null && dailyRaw !== '' ? Number(dailyRaw) : settings.limits.dailyRuns,
    },
  };
}

export function resumeInput(settings: AutomationSettings, pause: AutomationPause) {
  if (!settings.enabled || settings.workspaceId !== pause.workspaceId || pause.endedAt !== null ||
      !pause.issueId || !pause.issueVersion || pause.issueVersion < 1) return null;
  return { workspaceId: settings.workspaceId, issueId: pause.issueId, expectedVersion: pause.issueVersion };
}
