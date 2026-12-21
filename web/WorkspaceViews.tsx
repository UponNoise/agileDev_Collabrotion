import { lazy, Suspense, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { Actor, GitBinding, Run, Workspace } from '../src/contracts';
import { ApiError, command, errorText, formKey, harnessName, mutation, request } from './api';
import type { DisplayIssue, InboxEntry, WakeSettingsData, WorkspaceData } from './api';
import { AuditDetails, useCodeText, useSentence } from './CardKit';
import { AsyncForm, Field, Modal, OnlineContext } from './components';
import { openDecisionCard } from './Decisions';
import type { InboxData } from './Decisions';
import { DesktopAttentionSettings, useDesktopAttention } from './DesktopAttention';
import { Avatar, ProgressRing, StatusIcon, UiIcon, WorkspaceBadge } from './Icons';
import { runnerLabels } from './locales';
import { useDateText, usePreferences, useRoleWords, useText } from './Preferences';
import type { Theme } from './Preferences';
import { poolRoute, routeUrl, SETTINGS_SECTIONS } from './routes';
import type { AppRoute, SettingsSection, WorkMode } from './routes';
import { runResultSentence } from './sentences';
import { RunTranscriptDrawer } from './RunTranscriptDrawer';
import {
  activeRunForIssue,
  actorInitials,
  boardColumns,
  boardTiles,
  formatElapsed,
  inferAgentHarness,
  isActiveAgent,
  isTerminal,
  ROLE_LABEL,
  isNeedsYou,
  issueIconKind,
  issueStatusForWorkspace,
  matchesFilter,
  orderedTasks,
  requirementProgress,
  whoActs,
  workspaceAttentionCount,
  workspaceRepoLabel
} from './work-model';
import type { BoardColumnId, WorkData } from './work-model';

function useTick(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export { whoActs };

function followLink(event: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'preventDefault'>, select: () => void) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  select();
}

export function IssueTableRow({ className, onSelect, children, rowRef }: {
  className?: string; onSelect(): void; children: ReactNode; rowRef?: React.Ref<HTMLTableRowElement>;
}) {
  return <tr ref={rowRef} className={className} onClick={event => {
    if (!(event.target as Element).closest('a,button,input,select,textarea,label')) followLink(event, onSelect);
  }}>{children}</tr>;
}

export function PoolView({ workspaces, workspacesLoaded, workspacesById, data, workspaceId, mode, column, issueId, gitBindings, inbox,
  entries, filter, online, onCreate, onRegistered, onFilter, onNavigate, inspector }: {
  workspaces: readonly Workspace[]; workspacesLoaded: boolean; workspacesById: ReadonlyMap<string, WorkData>; data: WorkData | null;
  workspaceId: string | null; mode: WorkMode; column?: BoardColumnId; issueId: string | null; gitBindings: ReadonlyMap<string, GitBinding>; inbox: InboxData | null;
  entries: readonly InboxEntry[]; filter: string; online: boolean; onCreate(): void; onRegistered(workspace: Workspace, binding?: GitBinding): void;
  onFilter(value: string): void; onNavigate(route: AppRoute): void; inspector: ReactNode;
}) {
  const t = useText();
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false);
  const selected = workspaces.find(workspace => workspace.id === workspaceId);
  return <div className={`pool5${issueId ? ' with-insp' : ''}`}>
    <div className="pool5-main scroll">
      <header className="heading5">
        <div><h1>{t('Requirements')}</h1><p>{t('Requirements and tasks by workspace. Open one to work on it at the right.')}</p></div>
        <button type="button" className="primary5" disabled={!selected || !online} onClick={onCreate}>
          <UiIcon name="plus" size={16} />{t('New requirement')}
        </button>
      </header>
      {workspaces.length ? <div className="wtabs" role="tablist" aria-label={t('Workspaces')}>
        {workspaces.map((workspace, index) => {
          const snapshot = workspacesById.get(workspace.id);
          const open = snapshot?.issues.filter(issue => !issue.parentId && !isTerminal(issue)).length;
          const waiting = workspaceAttentionCount(workspace.id, inbox);
          const route = poolRoute(workspace.id, mode);
          const active = workspace.id === workspaceId;
          return <a key={workspace.id} className="wtab" role="tab" id={`pool-workspace-${index}`} href={routeUrl(route)}
            aria-selected={active} aria-controls="pool-workspace-panel" tabIndex={active || (!selected && index === 0) ? 0 : -1}
            onClick={event => followLink(event, () => onNavigate(route))} onKeyDown={event => {
              if (event.key === ' ') return followLink(event, () => onNavigate(route));
              const size = workspaces.length;
              const next = event.key === 'ArrowRight' ? (index + 1) % size : event.key === 'ArrowLeft' ? (index - 1 + size) % size
                : event.key === 'Home' ? 0 : event.key === 'End' ? size - 1 : -1;
              if (next < 0) return;
              event.preventDefault();
              onNavigate(poolRoute(workspaces[next]!.id, mode));
              document.getElementById(`pool-workspace-${next}`)?.focus();
            }}>
            <WorkspaceBadge name={workspace.name} /><span className="cut">{workspace.name}</span>
            <span className="wcnt" title={t('Open requirements')}>{open ?? '—'}</span>
            {waiting ? <span className="wwait" title={t('{count} in Needs you').replace('{count}', String(waiting))}>{waiting}</span> : null}
          </a>;
        })}
        <button type="button" className="btn sm addws5" disabled={!online} onClick={() => setAddWorkspaceOpen(true)}>
          <UiIcon name="plus" size={13} />{t('Add workspace')}
        </button>
      </div> : null}
      <div id="pool-workspace-panel" role={selected ? 'tabpanel' : undefined}
        aria-labelledby={selected ? `pool-workspace-${workspaces.indexOf(selected)}` : undefined}>
        {data ? <WorkView data={data} gitBindings={gitBindings} entries={entries} mode={mode} column={column} filter={filter} issueId={issueId}
          onFilter={onFilter} onMode={next => onNavigate(poolRoute(data.workspace.id, next, issueId ?? undefined))}
          onColumn={next => onNavigate(poolRoute(data.workspace.id, 'board', issueId ?? undefined, next))}
          onSelect={next => onNavigate(poolRoute(data.workspace.id, mode, next, column))} />
          : workspacesLoaded && !workspaces.length ? <>
            <h2>{t('Create your first workspace')}</h2><p className="dim">{t('Register a project directory to start planning requirements.')}</p>
            <WorkspaceRegistration onRegistered={onRegistered} />
          </> : <p role="status">{t(!online || (workspacesLoaded && !selected) ? 'Workspace unavailable' : 'Loading workspace')}</p>}
      </div>
    </div>
    {issueId ? <aside className="insp5" aria-label={t('Issue details')}>
      {inspector}
    </aside> : null}
    {addWorkspaceOpen ? <AddWorkspaceModal onClose={() => setAddWorkspaceOpen(false)}
      onRegistered={(workspace, binding) => { setAddWorkspaceOpen(false); onRegistered(workspace, binding); }} /> : null}
  </div>;
}

