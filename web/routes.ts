import type { InboxKind } from '../src/contracts';
import type { InboxEntry } from './api';
import type { BoardColumnId } from './work-model';

export type WorkMode = 'list' | 'board';
export type SettingsSection = 'general' | 'automation' | 'workspace' | 'checks' | 'notify';

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  'general',
  'automation',
  'workspace',
  'checks',
  'notify'
];

export type AppRoute =
  | { dest: 'pool'; workspaceId: string | null; mode: WorkMode; column?: BoardColumnId; issueId?: string }
  | { dest: 'runs'; workspaceId: string | null; runId: string | null }
  | {
      dest: 'decisions';
      workspaceId: string | null;
      entryId: string | null;
      issueId: string | null;
      kind: InboxKind | null;
    }
  | {
      dest: 'settings';
      workspaceId: string | null;
      section: SettingsSection;
    };

export type LegacyLink =
  | { kind: 'canonicalize'; route: AppRoute }
  | { kind: 'reviews'; workspaceId: string | null; issueId: string | null }
  | { kind: 'runs'; workspaceId: string | null; runId: string | null };

export interface ParsedLocation {
  route: AppRoute;
  legacy: LegacyLink | null;
}

const INBOX_KINDS = new Set<string>([
  'DESIGN_REVIEW',
  'DELIVERY_ACCEPTANCE',
  'SCOPE_DECISION',
  'RUN_RECONCILE',
  'CLOSURE_BLOCKED',
  'DEFECT_TRIAGE',
  'AGENT_QUESTION',
  'JOIN_REQUEST',
  'GRANT_REQUEST',
  'AUTOMATION_PAUSED',
  'RUNNER_PROPOSAL'
]);

