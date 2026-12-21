import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Actor, GitBinding, Workspace } from '../src/contracts';
import { ApiError, command, errorText, request, setCsrf } from './api';
import type { IssueData, UiStatus, WorkspaceData } from './api';
import { useCodeText } from './CardKit';
import { AsyncForm, Empty, Field, Modal, OnlineContext } from './components';
import { DecisionPane, useDecisionInbox, useDecisionSelection } from './Decisions';
import { useDesktopAttention } from './DesktopAttention';
import { BrandMark, UiIcon } from './Icons';
import type { UiIconName } from './Icons';
import { IssueForm } from './IssueForms';
import type { IssueDialog } from './IssueForms';
import { IssuePanel } from './IssuePanel';
import { usePreferences, useText } from './Preferences';
import { asBoardColumn, parseLocation, poolRoute, resolveLegacyRedirect, routeUrl } from './routes';
import type { AppRoute, LegacyLink, SettingsSection } from './routes';
import type { WorkData } from './work-model';
import { PoolView, RunsView, SettingsView } from './WorkspaceViews';

const SETTINGS_NAV: readonly [SettingsSection, UiIconName, string][] = [
  ['general', 'globe', 'General'],
  ['notify', 'bell', 'Notifications'],
  ['workspace', 'folder', 'Workspace'],
  ['agents', 'agent', 'Agents'],
  ['automation', 'run', 'Automation'],
  ['checks', 'test', 'Test commands']
];

const LAST_WORKSPACE_KEY = 'agiledev.lastWorkspaceId';
const runsRoute: AppRoute = { dest: 'runs', workspaceId: null, runId: null };