export function withTriageCount(status: string, issue: DisplayIssue, entries: readonly InboxEntry[], t: (key: string) => string): string {
  if (issue.state !== 'DONE') return status;
  const count = entries.filter(entry => entry.issueId === issue.id && entry.kind === 'DEFECT_TRIAGE' && isNeedsYou(entry)).length;
  return count > 0 ? `${status} · ${count === 1 ? t('1 report to review') : t('{count} reports to review').replace('{count}', String(count))}` : status;
}

export function LiveChip({ startedAt, now }: { startedAt: string; now: number }) {
  const elapsed = Math.max(0, now - Date.parse(startedAt));
  return (
    <span className="chip">
      <span className="live" aria-hidden="true" />
      <span className="mono">{formatElapsed(elapsed)}</span>
    </span>
  );
}

function WorkRow({
  issue,
  workspace,
  entries,
  now,
  mode,
  column,
  flat = false,
  depth = 0,
  onSelect,
  selected,
  lead,
  needsYou,
  progress
}: {
  issue: DisplayIssue;
  workspace: WorkData;
  entries: readonly InboxEntry[];
  now: number;
  mode?: WorkMode;
  column?: BoardColumnId;
  flat?: boolean;
  depth?: number;
  onSelect(issueId: string): void;
  selected: boolean;
  lead: ReactNode;
  needsYou: boolean;
  progress?: ReturnType<typeof requirementProgress>;
}) {
  const t = useText();
  const render = useSentence();
  const roleWords = useRoleWords();
  const run = activeRunForIssue(workspace.activeRuns, issue.id);
  const icon = issueIconKind(issue, run);
  const statusText = withTriageCount(render(issueStatusForWorkspace(issue, workspace, entries, roleWords)), issue, entries, t);
  const actor = whoActs(issue, workspace.actors, t('You'), entries, t('PM'));
  const live = run && ['STARTING', 'RUNNING', 'STOPPING'].includes(run.state);
  const prioTone = issue.priority === 0 ? 'crit' : issue.priority === 1 ? 'warn' : '';
  return (
    <IssueTableRow className={flat ? (selected ? 'selected' : undefined) : `${issue.parentId ? 'child' : 'requirement'}${selected ? ' selected' : ''}`} onSelect={() => onSelect(issue.id)}>
      <td><div className="c-title" style={!flat && depth > 0 ? { paddingLeft: `${depth * 18}px` } : undefined}>
        {lead}
        <a href={routeUrl(poolRoute(issue.workspaceId, mode ?? 'list', issue.id, column))} title={issue.titleSuffix} aria-current={selected ? 'true' : undefined}
          onClick={event => followLink(event, () => onSelect(issue.id))}>
          {progress && progress.total > 0 && issue.state !== 'DONE' ? <ProgressRing done={progress.done} total={progress.total} /> : <StatusIcon kind={icon.kind} progress={icon.progress} />}
          {issue.priority !== 2 ? <span className={`chip prio-chip ${prioTone}`}>P{issue.priority}</span> : null}
          <span className="key mono">{issue.key}</span><span className="cut">{issue.titleSuffix}</span>
        </a>
      </div></td>
      <td><span className="pill5" title={statusText}>{statusText}</span>
        {needsYou ? <span className="chip you">{t('Decision inbox')}</span> : null}
        {live ? <LiveChip startedAt={run.startedAt ?? run.createdAt} now={now} /> : null}
      </td>
      <td><span className={`who5${actor.isYou ? ' you' : ''}`}>
        <Avatar name={actor.name} initials={actor.isYou ? t('You').slice(0, 1) : actor.name ? actorInitials(actor.name) : undefined} isYou={actor.isYou} />
        <span className="cut">{actor.name ?? t('Unassigned')}</span>
      </span></td>
    </IssueTableRow>
  );
}

