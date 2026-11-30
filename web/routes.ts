import type { InboxKind } from '../src/contracts';
import type { InboxEntry } from './api';

export type Destination = 'all' | 'workspace' | 'issue' | 'decisions' | 'settings';
export type WorkMode = 'list' | 'board';
export type SettingsSection = 'general' | 'notify' | 'workspace' | 'agents' | 'checks' | 'runs';

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  'general',
  'notify',
  'workspace',
  'agents',
  'checks',
  'runs'
];

export type AppRoute =
  | { dest: 'all' }
  | { dest: 'workspace'; workspaceId: string; mode: WorkMode }
  | { dest: 'issue'; workspaceId: string; issueId: string }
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
      runId: string | null;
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
  'JOIN_REQUEST'
]);

function isSettingsSection(value: string | null): value is SettingsSection {
  return value !== null && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

function asInboxKind(value: string | null): InboxKind | null {
  return value && INBOX_KINDS.has(value) ? (value as InboxKind) : null;
}

export function parseLocation(pathname: string, search: string): ParsedLocation {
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
        ? { dest: 'issue', workspaceId, issueId: pathIssue }
        : { dest: 'decisions', workspaceId, entryId: null, issueId: pathIssue, kind: null },
      legacy: { kind: 'reviews', workspaceId, issueId: pathIssue }
    };
  }

  if (pathWorkspace && pathIssue) {
    const route: AppRoute = { dest: 'issue', workspaceId: pathWorkspace, issueId: pathIssue };
    return { route, legacy: search ? { kind: 'canonicalize', route } : null };
  }

  if (view === 'runs') {
    return {
      route: { dest: 'settings', workspaceId, section: 'runs', runId },
      legacy: { kind: 'runs', workspaceId, runId }
    };
  }

  const page = query.get('page');
  let route: AppRoute;
  if (view === 'settings' || page === 'settings') {
    const rawSection = query.get('section');
    const section: SettingsSection = isSettingsSection(rawSection) ? rawSection : runId ? 'runs' : 'general';
    route = { dest: 'settings', workspaceId, section, runId: section === 'runs' ? runId : null };
  } else if (view === 'decisions' || page === 'needs-you') {
    route = {
      dest: 'decisions',
      workspaceId,
      entryId: query.get('entry'),
      issueId: query.get('issue'),
      kind: asInboxKind(query.get('kind'))
    };
  } else {
    route = workspaceId && (view === 'work' || view === 'backlog' || view === 'board' || !view)
      ? { dest: 'workspace', workspaceId, mode: view === 'board' || (!view && query.get('mode') === 'board') ? 'board' : 'list' }
      : { dest: 'all' };
  }
  return { route, legacy: view ? { kind: 'canonicalize', route } : null };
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
        return { dest: 'issue', workspaceId: legacy.workspaceId, issueId: legacy.issueId };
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
  return { dest: 'settings', workspaceId: legacy.workspaceId, section: 'runs', runId: legacy.runId };
}

export function routeUrl(route: AppRoute): string {
  if (route.dest === 'all') return '/';
  if (route.dest === 'issue') {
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
  } else if (route.dest === 'workspace') {
    params.set('workspace', route.workspaceId);
    if (route.mode === 'board') params.set('mode', 'board');
  } else {
    params.set('page', 'settings');
    params.set('section', route.section);
    if (route.workspaceId) params.set('workspace', route.workspaceId);
    if (route.section === 'runs' && route.runId) params.set('run', route.runId);
  }
  return `/?${params.toString()}`;
}