function readLocation() {
  return parseLocation(
    location.pathname,
    location.search,
    history.state?.poolMode === 'board' ? 'board' : 'list',
    asBoardColumn(history.state?.poolColumn)
  );
}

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
    ['G A / D / W / S', 'Go to Requirements / Needs you / Workspace / Settings'],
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
  const [parsed, setParsed] = useState(readLocation);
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
  const [lastWorkspaceId, setLastWorkspaceId] = useState<string | null>(() => {
    try { return localStorage.getItem(LAST_WORKSPACE_KEY); } catch { return null; }
  });
  const drawerTrigger = useRef<HTMLElement | null>(null);
  const sidebar = useRef<HTMLElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [dialog, setDialog] = useState<IssueDialog | null>(null);
  const [sectionOpen, setSectionOpen] = useState<Record<string, boolean>>({});
  const gPressedAt = useRef(-Infinity);

  const toggleNavigation = useCallback(() => {
    drawerTrigger.current = document.activeElement as HTMLElement | null;
    setMenuOpen((open) => !open);
  }, []);
  useEffect(() => {
    if (menuOpen) sidebar.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
  }, [menuOpen]);

  const currentRoute: AppRoute = parsed.route;
  const legacy: LegacyLink | null = parsed.legacy;
  const routeWorkspaceId = currentRoute.workspaceId;
  const workspaceId = routeWorkspaceId ?? workspaces.find(workspace => workspace.id === lastWorkspaceId)?.id ?? workspaces[0]?.id ?? null;
  const openWorkspaceId = currentRoute.dest === 'pool' ? workspaceId : null;
  useEffect(() => {
    if (currentRoute.dest === 'runs' || !routeWorkspaceId || !workspaces.some(workspace => workspace.id === routeWorkspaceId)) return;
    setLastWorkspaceId(routeWorkspaceId);
    try { localStorage.setItem(LAST_WORKSPACE_KEY, routeWorkspaceId); } catch {}
  }, [currentRoute.dest, routeWorkspaceId, workspaces]);

  const inbox = useDecisionInbox(actor, refresh, inboxLimit);

  const navigate = useCallback((next: AppRoute, replace = false) => {
    const url = routeUrl(next);
    const state = next.dest === 'pool' && next.issueId
      ? { poolMode: next.mode, ...(next.mode === 'board' && next.column ? { poolColumn: next.column } : {}) }
      : null;
    if (replace) history.replaceState(state, '', url);
    else if (url !== `${location.pathname}${location.search}`) history.pushState(state, '', url);
    else if (state?.poolMode !== history.state?.poolMode || state?.poolColumn !== history.state?.poolColumn) history.replaceState(state, '', url);
    setParsed({ route: next, legacy: null });
    setMenuOpen(false);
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
    const pop = () => setParsed(readLocation());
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

  const activeIssueId = currentRoute.dest === 'pool' ? currentRoute.issueId ?? null : null;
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
    if (online && workspaceId && workspaces.some(workspace => workspace.id === workspaceId)) {
      openDialog({ kind: 'create', defaultWorkspaceId: workspaceId });
    }
  }, [online, workspaces, workspaceId, openDialog]);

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
        else if (key === 'a') navigate(poolRoute());
        else if (key === 'w') navigate(poolRoute(workspaceId));
        else navigate({ dest: 'settings', workspaceId: lastWorkspaceId, section: 'general' });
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
      try { localStorage.removeItem(LAST_WORKSPACE_KEY); } catch {}
      setPaletteOpen(false);
      setShortcutsOpen(false);
    } catch (error) {
      setFatal(errorText(error));
    }
  }

  function registered(workspace: Workspace, binding?: GitBinding) {
    if (binding) setGitBindings(previous => new Map(previous).set(binding.id, binding));
    saved();
    navigate(poolRoute(workspace.id));
    setWorkFilter('');
  }

  const allEntries = inbox.data?.entries ?? [];
  const selectedPacket = packet?.issue.id === activeIssueId && packet?.issue.workspaceId === workspaceId ? packet : null;
  const workRoute = poolRoute(workspaceId);
  const liveRunCount = currentWorkspaceData?.activeRuns.filter(run => ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING'].includes(run.state)).length ?? 0;
  const paletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];
    for (const ws of workspaces) {
      items.push({ id: `ws:${ws.id}`, label: `${t('Workspace')}: ${ws.name}`, icon: 'folder',
        run: () => navigate(poolRoute(ws.id)) });
      for (const issue of workspacesById.get(ws.id)?.issues ?? []) {
        items.push({ id: `issue:${issue.id}`, label: issue.titleSuffix,
          meta: workspaces.length > 1 ? `${ws.name} · ${issue.key}` : issue.key, icon: issue.parentId ? 'work' : 'doc',
          run: () => navigate(poolRoute(ws.id, 'list', issue.id)) });
      }
    }
    items.push({ id: 'nav:pool', label: t('Requirements'), icon: 'list', run: () => navigate(poolRoute()) },
      { id: 'nav:decisions', label: t('Decision inbox'), icon: 'inbox', run: () => navigate({ dest: 'decisions', workspaceId, entryId: null, issueId: null, kind: null }) },
      { id: 'nav:runs', label: t('Runs'), icon: 'run', run: () => navigate(runsRoute) },
      ...SETTINGS_NAV.map(([section, icon, label]) => ({ id: `nav:settings:${section}`, label: `${t('Settings')}: ${t(label)}`, icon,
        run: () => navigate({ dest: 'settings', workspaceId, section }) })));
    if (workspaceId) items.push({ id: 'nav:board', label: t('Board'), icon: 'board', run: () => navigate(poolRoute(workspaceId, 'board')) });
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

  const decisionsRoute: AppRoute = { dest: 'decisions', workspaceId: null, entryId: null, issueId: null, kind: null };
  const settingsRoute: AppRoute = { dest: 'settings', workspaceId: null, section: 'general' };
  const requirementsRoute = poolRoute();
  const follow = (event: React.MouseEvent, route: AppRoute) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(route);
    if (menuOpen) drawerTrigger.current?.focus();
  };
  const mode = currentRoute.dest === 'pool' ? currentRoute.mode : 'list';
  const column = currentRoute.dest === 'pool' && currentRoute.mode === 'board' ? currentRoute.column : undefined;
  const openIssue = (targetWorkspaceId: string, issueId: string) =>
    navigate(poolRoute(targetWorkspaceId, mode, issueId, targetWorkspaceId === workspaceId ? column : undefined));
  const closeIssue = () => navigate(poolRoute(workspaceId, mode, undefined, column));
  return (
    <OnlineContext.Provider value={online}>
      <div className={`shell${menuOpen ? ' menu' : ''}`}>
        <button type="button" className="icon-btn menu-btn" aria-label={t('Open navigation')} aria-expanded={menuOpen} aria-controls="sidebar" onClick={toggleNavigation}>
          <UiIcon name="menu" />
        </button>
        <nav className="side5" id="sidebar" ref={sidebar} aria-label={t('Main navigation')}>
          <a className="brand5" href="/" onClick={event => follow(event, requirementsRoute)}><BrandMark size={32} /><span>AgileDev</span></a>
          <button type="button" className="find5" aria-label={t('Search issues, workspaces, actions…')} onClick={() => setPaletteOpen(true)}>
            <UiIcon name="search" size={14} /><span className="cut">{t('Search')}</span><span className="kbd">Ctrl K</span>
          </button>
          <div className="nav5">
            <a className="tab5" href={routeUrl(decisionsRoute)} aria-current={currentRoute.dest === 'decisions' ? 'page' : undefined} onClick={event => follow(event, decisionsRoute)}>
              <UiIcon name="inbox" size={18} />
              <span className="needs5"><span>{t('Decision inbox')}</span>
                <span className={`cnt5${attentionCount ? '' : ' zero'}`} aria-live="polite" aria-label={t('{count} in Needs you').replace('{count}', String(attentionCount ?? 0))}>{attentionCount ?? 0}</span>
              </span>
            </a>
            <a className="tab5" href={routeUrl(requirementsRoute)} aria-current={currentRoute.dest === 'pool' ? 'page' : undefined} onClick={event => follow(event, requirementsRoute)}>
              <UiIcon name="list" size={18} /><span>{t('Requirements')}</span>
            </a>
            <a className="tab5" href={routeUrl(runsRoute)} aria-current={currentRoute.dest === 'runs' ? 'page' : undefined} onClick={event => follow(event, runsRoute)}>
              <UiIcon name="run" size={18} /><span>{t('Runs')}</span>
            </a>
          </div>
          <div className="foot5">
            <a className="tab5" href={routeUrl(settingsRoute)} aria-current={currentRoute.dest === 'settings' ? 'page' : undefined} onClick={event => follow(event, settingsRoute)}>
              <UiIcon name="gear" size={18} /><span>{t('Settings')}</span>
            </a>
            <div className="foot5-row">
              <button type="button" className="btn ghost sm" onClick={() => setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN')} aria-label={t('Switch language')}>{locale === 'zh-CN' ? 'EN' : '中文'}</button>
              <button type="button" className="icon-btn" title={`${t('Shortcuts')} (?)`} aria-label={t('Shortcuts')} onClick={() => setShortcutsOpen(true)}><UiIcon name="kbd" /></button>
            </div>
            {online ? <div className="conn"><span className="conn-dot" aria-hidden="true" /><span className="cut">{t('Local service connected')}</span></div>
              : <div className="offline" role="alert"><UiIcon name="off" size={14} /><span>{t('Disconnected. Reconnecting…')}</span></div>}
          </div>
        </nav>
        <div className="scrim" aria-hidden="true" onClick={() => { setMenuOpen(false); drawerTrigger.current?.focus(); }} />
        <main id="main" className="main" tabIndex={-1}>
          {fatal ? <p className="error main-alert" role="alert">{t(fatal)}</p> : null}
          {currentRoute.dest === 'decisions' ? (
            <DecisionPane feed={inbox} selection={decisionSelection} activeWorkspaceId={workspaceId} liveRunCount={liveRunCount}
              workspaces={workspaces} workspacesById={workspacesById} attentionCount={attentionCount}
              onMore={() => setInboxLimit(limit => limit + 100)} onNavigate={navigate} onOpenIssue={openIssue}
              onOpenWork={() => navigate(workRoute)} onRetry={saved} />
          ) : currentRoute.dest === 'settings' ? (
            <SettingsView section={currentRoute.section} workspaceId={workspaceId} workspaces={workspaces} workspacesLoaded={workspacesLoaded} workspacesById={workspacesById}
              gitBindings={gitBindings} online={online} attention={desktopAttention}
              ownerClaimed={ownerClaimed} desktopSession={actor.channel === 'desktop'} onSaved={saved}
              onRegistered={registered} onNavigate={navigate} onLogout={() => void logout()} />
          ) : currentRoute.dest === 'runs' ? (
            <RunsView workspaces={workspaces} workspacesLoaded={workspacesLoaded} workspacesById={workspacesById}
              workspaceId={workspaceId} runId={currentRoute.runId} online={online} onSelectIssue={openIssue} />
          ) : (
            <PoolView workspaces={workspaces} workspacesLoaded={workspacesLoaded} workspacesById={workspacesById} data={currentWorkspaceData}
              workspaceId={workspaceId} mode={mode} column={column} issueId={activeIssueId} gitBindings={gitBindings} inbox={inbox.global}
              entries={allEntries} filter={workFilter} online={online} onCreate={openCreateRequirement} onRegistered={registered}
              onFilter={setWorkFilter} onNavigate={navigate}
              inspector={activeIssueId && (currentWorkspaceData && selectedPacket ? (
                <IssuePanel key={selectedPacket.issue.id} packet={selectedPacket} workspace={currentWorkspaceData} entries={allEntries} online={online}
                  onDialog={openDialog} onRefresh={saved} onNavigate={navigate} onClose={closeIssue} mode={mode} column={column}
                  sectionOpen={sectionOpen} onToggleSection={(key, open) => setSectionOpen(previous => ({ ...previous, [key]: open }))} />
              ) : <>
                <header className="bar"><span className="grow" /><button type="button" className="icon-btn" aria-label={t('Close details')} onClick={closeIssue}><UiIcon name="x" size={16} /></button></header>
                <div className="scroll"><div className="center"><Empty title={detailError || (!online ? t('Workspace unavailable') : t('Loading issue details…'))} /></div></div>
              </>)} />
          )}
        </main>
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
              openIssue(issue.workspaceId, issue.id);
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