function WorkView({
  data,
  gitBindings,
  entries,
  mode,
  column,
  filter,
  issueId,
  onFilter,
  onMode,
  onColumn,
  onSelect
}: {
  data: WorkData;
  gitBindings: ReadonlyMap<string, GitBinding>;
  entries: readonly InboxEntry[];
  mode: WorkMode;
  column?: BoardColumnId;
  filter: string;
  issueId: string | null;
  onFilter(value: string): void;
  onMode(mode: WorkMode): void;
  onColumn(column: BoardColumnId | undefined): void;
  onSelect(issueId: string): void;
}) {
  const t = useText();
  const repo = workspaceRepoLabel(data.workspace, gitBindings, t);
  const render = useSentence();
  const [toggled, setToggled] = useState<Set<string>>(() => new Set());
  const hasLiveRuns = data.activeRuns.some((run) => ['STARTING', 'RUNNING', 'STOPPING'].includes(run.state));
  const now = useTick(hasLiveRuns);
  const roots = useMemo(() => {
    const top = data.issues.filter((issue) => !issue.parentId);
    return orderedTasks(top);
  }, [data.issues]);

  const toggleGroup = (id: string) => {
    setToggled((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const board = mode === 'board';
  const boardData = useMemo(() => (board ? boardColumns(data.issues, filter) : null), [board, data.issues, filter]);
  const tiles = useMemo(() => (board && boardData ? boardTiles(boardData.columns, entries) : []), [board, boardData, entries]);
  const activeColumn = useMemo(
    () => (board && boardData && column ? boardData.columns.find((item) => item.id === column) ?? null : null),
    [board, boardData, column]
  );

  return (
    <>
      <div className="tools5">
        <label className="search5">
          <UiIcon name="search" size={14} />
          <span className="sr-only">{t('Filter issues')}</span>
          <input
            value={filter}
            placeholder={t('Search title or key')}
            aria-label={t('Filter issues')}
            onChange={(event) => onFilter(event.target.value)}
          />
        </label>
        <span className={`repo-pill${repo.mono ? ' mono' : ''}`}><UiIcon name={repo.isGit ? 'git' : 'folder'} size={12} /><span className="cut">{repo.text}</span></span>
        <span className="grow" />
        <span className="seg" role="group" aria-label={t('View')}>
          <button type="button" aria-pressed={!board} onClick={() => onMode('list')}>
            <UiIcon name="list" size={14} />
            {t('List')}
          </button>
          <button type="button" aria-pressed={board} onClick={() => onMode('board')}>
            <UiIcon name="board" size={14} />
            {t('Board')}
          </button>
        </span>
      </div>
        {board && boardData ? (
          activeColumn ? (
            <>
              <div className="bcol6">
                <a className="back6" href={routeUrl(poolRoute(data.workspace.id, 'board'))} onClick={event => followLink(event, () => onColumn(undefined))}>
                  <UiIcon name="chev" size={13} /><span>{t('Board')}</span>
                </a>
                <span className="bcol6-t">
                  <StatusIcon kind={activeColumn.icon} progress={activeColumn.progress} />
                  {activeColumn.id === 'done' ? render({ key: 'Done', values: {} }) : t(activeColumn.labelKey)}
                </span>
                <span className="wcnt">{activeColumn.items.length}</span>
              </div>
              <table className="itab">
                <thead><tr><th scope="col">{t('Run issue')}</th><th scope="col">{t('Status')}</th><th scope="col">{t('Who acts')}</th></tr></thead>
                <tbody>{activeColumn.items.length ? activeColumn.items.map(item => (
                  <WorkRow key={item.id} issue={item} workspace={data} entries={entries} now={now} mode="board" column={activeColumn.id} flat
                    onSelect={onSelect} selected={issueId === item.id} lead={null}
                    needsYou={entries.some(entry => entry.issueId === item.id && isNeedsYou(entry))} />
                )) : <tr><td colSpan={3} className="muted">{t('Nothing in this column yet')}</td></tr>}</tbody>
              </table>
            </>
          ) : (
            <>
              <div className="tiles6">
                {tiles.map((tile) => (
                  <a
                    key={tile.id}
                    className={`tile6${tile.waitingCount ? ' wait' : ''}`}
                    href={routeUrl(poolRoute(data.workspace.id, 'board', undefined, tile.id))}
                    onClick={(event) => followLink(event, () => onColumn(tile.id))}
                  >
                    <div className="tile6-h">
                      <StatusIcon kind={tile.icon} progress={tile.progress} />
                      <span>{tile.id === 'done' ? render({ key: 'Done', values: {} }) : t(tile.labelKey)}</span>
                      <b>{tile.count}</b>
                    </div>
                    <ul>
                      {tile.preview.length ? tile.preview.map((item) => (
                        <li key={item.id}><span className="mono">{item.key}</span><span className="cut">{item.titleSuffix}</span></li>
                      )) : <li className="muted">{t('Nothing here')}</li>}
                    </ul>
                    <span className="more6">
                      {tile.waitingCount ? <><span className="wwait">{tile.waitingCount}</span>{(tile.waitingCount === 1 ? t('{count} needs you') : t('{count} need you')).replace('{count}', '')}</> : null}
                      {tile.waitingCount && tile.moreCount ? <span className="sep6">·</span> : null}
                      {tile.moreCount ? t('{count} more').replace('{count}', String(tile.moreCount)) : null}
                    </span>
                  </a>
                ))}
              </div>
              {boardData.notOnBoard.length ? (
                <p className="muted board-rest">
                  {t('Not on the board')}:{' '}
                  {boardData.notOnBoard.map((issue, index) => (
                    <span key={issue.id}>
                      {index > 0 ? ', ' : ''}
                      <a className="lnk" href={routeUrl(poolRoute(issue.workspaceId, 'board', issue.id))}
                        onClick={(event) => followLink(event, () => onSelect(issue.id))}>
                        {issue.titleSuffix} ({render({ key: issue.state === 'ON_HOLD' ? 'On hold' : 'abandoned', values: {} })})
                      </a>
                    </span>
                  ))}
                </p>
              ) : null}
            </>
          )
        ) : (
          <table className="itab">
            <thead><tr><th scope="col">{t('Requirement')}</th><th scope="col">{t('Status')}</th><th scope="col">{t('Who acts')}</th></tr></thead>
            <tbody>{(() => {
              const hasDescendantMatch = (node: DisplayIssue, parentTitle?: string): boolean => {
                if (matchesFilter(node, filter, parentTitle)) return true;
                return data.issues.filter(c => c.parentId === node.id).some(c => hasDescendantMatch(c, node.titleSuffix));
              };
              const hasDescendantNeedsYou = (nodeId: string): boolean => {
                if (entries.some(entry => entry.issueId === nodeId && isNeedsYou(entry))) return true;
                return data.issues.filter(c => c.parentId === nodeId).some(c => hasDescendantNeedsYou(c.id));
              };
              const renderNode = (node: DisplayIssue, depth: number, parentTitle?: string): ReactNode => {
                const directChildren = orderedTasks(data.issues.filter(child => child.parentId === node.id));
                const visibleChildren = filter.trim()
                  ? directChildren.filter(child => hasDescendantMatch(child, node.titleSuffix))
                  : directChildren;
                if (filter.trim() && !matchesFilter(node, filter, parentTitle) && !visibleChildren.length) return null;
                const closed = !filter.trim() && (isTerminal(node) ? !toggled.has(node.id) : toggled.has(node.id));
                const needsYou = entries.some(entry => entry.issueId === node.id && isNeedsYou(entry))
                  || (closed && directChildren.some(child => hasDescendantNeedsYou(child.id)));
                const lead = directChildren.length ? (
                  <button type="button" className="tg5" aria-expanded={!closed}
                    aria-label={`${closed ? t('Expand') : t('Collapse')} ${node.titleSuffix}`} onClick={() => toggleGroup(node.id)}>
                    <UiIcon name="chev" size={13} />
                  </button>
                ) : depth > 0 ? <span className="tl5" aria-hidden="true" /> : <span className="tg5" aria-hidden="true" />;
                return <Fragment key={node.id}>
                  <WorkRow issue={node} workspace={data} entries={entries} now={now} depth={depth} onSelect={onSelect}
                    selected={issueId === node.id} lead={lead} needsYou={needsYou}
                    progress={directChildren.length ? requirementProgress(node.id, data.issues, entries) : undefined} />
                  {closed ? null : visibleChildren.map(child => renderNode(child, depth + 1, node.titleSuffix))}
                </Fragment>;
              };
              const rows = roots.map(req => renderNode(req, 0)).filter(Boolean);
              return rows.length ? rows : <tr><td colSpan={3} className="muted">{t(data.issues.length ? 'No matching issues' : 'No requirements yet')}</td></tr>;
            })()}</tbody>
          </table>
        )}
    </>
  );
}

const REGISTER_ERRORS: Record<string, string> = {
  GIT_WORKSPACE_REQUIRED: 'This folder is not a Git repository.',
  UNSUPPORTED_PROVIDER: 'Its origin is not a GitHub repository.',
  GIT_BINDING_UNAVAILABLE: 'Cannot read the origin remote of this repository.'
};

function WorkspaceRegisterForm({
  inModal = false,
  onCancel,
  onRegistered
}: {
  inModal?: boolean;
  onCancel?(): void;
  onRegistered(workspace: Workspace, binding?: GitBinding): void;
}) {
  const t = useText();
  const online = useContext(OnlineContext);
  const [name, setName] = useState('');
  const [prefix, setPrefix] = useState('');
  const [prefixEdited, setPrefixEdited] = useState(false);
  const [root, setRoot] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const key = useRef(crypto.randomUUID());

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !online) return;
    setBusy(true);
    setError('');
    try {
      const result = await mutation<{ workspace: Workspace; binding?: GitBinding }>('workspace_register', {
        idempotencyKey: key.current,
        root: root.trim(),
        name: name.trim(),
        prefix: prefix.trim(),
        bindRemote: 'origin',
        bindRemoteOptional: true
      });
      key.current = crypto.randomUUID();
      onRegistered(result.workspace, result.binding);
    } catch (failure) {
      const known = failure instanceof ApiError ? REGISTER_ERRORS[failure.code] : undefined;
      setError(t(known ?? errorText(failure)));
    } finally {
      setBusy(false);
    }
  }

  const fields = (
    <>
      <p className="notice">
        {t('GitHub repositories are bound automatically for commit verification. Other Git repositories (such as UGit or local repos) and plain folders work directly with local snapshot delivery.')}
      </p>
      <Field label={t('Name')}>
        <input
          name="name"
          required
          maxLength={120}
          autoFocus={inModal}
          value={name}
          onChange={(event) => {
            const next = event.target.value;
            setName(next);
            if (!prefixEdited) setPrefix(next.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase());
          }}
        />
      </Field>
      <Field label={t('Key prefix')}>
        <input
          name="prefix"
          required
          pattern="[A-Z][A-Z0-9]{1,9}"
          maxLength={10}
          placeholder="APP"
          value={prefix}
          onChange={(event) => {
            const next = event.target.value;
            setPrefix(next);
            setPrefixEdited(next !== '');
          }}
        />
      </Field>
      <Field label={t('Project folder')} hint={t('Use an existing absolute directory. Its contents stay local.')}>
        <input
          name="root"
          required
          placeholder="D:\Git\my-project"
          value={root}
          onChange={(event) => setRoot(event.target.value)}
        />
      </Field>
    </>
  );

  return (
    <form onSubmit={(event) => void submit(event)} className={inModal ? undefined : 'settings-form'} aria-busy={busy}>
      <fieldset disabled={busy || !online}>
        {inModal ? <div className="form-body">{fields}</div> : fields}
        {error ? <p className="error" role="alert">{error}</p> : null}
        {busy ? <p className="saving" role="status">{t('Saving…')}</p> : null}
        {inModal ? (
          <footer className="form-footer">
            <button type="button" className="btn" onClick={onCancel}>{t('Cancel')}</button>
            <button type="submit" className="btn primary">{t('Add workspace')}</button>
          </footer>
        ) : (
          <button className="btn primary" type="submit">{t('Register workspace')}</button>
        )}
      </fieldset>
    </form>
  );
}

function AddWorkspaceModal({ onClose, onRegistered }: { onClose(): void; onRegistered(workspace: Workspace, binding?: GitBinding): void }) {
  const t = useText();
  return (
    <Modal title={t('Add a workspace')} onClose={onClose}>
      <WorkspaceRegisterForm inModal onCancel={onClose} onRegistered={onRegistered} />
    </Modal>
  );
}

export function WorkspaceRegistration({ onRegistered }: { onRegistered(workspace: Workspace, binding?: GitBinding): void }) {
  return <WorkspaceRegisterForm onRegistered={onRegistered} />;
}

const Automation = lazy(() => import('./Automation'));

const SECTION_TITLE: Record<SettingsSection, string> = {
  general: 'General',
  notify: 'Notifications',
  workspace: 'Workspace',
  agents: 'Agents',
  automation: 'Automation',
  checks: 'Test commands'
};

function GeneralSettings({ onLogout, ownerClaimed, desktopSession, online }: {
  onLogout(): void; ownerClaimed: boolean; desktopSession: boolean; online: boolean;
}) {
  const { locale, theme, zoom, setLocale, setTheme, setZoom, t } = usePreferences();
  const codeText = useCodeText();
  const [pairingCode, setPairingCode] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  async function showCode() {
    setPairingBusy(true);
    setPairingError(null);
    setCodeCopied(false);
    try { setPairingCode((await request<{ code: string }>('/api/ui/pairing', {})).code); }
    catch (error) { setPairingError(error instanceof ApiError ? error.code : 'SERVICE_UNAVAILABLE'); }
    finally { setPairingBusy(false); }
  }
  const themes: [Theme, string][] = [
    ['system', 'System'],
    ['light', 'Light'],
    ['dark', 'Dark']
  ];
  return (
    <div className="slist">
      <div className="srow">
        <div className="sl">
          <b>{t('Language')}</b>
        </div>
        <span className="seg" role="group" aria-label={t('Language')}>
          <button type="button" aria-pressed={locale === 'zh-CN'} onClick={() => setLocale('zh-CN')}>
            中文
          </button>
          <button type="button" aria-pressed={locale === 'en'} onClick={() => setLocale('en')}>
            English
          </button>
        </span>
      </div>
      <div className="srow">
        <div className="sl">
          <b>{t('Appearance')}</b>
        </div>
        <span className="seg" role="group" aria-label={t('Appearance')}>
          {themes.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={theme === value} onClick={() => setTheme(value)}>
              {t(label)}
            </button>
          ))}
        </span>
      </div>
      <div className="srow srow-wrap">
        <div className="sl">
          <b id="zoom-label">{t('Zoom')}</b>
          <small>{t('Hold Ctrl and scroll; Ctrl+0 resets to 100%.')}</small>
        </div>
        <div className="zoom-controls">
          <button type="button" className="btn sm" aria-label={t('Zoom out')} disabled={zoom <= 50} onClick={() => setZoom(zoom - 5)}>
            −
          </button>
          <input
            type="range"
            min="50"
            max="200"
            step="5"
            value={zoom}
            aria-labelledby="zoom-label"
            aria-valuetext={`${zoom}%`}
            onChange={(event) => setZoom(Number(event.target.value))}
          />
          <button type="button" className="btn sm" aria-label={t('Zoom in')} disabled={zoom >= 200} onClick={() => setZoom(zoom + 5)}>
            +
          </button>
          <output className="mono muted" aria-live="polite">{zoom}%</output>
          {zoom !== 100 ? (
            <button type="button" className="btn sm" onClick={() => setZoom(100)}>
              {t('Reset')}
            </button>
          ) : null}
        </div>
      </div>
      <div className="srow">
        <div className="sl">
          <b>{t('Owner credential')}</b>
          <small>{t('Encrypted by your operating system when protected; open the desktop app to protect a file credential.')}</small>
        </div>
        <span className={ownerClaimed ? 'chip ok' : 'chip'}>{t(ownerClaimed ? 'Protected' : 'In file')}</span>
      </div>
      {desktopSession ? <>
        <div className="srow">
          <div className="sl">
            <b>{t('Open in a browser')}</b>
            <small>{t('Show a one-use pairing code for a local browser.')}</small>
          </div>
          <button type="button" className="btn sm" disabled={!online || pairingBusy} onClick={() => void showCode()}>{t('Show code')}</button>
        </div>
        {pairingCode ? <div className="srow">
          <div className="sl">
            <span>{location.origin}</span>
            <code>{pairingCode}</code>
            <small>{t('Works once; expires in 5 minutes.')}</small>
          </div>
          <button type="button" className="btn sm" onClick={() => {
            void navigator.clipboard.writeText(pairingCode).then(() => setCodeCopied(true), () => setCodeCopied(false));
          }}>{t(codeCopied ? 'Copied' : 'Copy')}</button>
        </div> : null}
        {pairingError ? <p className="error" role="alert">{codeText(pairingError)}</p> : null}
      </> : null}
      <div className="srow">
        <div className="sl">
          <b>{t('Session')}</b>
          <small>{t('Disconnect this browser from the local workspace.')}</small>
        </div>
        <button type="button" className="btn" onClick={onLogout}>
          {t('Sign out')}
        </button>
      </div>
    </div>
  );
}

