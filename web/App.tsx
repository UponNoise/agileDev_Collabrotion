import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Actor, GitBinding, Workspace } from '../src/contracts';
import { ApiError, command, errorText, request, setCsrf } from './api';
import type { IssueData, UiStatus, WorkspaceData } from './api';
import { useCodeText } from './CardKit';
import { AsyncForm, Empty, Field, Modal, OnlineContext } from './components';
import { DecisionPane, useDecisionInbox, useDecisionSelection } from './Decisions';
import { useDesktopAttention } from './DesktopAttention';
import { UiIcon } from './Icons';
import type { UiIconName } from './Icons';
import { IssueForm } from './IssueForms';
import type { IssueDialog } from './IssueForms';
import { IssuePanel } from './IssuePanel';
import { usePreferences, useText } from './Preferences';
import { parseLocation, resolveLegacyRedirect, routeUrl } from './routes';
import type { AppRoute, LegacyLink, SettingsSection } from './routes';
import type { WorkData } from './work-model';
import { AllWorkspacesView, SettingsView, WorkView } from './WorkspaceViews';
import { WorkspaceTree } from './WorkspaceTree';

const SETTINGS_NAV: readonly [SettingsSection, UiIconName, string][] = [
  ['general', 'globe', 'General'],
  ['notify', 'bell', 'Notifications'],
  ['workspace', 'folder', 'Workspace'],
  ['agents', 'agent', 'Agents'],
  ['checks', 'test', 'Test commands'],
  ['runs', 'run', 'Runs']
];

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return Boolean(el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)));
}

function Login({ connected, ownerClaimed }: { connected(actor: Actor, csrf: string): void; ownerClaimed: boolean }) {
  const t = useText();
  return (
    <main className="login">
      <div className="login-content">
        <div className="login-brand">
          <span className="logo">A</span>
          <span>AgileDev</span>
        </div>
        <h1>{t('Connect to your workspace')}</h1>
        <p className="dim">
          {ownerClaimed ? t('Open the AgileDev desktop app, then go to Settings → General → Open in a browser to get a one-use code.') : <>
            {t('Run ')}<code>node dist/cli.js ui</code>{t(' in your local installation, then enter the one-use code.')}
          </>}
        </p>
        <AsyncForm
          onSave={async (form) => {
            const result = await request<{ actor: Actor; csrf: string }>('/api/ui/login', {
              code: String(form.get('code'))
            });
            connected(result.actor, result.csrf);
          }}
        >
          <Field label={t('Pairing code')}>
            <input
              name="code"
              type="password"
              required
              autoFocus
              autoComplete="one-time-code"
              maxLength={100}
              spellCheck={false}
            />
          </Field>
          <button type="submit" className="btn primary login-btn">
            {t('Connect workspace')}
          </button>
        </AsyncForm>
        <p className="muted">
          {t('The code expires after five minutes. Keep it private and out of the URL.')}
        </p>
      </div>
    </main>
  );
}

interface PaletteItem {
  id: string;
  label: string;
  meta?: string;
  icon: UiIconName;
  run(): void;
}

function CommandPalette({
  items,
  onClose
}: {
  items: readonly PaletteItem[];
  onClose(): void;
}) {
  const t = useText();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 12);
    return items
      .filter((item) => `${item.label} ${item.meta ?? ''}`.toLowerCase().includes(q))
      .slice(0, 12);
  }, [items, query]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <div
      className="layer"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dlg pal"
        role="dialog"
        aria-modal="true"
        aria-label={t('Search')}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            setSelected((index) => (filtered.length ? (index + 1) % filtered.length : 0));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setSelected((index) => (filtered.length ? (index - 1 + filtered.length) % filtered.length : 0));
          } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            const chosen = filtered[selected];
            if (chosen) {
              onClose();
              chosen.run();
            }
          }
        }}
      >
        <div className="pal-in">
          <UiIcon name="search" size={16} />
          <input
            ref={inputRef}
            value={query}
            placeholder={t('Search issues and actions')}
            aria-label={t('Search issues and actions')}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="pal-l" role="listbox" aria-label={t('Results')}>
          {filtered.length ? (
            filtered.map((item, index) => (
              <button
                key={item.id}
                type="button"
                className="pal-i"
                role="option"
                aria-selected={index === selected}
                onMouseEnter={() => setSelected(index)}
                onClick={() => {
                  onClose();
                  item.run();
                }}
              >
                <UiIcon name={item.icon} size={15} />
                <span className="cut">{item.label}</span>
                {item.meta ? <span className="mono muted pal-meta">{item.meta}</span> : null}
              </button>
            ))
          ) : (
            <p className="muted pal-empty">{t('No results')}</p>
          )}
        </div>
      </div>
    </div>
  );
}