function isSettingsSection(value: string | null): value is SettingsSection {
  return value !== null && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

function asInboxKind(value: string | null): InboxKind | null {
  return value && INBOX_KINDS.has(value) ? (value as InboxKind) : null;
}

const BOARD_COLUMNS = new Set<BoardColumnId>(['todo', 'dev', 'review', 'qa', 'acceptance', 'done']);

export function asBoardColumn(value: string | null | undefined): BoardColumnId | undefined {
  return value && BOARD_COLUMNS.has(value as BoardColumnId) ? (value as BoardColumnId) : undefined;
}

export function poolRoute(
  workspaceId: string | null = null,
  mode: WorkMode = 'list',
  issueId?: string,
  column?: BoardColumnId
): AppRoute & { dest: 'pool' } {
  return {
    dest: 'pool',
    workspaceId,
    mode,
    ...(mode === 'board' && column ? { column } : {}),
    ...(issueId ? { issueId } : {})
  };
}

export function parseLocation(
  pathname: string,
  search: string,
  inspectorMode: WorkMode = 'list',
  inspectorColumn?: BoardColumnId
): ParsedLocation {
  const match = pathname.match(/^\/w\/([^/]+)\/issues\/([^/]+)$/);
  const query = new URLSearchParams(search);
  const pathWorkspace = match?.[1] ? decodeURIComponent(match[1]) : null;
  const pathIssue = match?.[2] ? decodeURIComponent(match[2]) : null;
  const workspaceId = pathWorkspace ?? query.get('workspace') ?? null;
  const view = query.get('view');
  const runId = query.get('run');

  if (view === 'reviews') {
    return {
      route: pathIssue && workspaceId
        ? poolRoute(workspaceId, inspectorMode, pathIssue)
        : { dest: 'decisions', workspaceId, entryId: null, issueId: pathIssue, kind: null },
      legacy: { kind: 'reviews', workspaceId, issueId: pathIssue }
    };
  }

  if (pathWorkspace && pathIssue) {
    const route = poolRoute(pathWorkspace, inspectorMode, pathIssue, inspectorMode === 'board' ? inspectorColumn : undefined);
    return { route, legacy: search ? { kind: 'canonicalize', route } : null };
  }

  if (view === 'runs') {
    return {
      route: { dest: 'runs', workspaceId, runId },
      legacy: { kind: 'runs', workspaceId, runId }
    };
  }

  const page = query.get('page');
  let route: AppRoute;
  if (view === 'settings' || page === 'settings') {
    const rawSection = query.get('section');
    if (rawSection === 'runs' || (!isSettingsSection(rawSection) && rawSection !== 'agents' && runId)) {
      route = { dest: 'runs', workspaceId, runId };
      return { route, legacy: { kind: 'canonicalize', route } };
    }
    if (rawSection === 'agents') {
      route = { dest: 'settings', workspaceId, section: 'automation' };
      return { route, legacy: { kind: 'canonicalize', route } };
    }
    route = { dest: 'settings', workspaceId, section: isSettingsSection(rawSection) ? rawSection : 'general' };
  } else if (page === 'runs') {
    route = { dest: 'runs', workspaceId, runId };
  } else if (view === 'decisions' || page === 'needs-you') {
    route = {
      dest: 'decisions',
      workspaceId,
      entryId: query.get('entry'),
      issueId: query.get('issue'),
      kind: asInboxKind(query.get('kind'))
    };
  } else {
    const boardMode = view === 'board' || (!view && query.get('mode') === 'board');
    const column = boardMode ? asBoardColumn(query.get('column')) : undefined;
    route = workspaceId && (view === 'work' || view === 'backlog' || view === 'board' || (!view && page !== 'all'))
      ? poolRoute(workspaceId, boardMode ? 'board' : 'list', undefined, column)
      : poolRoute();
  }
  return { route, legacy: view || (route.dest === 'pool' && page) ? { kind: 'canonicalize', route } : null };
}

export function resolveLegacyRedirect(
  legacy: LegacyLink,
  entries: readonly Pick<InboxEntry, 'id' | 'workspaceId' | 'issueId' | 'kind' | 'target'>[]
): AppRoute {
  if (legacy.kind === 'canonicalize') return legacy.route;
  if (legacy.kind === 'reviews') {
    if (legacy.issueId) {
      const match = entries.find(
        (entry) =>
          entry.issueId === legacy.issueId && (!legacy.workspaceId || entry.workspaceId === legacy.workspaceId)
      );
      if (match) {
        return {
          dest: 'decisions',
          workspaceId: match.workspaceId,
          entryId: match.id,
          issueId: match.issueId,
          kind: match.kind
        };
      }
      if (legacy.workspaceId) {
        return poolRoute(legacy.workspaceId, 'list', legacy.issueId);
      }
    }
    return { dest: 'decisions', workspaceId: legacy.workspaceId, entryId: null, issueId: null, kind: null };
  }
  if (legacy.runId) {
    const match = entries.find(
      (entry) =>
        entry.kind === 'RUN_RECONCILE' &&
        entry.target.runId === legacy.runId &&
        (!legacy.workspaceId || entry.workspaceId === legacy.workspaceId)
    );
    if (match) {
      return {
        dest: 'decisions',
        workspaceId: match.workspaceId,
        entryId: match.id,
        issueId: match.issueId,
        kind: 'RUN_RECONCILE'
      };
    }
  }
  return { dest: 'runs', workspaceId: legacy.workspaceId, runId: legacy.runId };
}

export function routeUrl(route: AppRoute): string {
  if (route.dest === 'pool' && route.workspaceId && route.issueId) {
    return `/w/${encodeURIComponent(route.workspaceId)}/issues/${encodeURIComponent(route.issueId)}`;
  }
  const params = new URLSearchParams();
  if (route.dest === 'decisions') {
    params.set('page', 'needs-you');
    if (route.workspaceId) params.set('workspace', route.workspaceId);
    if (route.entryId) params.set('entry', route.entryId);
    else if (route.issueId && route.kind) {
      params.set('issue', route.issueId);
      params.set('kind', route.kind);
    }
  } else if (route.dest === 'pool') {
    if (route.workspaceId) {
      params.set('workspace', route.workspaceId);
      if (route.mode === 'board') {
        params.set('mode', 'board');
        if (route.column) params.set('column', route.column);
      }
    }
  } else if (route.dest === 'runs') {
    params.set('page', 'runs');
    if (route.runId) {
      if (route.workspaceId) params.set('workspace', route.workspaceId);
      params.set('run', route.runId);
    }
  } else {
    params.set('page', 'settings');
    params.set('section', route.section);
    if (route.workspaceId) params.set('workspace', route.workspaceId);
  }
  return params.size ? `/?${params.toString()}` : '/';
}