function WorkspaceSection({ data, gitBindings, onSaved }: {
  data: WorkspaceData; gitBindings: ReadonlyMap<string, GitBinding>; onSaved(): void;
}) {
  const t = useText();
  const binding = gitBindings.get(data.workspace.gitBindingId ?? '');
  const [showBind, setShowBind] = useState(false);

  const repoText = binding
    ? `${binding.repository} (${binding.remote})`
    : data.workspace.gitBindingId
      ? t('GitHub repository bound')
      : data.workspace.commonDir
        ? t('Not bound; delivered as files.')
        : t('Not a Git directory; delivered as files.');

  return (
    <div className="slist">
      <div className="srow">
        <div className="sl">
          <b>{data.workspace.name}</b>
          <small className="mono">{data.workspace.root}</small>
        </div>
      </div>
      <div className="srow">
        <div className="sl">
          <b>{t('Git repository')}</b>
          <small>{repoText}</small>
        </div>
        {data.workspace.commonDir ? (
          <button type="button" className="btn" onClick={() => setShowBind((value) => !value)}>
            {data.workspace.gitBindingId ? t('Rebind') : t('Bind')}
          </button>
        ) : null}
      </div>
      {showBind && data.workspace.commonDir ? (
        <div className="sform-box">
          <AsyncForm
            className="settings-form"
            onDone={() => {
              setShowBind(false);
              onSaved();
            }}
            onSave={(form) =>
              mutation('workspace_git_bind', {
                workspaceId: data.workspace.id,
                ...formKey(form),
                expectedBindingId: data.workspace.gitBindingId ?? null,
                remote: String(form.get('remote'))
              })
            }
          >
            <Field label={t('Local Git remote')}>
              <input name="remote" required defaultValue={binding?.remote ?? 'origin'} />
            </Field>
            <button type="submit" className="btn primary">
              {t('Bind GitHub remote')}
            </button>
          </AsyncForm>
        </div>
      ) : null}
      <AuditDetails
        rows={[
          ['Workspace ID', data.workspace.id],
          ['Issue prefix', data.workspace.prefix],
          ['Git binding', data.workspace.gitBindingId]
        ]}
      />
    </div>
  );
}