function ShortcutsModal({ onClose }: { onClose(): void }) {
  const t = useText();
  const rows: [string, string][] = [
    ['J / K', 'Next / previous entry'],
    ['Ctrl ↵', 'Run main action'],
    ['R', 'Open reason field'],
    ['G A / D / W / S', 'Go to All / Needs you / Workspace / Settings'],
    ['↑ / ↓', 'Move up / down in the workspace tree'],
    ['← / →', 'Collapse or expand tree nodes'],
    ['C', 'New requirement'],
    ['Ctrl K', 'Search'],
    ['?', 'Shortcuts'],
    ['Esc', 'Close or cancel']
  ];
  return (
    <Modal title={t('Shortcuts')} onClose={onClose}>
      <div className="keys">
        {rows.map(([keys, label]) => (
          <div className="keys-row" key={keys}>
            <span className="kbd">{keys}</span>
            <span>{t(label)}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export function App() {
  const { locale, setLocale, t } = usePreferences();
  const codeText = useCodeText();
  const [actor, setActor] = useState<Actor | null>(null);
  const [ownerClaimed, setOwnerClaimed] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [fatal, setFatal] = useState('');
  const [parsed, setParsed] = useState(() => parseLocation(location.pathname, location.search));
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [workspacesById, setWorkspacesById] = useState<ReadonlyMap<string, WorkData>>(new Map());
  const [gitBindings, setGitBindings] = useState<ReadonlyMap<string, GitBinding>>(new Map());
  const cursorsRef = useRef(new Map<string, number>());
  const gapCursorsRef = useRef(new Map<string, number>());
  const [packet, setPacket] = useState<IssueData | null>(null);
  const [detailError, setDetailError] = useState('');
  const [workFilter, setWorkFilter] = useState('');
  const [inboxLimit, setInboxLimit] = useState(100);
  const [online, setOnline] = useState(true);
  const wasOnlineRef = useRef(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [lastWorkspaceId, setLastWorkspaceId] = useState<string | null>(null);
  const drawerTrigger = useRef<HTMLElement | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [dialog, setDialog] = useState<IssueDialog | null>(null);
  const gPressedAt = useRef(-Infinity);

  const toggleNavigation = useCallback(() => {
    drawerTrigger.current = document.activeElement as HTMLElement | null;
    setMenuOpen((open) => !open);
  }, []);

  const currentRoute: AppRoute = parsed.route;
  const legacy: LegacyLink | null = parsed.legacy;
  const routeWorkspaceId = currentRoute.dest === 'all' ? null : currentRoute.workspaceId;
  const openWorkspaceId = currentRoute.dest === 'issue' || currentRoute.dest === 'workspace' ? currentRoute.workspaceId : null;
  const workspaceId = routeWorkspaceId ?? lastWorkspaceId ?? workspaces[0]?.id ?? null;
  useEffect(() => {
    if (routeWorkspaceId) setLastWorkspaceId(routeWorkspaceId);
  }, [routeWorkspaceId]);

  const inbox = useDecisionInbox(actor, refresh, inboxLimit);

  const navigate = useCallback((next: AppRoute, replace = false, keepDrawer = false) => {
    const url = routeUrl(next);
    if (replace) history.replaceState(null, '', url);
    else if (url !== `${location.pathname}${location.search}`) history.pushState(null, '', url);
    setParsed({ route: next, legacy: null });
    if (!keepDrawer) setMenuOpen(false);
  }, []);

  const connected = useCallback((next: Actor, csrf: string) => {
    setCsrf(csrf);
    setActor(next);
    setFatal('');
    setOnline(true);
    wasOnlineRef.current = true;
  }, []);

  const saved = useCallback(() => setRefresh((previous) => previous + 1), []);

  const expired = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) {
      setCsrf(null);
      setActor(null);
      void request<UiStatus>('/api/ui/status').then(status => setOwnerClaimed(status.ownerClaimed), () => {});
      return true;
    }
    return false;
  }, []);

  const markOnline = useCallback(() => {
    if (!wasOnlineRef.current) {
      wasOnlineRef.current = true;
      setOnline(true);
      setRefresh((previous) => previous + 1);
    } else {
      setOnline(true);
    }
  }, []);

  const markOffline = useCallback(() => {
    wasOnlineRef.current = false;
    setOnline(false);
  }, []);

  // Resolve legacy links (?view=reviews, ?view=runs&run=, ?view=backlog, stale issue query params)
  useEffect(() => {
    if (!legacy) return;
    if (legacy.kind === 'canonicalize') {
      navigate(resolveLegacyRedirect(legacy, []), true);
      return;
    }
    if (!actor) return;
    const needsInbox = (legacy.kind === 'reviews' && Boolean(legacy.issueId)) || (legacy.kind === 'runs' && Boolean(legacy.runId));
    if (needsInbox && (!inbox.data || inbox.error)) return;
    const next = resolveLegacyRedirect(legacy, inbox.data?.entries ?? []);
    if (needsInbox && !(next.dest === 'decisions' && next.entryId) && inbox.data?.nextOffset != null) {
      if (inbox.data.nextOffset >= inboxLimit) setInboxLimit(inbox.data.nextOffset + 100);
      return;
    }
    navigate(next, true);
  }, [legacy, actor, inbox.data, inbox.error, inboxLimit, navigate]);

  useEffect(() => {
    if (legacy || currentRoute.dest !== 'decisions' || !inbox.data || inbox.error) return;
    const { entryId, issueId, kind } = currentRoute;
    if (!entryId && !(issueId && kind)) return;
    if (inbox.data.entries.some(entry => entryId ? entry.id === entryId : entry.issueId === issueId && entry.kind === kind)) return;
    const next = inbox.data.nextOffset;
    if (next !== null && next >= inboxLimit) setInboxLimit(next + 100);
  }, [legacy, currentRoute, inbox.data, inbox.error, inboxLimit]);

  // Monitor inbox errors for auth expiry and connectivity
  useEffect(() => {
    if (expired(inbox.error)) return;
    if (inbox.error && !(inbox.error instanceof ApiError)) {
      markOffline();
    } else if (inbox.data && !inbox.error) {
      if (!workspaceId) markOnline();
    }
  }, [inbox.error, inbox.data, workspaceId, markOnline, markOffline, expired]);

  const attentionCount = actor ? inbox.global?.summary.attention : undefined;
  const desktopAttention = useDesktopAttention({
    authenticated: Boolean(actor),
    blockingCount: attentionCount,
    stale: inbox.loading || Boolean(inbox.error),
    openDecisions: () => {
      navigate({ dest: 'decisions', workspaceId, entryId: null, issueId: null, kind: null });
      saved();
    }
  });

  useEffect(() => {
    const prefix = attentionCount && attentionCount > 0 ? `(${attentionCount}) ` : '';
    document.title = `${prefix}${t('AgileDev')}`;
  }, [attentionCount, t]);

  useEffect(() => {
    const pop = () => setParsed(parseLocation(location.pathname, location.search));
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, []);

  // Bootstrap session check
  useEffect(() => {
    let active = true;
    request<UiStatus>('/api/ui/status')
      .then((result) => {
        if (!active) return;
        setOwnerClaimed(result.ownerClaimed);
        if (result.authenticated) connected(result.actor!, result.csrf!);
      })
      .catch((error) => {
        if (active) setFatal(errorText(error));
      })
      .finally(() => {
        if (active) setInitializing(false);
      });
    return () => {
      active = false;
    };
  }, [connected]);

  // Load workspace list
  useEffect(() => {
    if (!actor) {
      setWorkspaces([]);
      setWorkspacesLoaded(false);
      return;
    }
    let active = true;
    command<{ workspaces: Workspace[] }>('workspace_list', {})
      .then((result) => {
        if (active) {
          setWorkspaces(result.workspaces);
          setWorkspacesLoaded(true);
          setFatal('');
        }
      })
      .catch((error) => {
        if (active && !expired(error)) {
          setWorkspacesLoaded(true);
          setFatal(error instanceof ApiError ? codeText(error.code) : errorText(error));
        }
      });
    return () => {
      active = false;
    };
  }, [actor, refresh, expired, codeText]);

  useEffect(() => {
    const cursors = cursorsRef.current;
    const gapCursors = gapCursorsRef.current;
    if (!actor) {
      cursors.clear();
      gapCursors.clear();
      setWorkspacesById(new Map());
      setGitBindings(new Map());
      return;
    }
    const registered = new Set(workspaces.map(workspace => workspace.id));
    for (const cache of [cursors, gapCursors]) {
      for (const key of cache.keys()) if (!registered.has(key)) cache.delete(key);
    }
    setWorkspacesById(previous => [...previous.keys()].some(key => !registered.has(key))
      ? new Map([...previous].filter(([key]) => registered.has(key))) : previous);
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const pollWorkspace = async (workspace: Workspace) => {
      const workspaceId = workspace.id;
      const input = { workspaceId, search: '', view: 'backlog', limit: 100 };
      const first = await command<WorkspaceData & { unchanged?: boolean }>('ui_workspace', { ...input, offset: 0, afterCursor: cursors.get(workspaceId) });
      if (!active) return;
      let snapshot: WorkData | undefined;
      if (!first.unchanged) {
        const issues = [...first.issues];
        let nextOffset = first.nextOffset;
        for (let page = 0; active && nextOffset !== null && page < 9; page++) {
          const result = await command<WorkspaceData>('ui_workspace', { ...input, offset: nextOffset });
          if (result.cursor !== first.cursor) return;
          issues.push(...result.issues);
          nextOffset = result.nextOffset;
        }
        if (!active) return;
        snapshot = { ...first, issues, nextOffset };
      }
      let blockers: Map<string, string[]> | undefined;
      if (workspaceId === openWorkspaceId && gapCursors.get(workspaceId) !== first.cursor) {
        const response = await command<{ gaps: { issueId: string; code: string; severity: string }[] }>('gap_list', { workspaceId });
        if (!active) return;
        blockers = new Map();
        for (const gap of response.gaps) {
          if (gap.severity !== 'blocking') continue;
          const codes = blockers.get(gap.issueId) ?? [];
          codes.push(gap.code);
          blockers.set(gap.issueId, codes);
        }
        gapCursors.set(workspaceId, first.cursor);
      }
      cursors.set(workspaceId, first.cursor);
      if (snapshot || blockers) setWorkspacesById(previous => {
        const cached = previous.get(workspaceId);
        const next = snapshot ?? cached;
        if (!next) return previous;
        return new Map(previous).set(workspaceId, { ...next, blockersByIssue: blockers ??
          (cached?.cursor === first.cursor ? cached.blockersByIssue : undefined) });
      });
    };
    const poll = async () => {
      try {
        for (let offset = 0; active && offset < workspaces.length; offset += 4) {
          const results = await Promise.allSettled(workspaces.slice(offset, offset + 4).map(pollWorkspace));
          const failure = results.find(result => result.status === 'rejected' && result.reason instanceof ApiError && result.reason.status === 401)
            ?? results.find(result => result.status === 'rejected');
          if (failure?.status === 'rejected') throw failure.reason;
        }
        if (active && workspaces.length) markOnline();
      } catch (error) {
        if (active && !expired(error)) {
          cursors.clear();
          gapCursors.clear();
          markOffline();
        }
      } finally {
        if (active) timer = setTimeout(poll, 1000);
      }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [actor, workspaces, openWorkspaceId, refresh, expired, markOnline, markOffline]);

  const bindingRequests = useRef(new Set<string>());
  useEffect(() => {
    if (!actor) return;
    for (const { workspace, issues } of workspacesById.values()) {
      const evidenceId = workspace.gitBindingId;
      if (!evidenceId || !issues.length || gitBindings.has(evidenceId) || bindingRequests.current.has(evidenceId)) continue;
      bindingRequests.current.add(evidenceId);
      void command<{ evidence: GitBinding }>('evidence_get', { workspaceId: workspace.id, issueId: issues[0]!.id, kind: 'git_binding', evidenceId })
        .then(result => setGitBindings(previous => new Map(previous).set(evidenceId, result.evidence)), expired)
        .finally(() => bindingRequests.current.delete(evidenceId));
    }
  }, [actor, workspacesById, gitBindings, refresh, expired]);

  const activeIssueId = currentRoute.dest === 'issue' ? currentRoute.issueId : null;
  const currentWorkspaceData = workspaceId ? workspacesById.get(workspaceId) ?? null : null;

  // Load selected issue packet
  useEffect(() => {
    if (!actor || !workspaceId || !activeIssueId) {
      setPacket(null);
      return;
    }
    let active = true;
    setDetailError('');
    command<IssueData>('ui_issue', { workspaceId, issueId: activeIssueId, limit: 100 })
      .then((result) => {
        if (active) setPacket(result);
      })
      .catch((error) => {
        if (active && !expired(error)) {
          setDetailError(error instanceof ApiError ? codeText(error.code) : errorText(error));
        }
      });
    return () => {
      active = false;
    };
  }, [actor, workspaceId, activeIssueId, currentWorkspaceData?.cursor, refresh, expired, codeText]);

  const decisionSelection = useDecisionSelection(
    inbox.data,
    currentRoute.dest === 'decisions'
      ? { entryId: currentRoute.entryId, issueId: currentRoute.issueId, kind: currentRoute.kind }
      : { entryId: null, issueId: null, kind: null },
    currentRoute.dest === 'decisions',
    useCallback(
      (entry) => {
        navigate(
          { dest: 'decisions', workspaceId: entry.workspaceId, entryId: entry.id, issueId: entry.issueId, kind: entry.kind },
          false
        );
      },
      [navigate]
    )
  );

  const openDialog = useCallback((next: Omit<IssueDialog, 'id'>) => {
    setDialog({ ...next, id: crypto.randomUUID() });
  }, []);
  const openCreateRequirement = useCallback(() => {
    if (online && workspaces.length) openDialog({ kind: 'create', pickWorkspace: currentRoute.dest === 'all',
      defaultWorkspaceId: workspaceId ?? undefined });
  }, [online, workspaces.length, currentRoute.dest, workspaceId, openDialog]);

  // Global keyboard shortcuts (Section 8)
  useEffect(() => {
    if (!actor) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      if (mod && key === 'k') {
        event.preventDefault();
        setShortcutsOpen(false);
        setMenuOpen(false);
        setPaletteOpen((open) => !open);
        return;
      }

      if (event.key === 'Escape') {
        if (paletteOpen) {
          event.preventDefault();
          setPaletteOpen(false);
          return;
        }
        if (shortcutsOpen) {
          event.preventDefault();
          setShortcutsOpen(false);
          return;
        }
        if (menuOpen) {
          event.preventDefault();
          setMenuOpen(false);
          drawerTrigger.current?.focus();
          return;
        }
        return;
      }

      if (paletteOpen || shortcutsOpen || dialog || mod || event.altKey || isTypingTarget(event.target)) return;

      const now = performance.now();
      if (now - gPressedAt.current < 900 && ['a', 'd', 'w', 's'].includes(key)) {
        gPressedAt.current = -Infinity;
        event.preventDefault();
        if (key === 'd') navigate({ dest: 'decisions', workspaceId: lastWorkspaceId, entryId: null, issueId: null, kind: null });
        else if (key === 'a') navigate({ dest: 'all' });
        else if (key === 'w') navigate(lastWorkspaceId ? { dest: 'workspace', workspaceId: lastWorkspaceId, mode: 'list' } : { dest: 'all' });
        else navigate({ dest: 'settings', workspaceId: lastWorkspaceId, section: 'general', runId: null });
        return;
      }
      if (key === 'g') {
        gPressedAt.current = now;
        return;
      }
      gPressedAt.current = -Infinity;
      if (key === 'c') {
        if (workspaces.length && online) {
          event.preventDefault();
          openCreateRequirement();
        }
        return;
      }
      if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (currentRoute.dest === 'decisions' && (key === 'j' || key === 'k')) {
        event.preventDefault();
        decisionSelection.step(key === 'j' ? 1 : -1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    actor,
    paletteOpen,
    shortcutsOpen,
    menuOpen,
    dialog,
    workspaceId,
    lastWorkspaceId,
    workspaces.length,
    online,
    currentRoute.dest,
    decisionSelection,
    navigate,
    openCreateRequirement
  ]);

  async function logout() {
    try {
      await request('/api/ui/logout', {});
      setCsrf(null);
      setActor(null);
      setDialog(null);
      setLastWorkspaceId(null);
      setPaletteOpen(false);
      setShortcutsOpen(false);
    } catch (error) {
      setFatal(errorText(error));
    }
  }

  function registered(workspace: Workspace) {
    saved();
    navigate({ dest: 'workspace', workspaceId: workspace.id, mode: 'list' });
    setWorkFilter('');
  }

  const allEntries = inbox.data?.entries ?? [];
  const selectedPacket = packet?.issue.id === activeIssueId && packet?.issue.workspaceId === workspaceId ? packet : null;
  const workRoute: AppRoute = workspaceId ? { dest: 'workspace', workspaceId, mode: 'list' } : { dest: 'all' };
  const liveRunCount = currentWorkspaceData?.activeRuns.filter(run => ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING'].includes(run.state)).length ?? 0;
  const paletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];
    for (const ws of workspaces) {
      items.push({ id: `ws:${ws.id}`, label: `${t('Workspace')}: ${ws.name}`, icon: 'folder',
        run: () => navigate({ dest: 'workspace', workspaceId: ws.id, mode: 'list' }) });
      for (const issue of workspacesById.get(ws.id)?.issues ?? []) {
        items.push({ id: `issue:${issue.id}`, label: issue.titleSuffix,
          meta: workspaces.length > 1 ? `${ws.name} · ${issue.key}` : issue.key, icon: issue.parentId ? 'work' : 'doc',
          run: () => navigate({ dest: 'issue', workspaceId: ws.id, issueId: issue.id }) });
      }
    }
    items.push({ id: 'nav:all', label: t('All workspaces'), icon: 'layers', run: () => navigate({ dest: 'all' }) },
      { id: 'nav:decisions', label: t('Decision inbox'), icon: 'inbox', run: () => navigate({ dest: 'decisions', workspaceId, entryId: null, issueId: null, kind: null }) },
      ...SETTINGS_NAV.map(([section, icon, label]) => ({ id: `nav:settings:${section}`, label: `${t('Settings')}: ${t(label)}`, icon,
        run: () => navigate({ dest: 'settings', workspaceId, section, runId: null }) })));
    if (workspaceId) items.push({ id: 'nav:board', label: t('Board'), icon: 'board', run: () => navigate({ dest: 'workspace', workspaceId, mode: 'board' }) });
    if (online && workspaces.length) items.push({ id: 'act:new', label: t('New requirement'), icon: 'plus', run: openCreateRequirement });
    items.push({ id: 'act:keys', label: t('Shortcuts'), icon: 'kbd', run: () => setShortcutsOpen(true) });
    return items;
  }, [workspaces, workspacesById, workspaceId, online, navigate, openCreateRequirement, t]);

  if (initializing) {
    return (
      <main className="login">
        <p role="status">{t('Connecting to the local workspace…')}</p>
      </main>
    );
  }

  if (!actor) {
    return (
      <>
        {fatal ? (
          <p className="connection-banner" role="alert">
            {t(fatal)}
          </p>
        ) : null}
        <Login connected={connected} ownerClaimed={ownerClaimed} />
      </>
    );
  }

  const decisionsRoute: AppRoute = { dest: 'decisions', workspaceId, entryId: null, issueId: null, kind: null };
  const settingsRoute: AppRoute = { dest: 'settings', workspaceId, section: 'general', runId: null };
  const follow = (event: React.MouseEvent, route: AppRoute) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(route);
  };
  const openIssue = (workspaceId: string, issueId: string) => navigate({ dest: 'issue', workspaceId, issueId });
  return (
    <OnlineContext.Provider value={online}>
      <div className="app-frame">
        <header className="topbar" role="banner">
          <div className="brand-slot">
            <button type="button" className="icon-btn menu-btn" aria-label={t('Open navigation')} aria-expanded={menuOpen} onClick={toggleNavigation}>
              <UiIcon name="menu" />
            </button>
            <a className="brand" href="/" onClick={event => follow(event, { dest: 'all' })}><span className="logo">A</span><span>AgileDev</span></a>
          </div>
          <button type="button" className="top-search" data-a="palette" aria-label={t('Search issues, workspaces, actions…')} onClick={() => setPaletteOpen(true)}>
            <UiIcon name="search" size={14} /><span className="cut">{t('Search issues, workspaces, actions…')}</span><span className="kbd">Ctrl K</span>
          </button>
          <span className="grow" />
          <a className="needs-btn" href={routeUrl(decisionsRoute)} aria-current={currentRoute.dest === 'decisions' ? 'page' : undefined} onClick={event => follow(event, decisionsRoute)}>
            <UiIcon name="inbox" size={15} /><span>{t('Decision inbox')}</span>
            <span className={attentionCount ? 'n' : 'n zero'} aria-live="polite" aria-label={t('{count} in Needs you').replace('{count}', String(attentionCount ?? 0))}>{attentionCount ?? 0}</span>
          </a>
          <button type="button" className="btn top-create" disabled={!workspaces.length || !online} title={`${t('New requirement')} (C)`} aria-label={t('New requirement')} onClick={openCreateRequirement}>
            <UiIcon name="plus" size={15} /><span>{t('New requirement')}</span>
          </button>
          <span className="top-sep" />
          <button type="button" className="btn ghost sm" onClick={() => setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN')} aria-label={t('Switch language')}>{locale === 'zh-CN' ? 'EN' : '中文'}</button>
          <button type="button" className="icon-btn" title={`${t('Shortcuts')} (?)`} aria-label={t('Shortcuts')} onClick={() => setShortcutsOpen(true)}><UiIcon name="kbd" /></button>
        </header>
        <div className={`shell${menuOpen ? ' menu' : ''}`}>
          <aside className="rail">
            <WorkspaceTree workspaces={workspaces} data={workspacesById} inbox={inbox.data} route={currentRoute}
              selection={decisionSelection.current} drawerOpen={menuOpen} onNavigate={(route, keepDrawer) => navigate(route, false, keepDrawer)} />
            <div className="rail-foot">
              <a className="gear-link" href={routeUrl(settingsRoute)} aria-current={currentRoute.dest === 'settings' ? 'page' : undefined} onClick={event => follow(event, settingsRoute)}>
                <UiIcon name="gear" size={15} /><span>{t('Settings')}</span>
              </a>
              {online ? <div className="conn"><span className="conn-dot" aria-hidden="true" /><span className="cut">{t('Local service connected')}</span></div>
                : <div className="offline" role="alert"><UiIcon name="off" size={14} /><span>{t('Disconnected. Reconnecting…')}</span></div>}
            </div>
          </aside>
          <div className="scrim" aria-hidden="true" onClick={() => { setMenuOpen(false); drawerTrigger.current?.focus(); }} />
          <main id="main" className="main" tabIndex={-1}>
            {fatal ? <p className="error main-alert" role="alert">{t(fatal)}</p> : null}
            {currentRoute.dest === 'all' ? (
              <AllWorkspacesView workspaces={workspaces} workspacesLoaded={workspacesLoaded} workspacesById={workspacesById}
                gitBindings={gitBindings} inbox={inbox.data} onNavigate={navigate} onRegistered={registered} />
            ) : currentRoute.dest === 'decisions' ? (
              <DecisionPane feed={inbox} selection={decisionSelection} activeWorkspaceId={workspaceId} liveRunCount={liveRunCount}
                workspaces={workspaces} workspacesById={workspacesById} attentionCount={attentionCount}
                onMore={() => setInboxLimit(limit => limit + 100)} onNavigate={navigate} onOpenIssue={openIssue}
                onOpenWork={() => navigate(workRoute)} onRetry={saved} />
            ) : currentRoute.dest === 'settings' ? (
              <SettingsView section={currentRoute.section} workspaceId={workspaceId} workspaces={workspaces} workspacesLoaded={workspacesLoaded} workspacesById={workspacesById}
                gitBindings={gitBindings} runId={currentRoute.runId} online={online} attention={desktopAttention}
                ownerClaimed={ownerClaimed} desktopSession={actor.channel === 'desktop'} onSaved={saved}
                onRegistered={registered} onSelectIssue={openIssue} onNavigate={navigate} onLogout={() => void logout()} />
            ) : currentRoute.dest === 'issue' && currentWorkspaceData && selectedPacket ? (
              <IssuePanel key={selectedPacket.issue.id} packet={selectedPacket} workspace={currentWorkspaceData} entries={allEntries} online={online}
                onDialog={openDialog} onRefresh={saved} onNavigate={navigate} />
            ) : currentRoute.dest === 'workspace' && currentWorkspaceData ? (
              <WorkView data={currentWorkspaceData} gitBindings={gitBindings} entries={allEntries} mode={currentRoute.mode} filter={workFilter}
                onFilter={setWorkFilter} onMode={mode => navigate({ ...currentRoute, mode })} onNavigate={navigate}
                onSelect={issueId => openIssue(currentRoute.workspaceId, issueId)} />
            ) : (
              <div className="scroll"><div className="center">
                <Empty title={detailError || (!online ? t('Workspace unavailable') : currentRoute.dest === 'issue' ? t('Loading issue details…') : t('Loading workspace'))}>
                  <a href="/" onClick={event => follow(event, { dest: 'all' })}>{t('All workspaces')}</a>
                </Empty>
              </div></div>
            )}
          </main>
        </div>
      </div>

      {paletteOpen ? <CommandPalette items={paletteItems} onClose={() => setPaletteOpen(false)} /> : null}
      {shortcutsOpen ? <ShortcutsModal onClose={() => setShortcutsOpen(false)} /> : null}

      {dialog ? (
        <IssueForm
          key={dialog.id}
          dialog={dialog}
          workspace={currentWorkspaceData}
          workspaces={workspaces}
          onSaved={saved}
          onCreated={(issue) => {
            if (!issue.parentId) {
              navigate({ dest: 'issue', workspaceId: issue.workspaceId, issueId: issue.id });
            }
          }}
          onReload={(nextPacket) => {
            setDialog((previous) =>
              previous?.id === dialog.id
                ? { ...previous, id: crypto.randomUUID(), packet: nextPacket, refreshed: true }
                : previous
            );
            saved();
          }}
          onClose={() => setDialog((previous) => (previous?.id === dialog.id ? null : previous))}
        />
      ) : null}
    </OnlineContext.Provider>
  );
}