function AgentsSection({
  data,
  online,
  onSaved
}: {
  data: WorkspaceData;
  online: boolean;
  onSaved(): void;
}) {
  const t = useText();
  const codeText = useCodeText();
  const dateText = useDateText();
  const [wake, setWake] = useState<WakeSettingsData | null>(null);
  const [wakeBusy, setWakeBusy] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [disabling, setDisabling] = useState<Actor | null>(null);
  const [credential, setCredential] = useState<{ actor: Actor; token?: string } | null>(null);
  const [copied, setCopied] = useState('');

  const loadWake = useCallback(async () => {
    try {
      const result = await command<WakeSettingsData>('wake_settings_get', { workspaceId: data.workspace.id });
      setWake(result);
      setWakeError(null);
    } catch (failure) {
      setWakeError(failure instanceof ApiError ? failure.code : 'SERVICE_UNAVAILABLE');
    }
  }, [data.workspace.id]);

  useEffect(() => {
    void loadWake();
  }, [loadWake]);

  async function toggleWake() {
    if (!wake || wakeBusy || !online) return;
    setWakeBusy(true);
    setWakeError(null);
    try {
      const result = await mutation<{ settings: WakeSettingsData['settings'] }>('wake_settings_update', {
        workspaceId: data.workspace.id,
        expectedVersion: wake.settings.version,
        enabled: !wake.settings.enabled
      });
      setWake((current) => (current ? { ...current, settings: result.settings } : current));
      onSaved();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'VERSION_CONFLICT') {
        await loadWake();
      }
      setWakeError(failure instanceof ApiError ? failure.code : 'SERVICE_UNAVAILABLE');
    } finally {
      setWakeBusy(false);
    }
  }

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(credential?.token ?? '');
      setCopied('Credential copied.');
    } catch {
      setCopied('Select and copy the credential manually.');
    }
  }

  const agents = data.actors.filter((actor) => actor.role !== 'human');
  const active = agents.filter(isActiveAgent);
  const disabled = agents.filter(actor => actor.disabledAt);
  const modeByHarness = new Map<string, string>((wake?.modes ?? []).map((mode) => [mode.harness, mode.fresh]));

  return (
    <div className="slist">
      {active.length ? (
        active.map((actor) => {
          const harness = inferAgentHarness(actor, data.connections, data.issues);
          const verified = harness ? modeByHarness.get(harness) === 'AVAILABLE' : false;
          return (
            <div className="srow" key={actor.id}>
              <div className="sl">
                <b>{actor.name}</b>
                <small>
                  {t(ROLE_LABEL[actor.role])}
                  {' · '}{harness === 'other' ? t('Other (not managed)') : harnessName(harness)}
                </small>
              </div>
              <span className={`chip ${verified ? 'ok' : ''}`}>
                {verified ? t('Can be woken') : t('Wake not verified')}
              </span>
              <button type="button" className="btn sm" disabled={!online} onClick={() => setDisabling(actor)}>{t('Disable')}</button>
            </div>
          );
        })
      ) : disabled.length ? null : (
        <div className="srow">
          <div className="sl">
            <small>{t('No agents enrolled yet.')}</small>
          </div>
        </div>
      )}
      {disabled.length ? <>
        <h3 className="muted">{t('Disabled')}</h3>
        {disabled.map(actor => <div className="srow" key={actor.id}>
          <div className="sl"><b>{actor.name}</b><small>{t(ROLE_LABEL[actor.role])} · {t('Disabled')} {dateText(actor.disabledAt)}</small></div>
        </div>)}
      </> : null}
      <div className="srow">
        <div className="sl">
          <b>{t('Let agents wake each other')}</b>
          <small>{t("Uses the other agent's quota. At most 3 times per issue per day, 10 minutes each.")}</small>
        </div>
        <button
          type="button"
          className="sw"
          role="switch"
          disabled={!wake || wakeBusy || !online}
          aria-checked={Boolean(wake?.settings.enabled)}
          aria-label={t('Let agents wake each other')}
          onClick={() => void toggleWake()}
        />
      </div>
      {wakeError ? (
        <p className="error" role="alert">
          {codeText(wakeError)}
        </p>
      ) : null}
      <div className="srow">
        <div className="sl" />
        <button type="button" className="btn" disabled={!online} onClick={() => setShowAdd((value) => !value)}>
          <UiIcon name="plus" size={14} />
          {t('Add an agent')}
        </button>
      </div>
      {showAdd ? (
        <div className="sform-box">
          <AsyncForm
            className="settings-form"
            onDone={() => {
              setShowAdd(false);
              onSaved();
            }}
            onSave={async (form) => {
              const result = await mutation<{ actor: Actor; token?: string }>('actor_enroll', {
                workspaceId: data.workspace.id,
                ...formKey(form),
                name: String(form.get('name')),
                role: String(form.get('role'))
              });
              setCredential(result);
              setCopied('');
            }}
          >
            <Field label={t('Agent name')}>
              <input name="name" required maxLength={120} />
            </Field>
            <Field label={t('Role')}>
              <select name="role">
                <option value="worker">{t('Developer')}</option>
                <option value="qa">{t('Independent QA')}</option>
                <option value="lead">{t('Lead')}</option>
                <option value="pm">{t('PM')}</option>
              </select>
            </Field>
            <button type="submit" className="btn primary">
              {t('Enroll agent')}
            </button>
          </AsyncForm>
        </div>
      ) : null}
      {credential ? (
        <div className="credential" role="region" aria-label={t('New agent credential')}>
          <h3>{credential.actor.name}</h3>
          {credential.token ? (
            <>
              <p>{t('Shown once. Keep this scoped credential private.')}</p>
              <input
                aria-label={t('New agent credential')}
                type="password"
                readOnly
                value={credential.token}
              />
              <div className="abar-row">
                <button type="button" className="btn primary" onClick={() => void copyToken()}>
                  {t('Copy credential')}
                </button>
                <button type="button" className="btn" onClick={() => setCredential(null)}>
                  {t('Hide credential')}
                </button>
              </div>
              {copied ? <p role="status">{t(copied)}</p> : null}
            </>
          ) : (
            <p>{t('Replayed enrollment does not return the credential. Enroll a new identity if the original response was lost.')}</p>
          )}
        </div>
      ) : null}
      <AuditDetails
        rows={[
          ...agents.map((actor): [string, string] => {
            const via = t(actor.joinedVia === 'connect' ? 'Connected by agiledev connect'
              : actor.joinedVia === 'owner' ? 'Added by you'
                : actor.joinedVia === 'join_request' ? 'Joined by request' : 'Added before join requests');
            return [`${actor.name} · ${actor.id}`, [actor.id, `${via} · ${dateText(actor.joinedAt)}`,
              actor.disabledAt ? `${t('Disabled')} ${dateText(actor.disabledAt)}` : null].filter(Boolean).join(' · ')];
          }),
          ...data.connections.map((conn): [string, string] => [
            `${conn.client.name} (${dateText(conn.initializedAt)})`,
            conn.actorId
          ])
        ]}
      />
      {disabling ? <Modal title={t('Disable {name}?').replace('{name}', () => disabling.name)} onClose={() => setDisabling(null)}>
        <AsyncForm
          onDone={() => { setDisabling(null); onSaved(); }}
          onSave={(form) => {
            const reason = String(form.get('reason') ?? '').trim();
            return mutation('agent_disable', { workspaceId: data.workspace.id, actorId: disabling.id, ...formKey(form), ...(reason ? { reason } : {}) });
          }}
        >
          <div className="form-body">
            <p>{t('It can no longer connect, and its runs are stopped. Tasks assigned to it need another agent. This cannot be undone; to bring it back, it must apply again.')}</p>
            <Field label={t('Reason (optional)')}><textarea name="reason" rows={3} maxLength={1000} /></Field>
          </div>
          <footer className="form-footer">
            <button type="button" className="btn" onClick={() => setDisabling(null)}>{t('Cancel')}</button>
            <button type="submit" className="btn primary" disabled={!online}>{t('Disable')}</button>
          </footer>
        </AsyncForm>
      </Modal> : null}
    </div>
  );
}

function ChecksSection({ data, gitBindings }: { data: WorkspaceData; gitBindings: ReadonlyMap<string, GitBinding> }) {
  const { locale, t } = usePreferences();
  const render = useSentence();
  const repo = workspaceRepoLabel(data.workspace, gitBindings, t);
  return (
    <div className="slist ws-grp">
      <div className="ws-grp-h"><WorkspaceBadge name={data.workspace.name} /><b>{data.workspace.name}</b>
        <span className={`muted cut${repo.mono ? ' mono' : ''}`}>{repo.text}</span><span className="grow" />
      </div>
      {data.profiles.map((profile) => (
        <div className="srow" key={profile.id}>
          <div className="sl">
            <b>{profile.name}</b>
            <small className="mono">{[profile.command, ...profile.args].join(' ')}</small>
            <small>
              {profile.state === 'PROPOSED' ? runnerLabels.pending[locale] : t(profile.builtin ? 'Built-in' : profile.state === 'REJECTED' ? 'Rejected' : 'Approved')}
              {' · '}{render({ key: '{seconds} seconds', values: { seconds: profile.timeoutMs / 1000 } })}
              {profile.criteria?.length ? ` · ${profile.criteria.join(', ')}` : null}
            </small>
          </div>
        </div>
      ))}
      {data.profiles.length ? (
        <AuditDetails rows={data.profiles.map((profile): [string, string] => [profile.name, profile.id])} />
      ) : null}
    </div>
  );
}

const RUN_STATE_LABEL: Record<Run['state'], [string, string]> = {
  QUEUED: ['Queued', ''],
  STARTING: ['Starting', ''],
  RUNNING: ['Running', ''],
  STOPPING: ['Stopping', 'warn'],
  UNCERTAIN: ['Lost', 'crit'],
  SUCCEEDED: ['Completed', 'ok'],
  FAILED: ['Failed', 'crit'],
  CANCELLED: ['Stopped', '']
};

function runKindLabel(kind: Run['kind'], t: (key: string) => string) {
  if (kind === 'lead') return t('Lead decision');
  if (kind === 'pm') return t('Planning and dispatch');
  return kind === 'consult' ? t('Answering') : kind === 'qa' ? t('Independent QA') : t('Development');
}

export function RunsTable({ runs, workspaces, workspacesById, runId, targetRef, online, onSelectIssue, onStop, onInspect }: {
  runs: readonly Run[]; workspaces: readonly Workspace[]; workspacesById: ReadonlyMap<string, WorkData>;
  runId: string | null; targetRef?: React.Ref<HTMLTableRowElement>; online: boolean;
  onSelectIssue(workspaceId: string, issueId: string): void; onStop(run: Run): void; onInspect?(run: Run): void;
}) {
  const t = useText();
  const render = useSentence();
  const dateText = useDateText();
  return <div className="runs-table"><table className="itab runs5">
    <thead><tr>{['Run issue', 'Workspace', 'Run agent', 'Kind', 'Run started', 'Result'].map(label => <th key={label} scope="col">{t(label)}</th>)}</tr></thead>
    <tbody>{runs.length ? runs.map(run => {
      const data = workspacesById.get(run.workspaceId);
      const issue = data?.issues.find(item => item.id === run.issueId);
      const who = data?.actors.find(actor => actor.id === run.actorId)?.name ?? t('Agent');
      const workspace = workspaces.find(item => item.id === run.workspaceId);
      const [stateLabel, tone] = RUN_STATE_LABEL[run.state];
      const live = ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING'].includes(run.state);
      const select = () => onSelectIssue(run.workspaceId, run.issueId);
      const resultLine = run.errorCode ? render(runResultSentence(run.errorCode, { harness: harnessName(run.harness) })) : null;
      const highlighted = run.id === runId;
      return <IssueTableRow key={run.id} className={highlighted ? 'selected' : undefined} rowRef={highlighted ? targetRef : undefined} onSelect={select}>
        <td><div className="c-title"><a href={routeUrl(poolRoute(run.workspaceId, 'list', run.issueId))} title={issue?.titleSuffix}
          onClick={event => followLink(event, select)}>
          {issue ? <><StatusIcon kind={issueIconKind(issue, run).kind} /><span className="key mono">{issue.key}</span></> : null}
          <span className="cut">{issue?.titleSuffix ?? t('Open issue')}</span>
        </a></div></td>
        <td>{workspace?.name}</td>
        <td><span className="who5" title={`${who} · ${harnessName(run.harness)}`}><Avatar name={who} /><span className="cut">{who}</span></span></td>
        <td>{runKindLabel(run.kind, t)}</td>
        <td>{dateText(run.startedAt ?? run.createdAt)}</td>
        <td><div className="run-result">
          <span className={`chip ${tone}`}>{live ? <span className="live" aria-hidden="true" /> : null}{t(stateLabel)}</span>
          {onInspect ? <button type="button" className="btn sm" onClick={() => onInspect(run)}>{t('Session')}</button> : null}
          {live ? <button type="button" className="btn sm" disabled={!online} onClick={() => onStop(run)}>{t('Stop')}</button> : null}
          {run.state === 'UNCERTAIN' ? <button type="button" className="btn sm primary" disabled={!online}
            onClick={() => openDecisionCard(run.workspaceId, run.issueId, 'RUN_RECONCILE')}>{t('Check the run')}</button> : null}
        </div>{resultLine ? <small className="muted">{resultLine}</small> : null}</td>
      </IssueTableRow>;
    }) : <tr><td colSpan={6} className="muted">{t('No runs recorded yet.')}</td></tr>}</tbody>
  </table></div>;
}

const RUN_PAGE_SIZE = 20;

export function RunsView({ workspaces, workspacesLoaded, workspacesById, workspaceId, runId, online, onSelectIssue }: {
  workspaces: readonly Workspace[]; workspacesLoaded: boolean; workspacesById: ReadonlyMap<string, WorkData>;
  workspaceId: string | null; runId: string | null; online: boolean; onSelectIssue(workspaceId: string, issueId: string): void;
}) {
  const t = useText();
  const dateText = useDateText();
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{ runs: Run[]; total: number } | null>(null);
  const [targeted, setTargeted] = useState<Run | null>(null);
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState<Run | null>(null);
  const [inspecting, setInspecting] = useState<Run | null>(null);
  const targetRef = useRef<HTMLTableRowElement>(null);

  useEffect(() => {
    setTargeted(null);
    if (!runId || !workspaceId) return;
    let active = true;
    void command<{ run: Run }>('run_get', { workspaceId, runId })
      .then(result => { if (active) setTargeted(result.run); }, () => {});
    return () => { active = false; };
  }, [workspaceId, runId]);

  useEffect(() => {
    if (!workspacesLoaded) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const pages = await Promise.all(workspaces.map(async workspace => {
          const runs: Run[] = [];
          let nextOffset: number | null = 0;
          let total = 0;
          while (active && nextOffset !== null && runs.length < offset + RUN_PAGE_SIZE) {
            const result: { runs: Run[]; total: number; nextOffset: number | null } = await command('ui_runs', {
              workspaceId: workspace.id, offset: nextOffset, limit: Math.min(100, offset + RUN_PAGE_SIZE - runs.length)
            });
            runs.push(...result.runs);
            total = result.total;
            nextOffset = result.nextOffset;
          }
          return { runs, total };
        }));
        if (active) {
          const runs = pages.flatMap(result => result.runs).sort((first, second) =>
            Date.parse(second.startedAt ?? second.createdAt) - Date.parse(first.startedAt ?? first.createdAt));
          setPage({ runs: runs.slice(offset, offset + RUN_PAGE_SIZE), total: pages.reduce((sum, result) => sum + result.total, 0) });
          setError('');
        }
      } catch (failure) {
        if (active) setError(errorText(failure));
      } finally {
        if (active && workspaces.length) timer = setTimeout(load, 1500);
      }
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [workspaces, workspacesLoaded, offset]);

  const runs = page?.runs ?? [];
  const displayed = targeted?.id === runId && !runs.some(run => run.id === runId) ? [targeted, ...runs] : runs;
  const hasTarget = Boolean(runId && displayed.some(run => run.id === runId));
  useEffect(() => {
    if (hasTarget) targetRef.current?.scrollIntoView({ block: 'center' });
  }, [hasTarget, runId]);

  return <div className="scroll page5">
    <header className="heading5"><div><h1>{t('Runs')}</h1>
      <p>{t('Every development, test and question-answering run by an agent. Open a row to see its issue.')}</p></div></header>
    {error ? <p className="error" role="alert">{t(error)}</p> : null}
    {page || displayed.length ? <RunsTable runs={displayed} workspaces={workspaces} workspacesById={workspacesById}
      runId={runId} targetRef={targetRef} online={online} onSelectIssue={onSelectIssue} onStop={setStopping} onInspect={setInspecting} />
      : !error ? <p role="status">{t('Loading…')}</p> : null}
    {page && (offset > 0 || offset + RUN_PAGE_SIZE < page.total) ? <div className="srow"><div className="sl" />
      <div className="abar-row">
        <button type="button" className="btn sm" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - RUN_PAGE_SIZE))}>{t('Previous')}</button>
        <button type="button" className="btn sm" disabled={offset + RUN_PAGE_SIZE >= page.total} onClick={() => setOffset(offset + RUN_PAGE_SIZE)}>{t('Next')}</button>
      </div>
    </div> : null}
    {displayed.length ? <AuditDetails rows={displayed.flatMap((run): [string, string | number | undefined][] => [
      [`${runKindLabel(run.kind, t)} (${dateText(run.createdAt)})`, run.id],
      ...(run.pid ? [[t('Process ID'), run.pid] as [string, number]] : []),
      ...(run.errorCode ? [[t('Error'), run.errorCode] as [string, string]] : [])
    ])} /> : null}
      {inspecting ? (
        <RunTranscriptDrawer
          run={inspecting}
          issueLabel={workspacesById.get(inspecting.workspaceId)?.issues.find(item => item.id === inspecting.issueId)?.key}
          onClose={() => setInspecting(null)}
        />
      ) : null}
      {stopping ? (
        <Modal title={t('Stop run')} onClose={() => setStopping(null)}>
          <AsyncForm
            onDone={() => setStopping(null)}
            onSave={(form) =>
              mutation('run_interrupt', {
                workspaceId: stopping.workspaceId,
                runId: stopping.id,
                expectedVersion: stopping.version,
                ...formKey(form),
                reason: String(form.get('reason'))
              })
            }
          >
            <div className="form-body">
              <Field label={t('Reason')}>
                <textarea name="reason" required rows={3} autoFocus />
              </Field>
            </div>
            <footer className="form-footer">
              <button type="button" className="btn" onClick={() => setStopping(null)}>
                {t('Cancel')}
              </button>
              <button type="submit" className="btn primary">
                {t('Stop')}
              </button>
            </footer>
          </AsyncForm>
        </Modal>
      ) : null}
  </div>;
}

export function SettingsView({ section, workspaceId, workspaces, workspacesLoaded, workspacesById, gitBindings, online,
  attention, ownerClaimed, desktopSession, onSaved, onRegistered, onLogout, onNavigate }: {
  section: SettingsSection; workspaceId: string | null; workspaces: readonly Workspace[]; workspacesLoaded: boolean;
  workspacesById: ReadonlyMap<string, WorkData>; gitBindings: ReadonlyMap<string, GitBinding>;
  online: boolean; attention: ReturnType<typeof useDesktopAttention>; ownerClaimed: boolean; desktopSession: boolean;
  onSaved(): void; onRegistered(workspace: Workspace, binding?: GitBinding): void;
  onLogout(): void; onNavigate(route: AppRoute): void;
}) {
  const t = useText();
  const [showAdd, setShowAdd] = useState(false);
  const tabs = useRef(new Map<SettingsSection, HTMLButtonElement>());
  const select = (section: SettingsSection) => onNavigate({ dest: 'settings', workspaceId, section });
  const workspaceSection = ['workspace', 'checks', 'agents'].includes(section);
  const emptyWorkspaces = workspacesLoaded && workspaces.length === 0;
  return <>
    <header className="bar"><h1>{t('Settings')}</h1></header>
    <div className="scroll"><div className="set">
      <div className="tabs" role="tablist" aria-label={t('Settings')}>
        {SETTINGS_SECTIONS.map((item, index) => <button key={item} type="button" role="tab" id={`settings-tab-${item}`}
          ref={element => { if (element) tabs.current.set(item, element); else tabs.current.delete(item); }}
          tabIndex={section === item ? 0 : -1} aria-selected={section === item} aria-controls="settings-panel"
          onClick={() => select(item)} onKeyDown={event => {
            const size = SETTINGS_SECTIONS.length;
            const next = event.key === 'ArrowRight' ? (index + 1) % size : event.key === 'ArrowLeft' ? (index - 1 + size) % size
              : event.key === 'Home' ? 0 : event.key === 'End' ? size - 1 : -1;
            if (next < 0) return;
            event.preventDefault();
            const target = SETTINGS_SECTIONS[next]!;
            select(target);
            tabs.current.get(target)?.focus();
          }}>{t(SECTION_TITLE[item])}</button>)}
      </div>
      <div role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${section}`}>
        {section === 'general' ? <GeneralSettings onLogout={onLogout} ownerClaimed={ownerClaimed} desktopSession={desktopSession} online={online} /> : null}
        {section === 'automation' ? (
          !workspacesLoaded ? <p role="status">{t('Loading workspace')}</p>
            : emptyWorkspaces ? <p>{t('Create a workspace first.')}</p>
            : <>
              <Field label={t('Workspace')}>
                <select value={workspaceId ?? ''} onChange={event => onNavigate({ dest: 'settings', section, workspaceId: event.target.value })}>
                  {!workspaces.some(w => w.id === workspaceId) && <option value={workspaceId ?? ''} disabled>{t('Select a workspace')}</option>}
                  {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
              </Field>
              {workspaceId && workspacesById.has(workspaceId) ?
                <Suspense fallback={<p role="status">{t('Loading workspace')}</p>}>
                  <Automation key={workspaceId} data={workspacesById.get(workspaceId)!} online={online} onSaved={onSaved} />
                </Suspense> : null}
            </>
        ) : null}
        {section === 'notify' ? <DesktopAttentionSettings attention={attention} /> : null}
        {workspaceSection && !workspacesLoaded ? <p role="status">{t('Loading workspace')}</p> : null}
        {section === 'workspace' && emptyWorkspaces ? <WorkspaceRegistration onRegistered={onRegistered} /> : null}
        {section === 'checks' ? <p className="dim">{t("Agents propose check commands; you approve or reject them in Decisions. The built-in node {check} runs QA's check files.")}</p> : null}
        {workspaceSection && section !== 'workspace' && emptyWorkspaces ? <p className="muted">{t('Create a workspace first.')}</p> : null}
        {workspaceSection ? workspaces.map(workspace => {
          const data = workspacesById.get(workspace.id);
          if (!data) return <div className="ws-grp" key={workspace.id}><b>{workspace.name}</b> <span className="muted">{t('Loading workspace')}</span></div>;
          if (section === 'workspace') return <WorkspaceSection key={workspace.id} data={data} gitBindings={gitBindings} onSaved={onSaved} />;
          if (section === 'checks') return <ChecksSection key={workspace.id} data={data} gitBindings={gitBindings} />;
          const content = <AgentsSection data={data} online={online} onSaved={onSaved} />;
          return workspaces.length === 1 ? <div key={workspace.id}>{content}</div> : <div key={workspace.id} className="ws-grp">
            <div className="ws-grp-h"><WorkspaceBadge name={workspace.name} /><b>{workspace.name}</b></div>{content}
          </div>;
        }) : null}
        {section === 'workspace' && workspaces.length ? <>
          <div className="srow"><div className="sl"><b>{t('Other projects')}</b></div>
            <button type="button" className="btn" disabled={!online} aria-expanded={showAdd} onClick={() => setShowAdd(open => !open)}><UiIcon name="plus" size={14} />{t('Add a workspace')}</button></div>
          {showAdd ? <div className="sform-box"><WorkspaceRegistration onRegistered={(workspace, binding) => { setShowAdd(false); onRegistered(workspace, binding); }} /></div> : null}
        </> : null}
      </div>
    </div></div>
  </>;
}
