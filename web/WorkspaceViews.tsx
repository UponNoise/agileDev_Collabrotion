import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Actor, GitBinding, Run, Workspace } from '../src/contracts';
import { ApiError, command, errorText, formKey, harnessName, lines, mutation, request } from './api';
import type { DisplayIssue, InboxEntry, WakeSettingsData, WorkspaceData } from './api';
import { AuditDetails, useCodeText, useSentence } from './CardKit';
import { AsyncForm, Empty, Field, Modal } from './components';
import { kindIcon, openDecisionCard } from './Decisions';
import type { InboxData } from './Decisions';
import { formatAge, rowTitle } from './card-model';
import { DesktopAttentionSettings, useDesktopAttention } from './DesktopAttention';
import { Avatar, ProgressRing, StatusIcon, UiIcon, WorkspaceBadge } from './Icons';
import { useDateText, usePreferences, useRoleWords, useText } from './Preferences';
import type { Theme } from './Preferences';
import { routeUrl, SETTINGS_SECTIONS } from './routes';
import type { AppRoute, SettingsSection, WorkMode } from './routes';
import { kindSentence, runResultSentence } from './sentences';
import {
  activeRunForIssue,
  actorInitials,
  boardColumns,
  decisionActionVerb,
  formatElapsed,
  inferAgentHarness,
  isActiveAgent,
  isActionableEntry,
  isTerminal,
  ROLE_LABEL,
  isNeedsYou,
  issueIconKind,
  issueStatusForWorkspace,
  matchesFilter,
  orderedTasks,
  partitionDoneColumn,
  requirementProgress,
  whoActs,
  hasWorkspaceAttentionDot,
  workspaceAttentionCount,
  workspaceRepoLabel
} from './work-model';
import type { WorkData } from './work-model';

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

function RouteLink({ route, onNavigate, children, className }: {
  route: AppRoute; onNavigate(route: AppRoute): void; children: React.ReactNode; className?: string;
}) {
  return <a className={className} href={routeUrl(route)} onClick={event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(route);
  }}>{children}</a>;
}

export function AllWorkspacesView({ workspaces, workspacesLoaded, workspacesById, gitBindings, inbox, onNavigate, onRegistered }: {
  workspaces: readonly Workspace[]; workspacesLoaded: boolean; workspacesById: ReadonlyMap<string, WorkData>;
  gitBindings: ReadonlyMap<string, GitBinding>; inbox: InboxData | null;
  onNavigate(route: AppRoute): void; onRegistered(workspace: Workspace): void;
}) {
  const t = useText();
  const render = useSentence();
  const entries = inbox?.entries.filter(isActionableEntry) ?? [];
  return <>
    <header className="bar"><h1>{t('All workspaces')}</h1></header>
    <div className="scroll"><div className="all-wrap">
      {!workspacesLoaded ? <p role="status">{t('Loading workspace')}</p> : !workspaces.length ? <>
        <h2>{t('Create your first workspace')}</h2><p className="dim">{t('Register a project directory to start planning requirements.')}</p>
        <WorkspaceRegistration onRegistered={onRegistered} />
      </> : <>
        <section><h2>{t('Workspaces')}</h2>
          <table className="ws-tbl"><thead><tr><th>{t('Workspace')}</th><th>{t('Open requirements')}</th><th>{t('Decision inbox')}</th><th>{t('Running now')}</th></tr></thead>
            <tbody>{workspaces.map(workspace => {
              const data = workspacesById.get(workspace.id);
              const open = data?.issues.filter(issue => !issue.parentId && !isTerminal(issue)).length;
              const count = workspaceAttentionCount(workspace.id, inbox);
              const running = data?.activeRuns.filter(run => ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING'].includes(run.state)).length;
              const route: AppRoute = { dest: 'workspace', workspaceId: workspace.id, mode: 'list' };
              const repo = workspaceRepoLabel(data?.workspace ?? workspace, gitBindings, t);
              return <tr key={workspace.id}>
                <td><RouteLink route={route} onNavigate={onNavigate} className="ws-name"><WorkspaceBadge name={workspace.name} attention={hasWorkspaceAttentionDot(workspace.id, data, inbox)} />
                  <span><b>{workspace.name}</b><small className={repo.mono ? 'mono' : undefined}>{repo.text}</small></span></RouteLink></td>
                <td>{open === undefined ? '—' : t('{count} open').replace('{count}', String(open))}</td>
                <td>{count ? <span className="chip you">{t('{count} in Needs you').replace('{count}', String(count))}</span> : <span className="muted">{t('None')}</span>}</td>
                <td>{running ? <span className="chip"><span className="live" aria-hidden="true" />{t('{count} running').replace('{count}', String(running))}</span>
                  : <span className="muted">{running === undefined ? '—' : t('Idle')}</span>}</td>
              </tr>;
            })}</tbody>
          </table>
        </section>
        <section><h2>{t('Decision inbox')}</h2>
          {entries.length ? <table className="wait-tbl"><thead><tr><th>{t('Item')}</th><th>{t('Workspace')}</th><th>{t('Key')}</th><th>{t('Kind')}</th><th>{t('Waiting')}</th><th><span className="sr-only">{t('Issue actions')}</span></th></tr></thead>
            <tbody>{entries.map(entry => {
              const route: AppRoute = { dest: 'decisions', workspaceId: entry.workspaceId, entryId: entry.id, issueId: entry.issueId, kind: entry.kind };
              const age = formatAge(entry.ageMs);
              return <tr key={entry.id}>
                <td><RouteLink route={route} onNavigate={onNavigate}><UiIcon name={kindIcon[entry.kind]} size={15} />{rowTitle(entry)}</RouteLink></td>
                <td><span className="chip">{entry.workspaceName}</span></td><td className="mono muted">{entry.key || '—'}</td>
                <td>{render(kindSentence(entry.kind))}</td><td>{entry.status === 'READY_TO_COMPLETE' ? t('Ready') : age ? t(age.key).replace('{count}', String(age.count ?? '')) : '—'}</td>
                <td><RouteLink className="row-act" route={route} onNavigate={onNavigate}>{t(decisionActionVerb(entry.kind, entry.status))}<span aria-hidden="true"> →</span></RouteLink></td>
              </tr>;
            })}</tbody>
          </table> : <p className="muted">{t('Nothing is in Needs you.')}</p>}
        </section>
      </>}
    </div></div>
  </>;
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

export function TaskRow({
  issue,
  workspace,
  entries,
  now,
  onSelect
}: {
  issue: DisplayIssue;
  workspace: WorkData;
  entries: readonly InboxEntry[];
  now: number;
  onSelect(issueId: string): void;
}) {
  const t = useText();
  const render = useSentence();
  const roleWords = useRoleWords();
  const run = activeRunForIssue(workspace.activeRuns, issue.id);
  const needsYou = entries.some((entry) => entry.issueId === issue.id && isNeedsYou(entry));
  const icon = issueIconKind(issue, run);
  const statusText = withTriageCount(render(issueStatusForWorkspace(issue, workspace, entries, roleWords)), issue, entries, t);
  const actor = whoActs(issue, workspace.actors, t('You'), entries, t('PM'));
  const live = run && ['STARTING', 'RUNNING', 'STOPPING'].includes(run.state);
  return (
    <a
      className="row"
      href={`/w/${encodeURIComponent(issue.workspaceId)}/issues/${encodeURIComponent(issue.id)}`}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onSelect(issue.id);
      }}
    >
      <StatusIcon kind={icon.kind} progress={icon.progress} />
      <span className="key mono">{issue.key}</span>
      <span className="grow cut">{issue.titleSuffix}</span>
      {needsYou ? <span className="chip you">{t('Decision inbox')}</span> : null}
      {live ? <LiveChip startedAt={run.startedAt ?? run.createdAt} now={now} /> : null}
      <span className="st">{statusText}</span>
      <Avatar name={actor.name} initials={actor.isYou ? t('You').slice(0, 1) : actor.name ? actorInitials(actor.name) : undefined} isYou={actor.isYou} />
    </a>
  );
}

export function WorkView({
  data,
  gitBindings,
  entries,
  mode,
  filter,
  onFilter,
  onMode,
  onSelect,
  onNavigate
}: {
  data: WorkData;
  gitBindings: ReadonlyMap<string, GitBinding>;
  entries: readonly InboxEntry[];
  mode: WorkMode;
  filter: string;
  onFilter(value: string): void;
  onMode(mode: WorkMode): void;
  onSelect(issueId: string): void;
  onNavigate(route: AppRoute): void;
}) {
  const t = useText();
  const repo = workspaceRepoLabel(data.workspace, gitBindings, t);
  const render = useSentence();
  const roleWords = useRoleWords();
  const [toggled, setToggled] = useState<Set<string>>(() => new Set());
  const [showArchived, setShowArchived] = useState(false);
  const hasLiveRuns = data.activeRuns.some((run) => ['STARTING', 'RUNNING', 'STOPPING'].includes(run.state));
  const now = useTick(hasLiveRuns);
  const byId = useMemo(() => new Map(data.issues.map((issue) => [issue.id, issue])), [data.issues]);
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

  return (
    <>
      <header className="bar">
        <div className="crumb"><RouteLink route={{ dest: 'all' }} onNavigate={onNavigate}>{t('All workspaces')}</RouteLink>
          <UiIcon name="chev" size={12} /><b className="cut">{data.workspace.name}</b></div>
        <span className={`repo-pill${repo.mono ? ' mono' : ''}`}><UiIcon name={repo.isGit ? 'git' : 'folder'} size={12} /><span className="cut">{repo.text}</span></span>
        <span className="grow" />
        <label className="search">
          <UiIcon name="search" size={14} />
          <span className="sr-only">{t('Filter issues')}</span>
          <input
            value={filter}
            placeholder={t('Filter issues')}
            aria-label={t('Filter issues')}
            onChange={(event) => onFilter(event.target.value)}
          />
        </label>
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
      </header>
      <div className="scroll">
        {board && boardData ? (
          <div className="board-wrap">
            <div className="board">
              {boardData.columns.map((column) => {
                const { activeDone, archivedDone } = column.id === 'done' ? partitionDoneColumn(column.items, byId) : { activeDone: column.items, archivedDone: [] };
                const archiveOpen = showArchived || Boolean(filter.trim());
                const card = (issue: DisplayIssue) => {
                    const parent = issue.parentId ? byId.get(issue.parentId) : null;
                    const run = activeRunForIssue(data.activeRuns, issue.id);
                    const live = run && ['STARTING', 'RUNNING', 'STOPPING'].includes(run.state);
                    const needsYou = entries.some((entry) => entry.issueId === issue.id && isNeedsYou(entry));
                    const isRework = ['LEAD_REJECTED', 'QA_REJECTED', 'USER_REJECTED'].includes(issue.state);
                    const actor = whoActs(issue, data.actors, t('You'), entries, t('PM'));
                    return (
                      <a
                        key={issue.id}
                        className="bcard"
                        href={`/w/${encodeURIComponent(issue.workspaceId)}/issues/${encodeURIComponent(issue.id)}`}
                        onClick={(event) => {
                          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                          event.preventDefault();
                          onSelect(issue.id);
                        }}
                      >
                        <span className="ch"><span className="mono">{issue.key}</span><Avatar name={actor.name} isYou={actor.isYou} /></span>
                        <span className="ct" title={issue.titleSuffix}>{issue.titleSuffix}</span>
                        <span className="par cut">{parent?.titleSuffix ?? t('Requirement')}</span>
                        <span className="cf">
                          {issue.state === 'LEAD_REVIEW' ? (
                            <span className="chip">{issue.stage === 'FINAL' ? t('Final') : t('Initial')}</span>
                          ) : null}
                          {issue.state === 'USER_ACCEPTANCE' && issue.acceptedDigest ? (
                            <span className="chip ok">{render({ key: 'Accepted', values: {} })}</span>
                          ) : null}
                          {isRework ? <span className="chip rework">{t('Rework')}</span> : null}
                          {needsYou ? <span className="chip you">{t('Decision inbox')}</span> : null}
                          {live ? <LiveChip startedAt={run.startedAt ?? run.createdAt} now={now} /> : null}
                        </span>
                      </a>
                    );
                };
                return <section className="col" key={column.id}>
                  <h2 className="col-h"><StatusIcon kind={column.icon} progress={column.progress} />
                    <span>{column.id === 'done' ? render({ key: 'Done', values: {} }) : t(column.labelKey)}</span><span className="col-count">{activeDone.length}</span></h2>
                  {activeDone.map(card)}
                  {archivedDone.length ? <>
                    {!filter.trim() ? <button type="button" className="arch-toggle" aria-expanded={archiveOpen} onClick={() => setShowArchived(open => !open)}>
                      <UiIcon name="archive" size={14} />{(archiveOpen ? t('Hide archived ({count})') : t('Show archived done ({count})')).replace('{count}', String(archivedDone.length))}</button> : null}
                    {archiveOpen ? archivedDone.map(card) : null}
                  </> : null}
                </section>;
              })}
              {boardData.notOnBoard.length ? (
                <p className="muted board-rest">
                  {t('Not on the board')}:{' '}
                  {boardData.notOnBoard.map((issue, index) => (
                    <span key={issue.id}>
                      {index > 0 ? ', ' : ''}
                      <a
                        className="lnk"
                        href={`/w/${encodeURIComponent(issue.workspaceId)}/issues/${encodeURIComponent(issue.id)}`}
                        onClick={(event) => {
                          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                          event.preventDefault();
                          onSelect(issue.id);
                        }}
                      >
                        {issue.titleSuffix} ({render({ key: issue.state === 'ON_HOLD' ? 'On hold' : 'abandoned', values: {} })})
                      </a>
                    </span>
                  ))}
                </p>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="list">
            {(() => {
              const rendered = roots
                .map((req) => {
                  const children = orderedTasks(data.issues
                    .filter((child) => child.parentId === req.id)
                    .filter((child) => matchesFilter(child, filter, req.titleSuffix)));
                  const selfMatch = matchesFilter(req, filter);
                  if (filter.trim() && !selfMatch && !children.length) return null;
                  const defaultClosed = isTerminal(req);
                  const closed = !filter.trim() && (defaultClosed ? !toggled.has(req.id) : toggled.has(req.id));
                  const prog = requirementProgress(req.id, data.issues, entries);
                  const needsYou = entries.some(entry => (entry.issueId === req.id || (closed && byId.get(entry.issueId)?.parentId === req.id)) && isNeedsYou(entry));
                  const statusText = withTriageCount(render(issueStatusForWorkspace(req, data, entries, roleWords)), req, entries, t);
                  return (
                    <div key={req.id}>
                      <div className={`ghead ${closed ? 'closed' : ''}`}>
                        <button
                          type="button"
                          className="tg"
                          aria-expanded={!closed}
                          aria-label={`${closed ? t('Expand') : t('Collapse')} ${req.titleSuffix}`}
                          onClick={() => toggleGroup(req.id)}
                        >
                          <UiIcon name="chev" size={14} />
                        </button>
                        <a
                          href={`/w/${encodeURIComponent(req.workspaceId)}/issues/${encodeURIComponent(req.id)}`}
                          onClick={(event) => {
                            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                            event.preventDefault();
                            onSelect(req.id);
                          }}
                        >
                          {req.state === 'DONE' ? <StatusIcon kind="done" /> : <ProgressRing done={prog.done} total={prog.total} />}
                          <span className="key mono">{req.key}</span>
                          <span className="cut">{req.titleSuffix}</span>
                        </a>
                        {needsYou ? <span className="chip you">{t('Decision inbox')}</span> : null}
                        <span className="gm">{statusText}</span>
                      </div>
                      {!closed
                        ? children.map((child) => (
                            <TaskRow
                              key={child.id}
                              issue={child}
                              workspace={data}
                              entries={entries}
                              now={now}
                              onSelect={onSelect}
                            />
                          ))
                        : null}
                    </div>
                  );
                })
                .filter(Boolean);
              if (rendered.length) return rendered;
              return (
                <div className="center">
                  <Empty title={data.issues.length ? t('No matching issues') : t('No requirements yet')}>
                    <p>{data.issues.length ? t('Try another filter.') : t('Create a requirement to get started.')}</p>
                  </Empty>
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </>
  );
}

export function WorkspaceRegistration({ onRegistered }: { onRegistered(workspace: Workspace): void }) {
  const t = useText();
  return (
    <AsyncForm
      className="settings-form"
      onSave={async (data) => {
        const result = await mutation<{ workspace: Workspace }>('workspace_register', {
          ...formKey(data),
          root: String(data.get('root')),
          name: String(data.get('name')),
          prefix: String(data.get('prefix'))
        });
        onRegistered(result.workspace);
      }}
    >
      <Field label={t('Workspace name')}>
        <input name="name" required maxLength={120} />
      </Field>
      <Field
        label={t('Project directory')}
        hint={t('Use an existing absolute directory. Its contents stay local.')}
      >
        <input name="root" required placeholder="C:\Projects\my-project" />
      </Field>
      <Field label={t('Issue prefix')}>
        <input name="prefix" required pattern="[A-Z][A-Z0-9]{1,9}" maxLength={10} placeholder="APP" />
      </Field>
      <button className="btn primary" type="submit">
        {t('Register workspace')}
      </button>
    </AsyncForm>
  );
}

const SECTION_TITLE: Record<SettingsSection, string> = {
  general: 'General',
  notify: 'Notifications',
  workspace: 'Workspace',
  agents: 'Agents',
  checks: 'Test commands',
  runs: 'Runs'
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
            const via = t(actor.joinedVia === 'owner' ? 'Added by you' : actor.joinedVia === 'join_request' ? 'Joined by request' : 'Added before join requests');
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

function ChecksSection({ data, gitBindings, online, onSaved }: { data: WorkspaceData; gitBindings: ReadonlyMap<string, GitBinding>; online: boolean; onSaved(): void }) {
  const t = useText();
  const [showAdd, setShowAdd] = useState(false);
  const repo = workspaceRepoLabel(data.workspace, gitBindings, t);
  return (
    <div className="slist ws-grp">
      <div className="ws-grp-h"><WorkspaceBadge name={data.workspace.name} /><b>{data.workspace.name}</b>
        <span className={`muted cut${repo.mono ? ' mono' : ''}`}>{repo.text}</span><span className="grow" />
        <button type="button" className="btn" disabled={!online} aria-expanded={showAdd} onClick={() => setShowAdd(value => !value)}>
          <UiIcon name="plus" size={14} />{t('Add a command')}
        </button>
      </div>
      {data.profiles.map((profile) => (
        <div className="srow" key={profile.id}>
          <div className="sl">
            <b>{profile.name}</b>
            <small className="mono">{[profile.command, ...profile.args].join(' ')}</small>
            <small>
              {profile.criteria.join(', ')} · {Math.round(profile.timeoutMs / 1000)} {t('seconds')}
            </small>
          </div>
        </div>
      ))}
      {showAdd ? (
        <div className="sform-box">
          <AsyncForm
            className="settings-form"
            onDone={() => {
              setShowAdd(false);
              onSaved();
            }}
            onSave={(form) =>
              mutation('check_profile_create', {
                workspaceId: data.workspace.id,
                ...formKey(form),
                name: String(form.get('name')),
                command: String(form.get('command')),
                args: lines(form.get('args')),
                criteria: lines(form.get('criteria')),
                timeoutMs: Number(form.get('timeout'))
              })
            }
          >
            <Field label={t('Profile name')}>
              <input name="name" required />
            </Field>
            <Field
              label={t('Native executable')}
              hint={t('Absolute executable path; shell shims are not accepted.')}
            >
              <input name="command" required placeholder="C:\Program Files\nodejs\node.exe" />
            </Field>
            <Field label={t('Arguments')} hint={t('One argument per line, for example .qa/check.mjs.')}>
              <textarea name="args" rows={3} defaultValue=".qa/check.mjs" />
            </Field>
            <Field label={t('Covered criterion IDs')}>
              <textarea name="criteria" required rows={3} />
            </Field>
            <Field label={t('Timeout in milliseconds')}>
              <input name="timeout" type="number" min={100} max={300000} defaultValue={30000} required />
            </Field>
            <button type="submit" className="btn primary">
              {t('Approve profile')}
            </button>
          </AsyncForm>
        </div>
      ) : null}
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

function RunsSection({
  data,
  runId,
  online,
  onSelectIssue
}: {
  data: WorkspaceData;
  runId: string | null;
  online: boolean;
  onSelectIssue(issueId: string): void;
}) {
  const t = useText();
  const render = useSentence();
  const dateText = useDateText();
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<{ runs: Run[]; total: number; nextOffset: number | null } | null>(null);
  const [targeted, setTargeted] = useState<Run | null>(null);
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState<Run | null>(null);
  const targetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOffset(0);
  }, [data.workspace.id]);

  useEffect(() => {
    setTargeted(null);
    if (!runId) return;
    let active = true;
    command<{ run: Run }>('run_get', { workspaceId: data.workspace.id, runId })
      .then((result) => {
        if (active) setTargeted(result.run);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [data.workspace.id, runId]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const result = await command<{ runs: Run[]; total: number; nextOffset: number | null }>('ui_runs', {
          workspaceId: data.workspace.id,
          offset
        });
        if (active) {
          setPage(result);
          setError('');
        }
      } catch (failure) {
        if (active) setError(errorText(failure));
      } finally {
        if (active) timer = setTimeout(load, 1500);
      }
    };
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [data.workspace.id, offset]);

  useEffect(() => {
    if (runId && targetRef.current) {
      targetRef.current.scrollIntoView({ block: 'center' });
    }
  }, [runId, page, targeted]);

  const runs = useMemo(() => {
    const list = page?.runs ?? [];
    if (targeted && !list.some((item) => item.id === targeted.id)) return [targeted, ...list];
    return list;
  }, [page, targeted]);

  const issueById = useMemo(() => new Map(data.issues.map((issue) => [issue.id, issue])), [data.issues]);
  const actorById = useMemo(() => new Map(data.actors.map((actor) => [actor.id, actor.name])), [data.actors]);

  const kindLabel = (kind: Run['kind']) =>
    kind === 'consult' ? t('Answering') : kind === 'qa' ? t('Independent QA') : t('Development');

  return (
    <div className="slist">
      {error ? (
        <p className="error" role="alert">
          {t(error)}
        </p>
      ) : null}
      {runs.length ? (
        runs.map((run) => {
          const issue = issueById.get(run.issueId);
          const who = actorById.get(run.actorId) ?? t('Agent');
          const [stateLabel, tone] = RUN_STATE_LABEL[run.state];
          const live = ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING'].includes(run.state);
          const resultLine = run.errorCode
            ? render(runResultSentence(run.errorCode, { harness: harnessName(run.harness) }))
            : null;
          const highlighted = runId === run.id;
          return (
            <div
              key={run.id}
              ref={highlighted ? targetRef : undefined}
              className={`srow ${highlighted ? 'srow-hi' : ''}`}
            >
              <div className="sl">
                <b>
                  <a
                    className="lnk-plain"
                    href={`/w/${encodeURIComponent(data.workspace.id)}/issues/${encodeURIComponent(run.issueId)}`}
                    onClick={(event) => {
                      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      onSelectIssue(run.issueId);
                    }}
                  >
                    {issue ? issue.titleSuffix : t('Open issue')}
                  </a>
                </b>
                <small>
                  {who} · {harnessName(run.harness)} · {kindLabel(run.kind)} · {dateText(run.startedAt ?? run.createdAt)}
                </small>
                {resultLine ? <small>{resultLine}</small> : null}
              </div>
              <span className={`chip ${tone}`}>{t(stateLabel)}</span>
              {live ? (
                <button type="button" className="btn sm" disabled={!online} onClick={() => setStopping(run)}>
                  {t('Stop')}
                </button>
              ) : null}
              {run.state === 'UNCERTAIN' ? (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={!online}
                  onClick={() => openDecisionCard(data.workspace.id, run.issueId, 'RUN_RECONCILE')}
                >
                  {t('Check the run')}
                </button>
              ) : null}
            </div>
          );
        })
      ) : (
        <div className="srow">
          <div className="sl">
            <small>{t('No runs recorded yet.')}</small>
          </div>
        </div>
      )}
      {page && (offset > 0 || page.nextOffset !== null) ? (
        <div className="srow">
          <div className="sl" />
          <div className="abar-row">
            <button type="button" className="btn sm" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 20))}>
              {t('Previous')}
            </button>
            <button type="button" className="btn sm" disabled={page.nextOffset === null} onClick={() => setOffset(page.nextOffset!)}>
              {t('Next')}
            </button>
          </div>
        </div>
      ) : null}
      {runs.length ? (
        <AuditDetails
          rows={runs.flatMap((run): [string, string | number | undefined][] => [
            [`${kindLabel(run.kind)} (${dateText(run.createdAt)})`, run.id],
            ...(run.pid ? [[t('Process ID'), run.pid] as [string, number]] : []),
            ...(run.errorCode ? [[t('Error'), run.errorCode] as [string, string]] : [])
          ])}
        />
      ) : null}
      {stopping ? (
        <Modal title={t('Stop run')} onClose={() => setStopping(null)}>
          <AsyncForm
            onDone={() => setStopping(null)}
            onSave={(form) =>
              mutation('run_interrupt', {
                workspaceId: data.workspace.id,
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
    </div>
  );
}

export function SettingsView({ section, workspaceId, workspaces, workspacesLoaded, workspacesById, gitBindings, runId, online,
  attention, ownerClaimed, desktopSession, onSaved, onRegistered, onSelectIssue, onLogout, onNavigate }: {
  section: SettingsSection; workspaceId: string | null; workspaces: readonly Workspace[]; workspacesLoaded: boolean;
  workspacesById: ReadonlyMap<string, WorkData>; gitBindings: ReadonlyMap<string, GitBinding>; runId: string | null;
  online: boolean; attention: ReturnType<typeof useDesktopAttention>; ownerClaimed: boolean; desktopSession: boolean;
  onSaved(): void; onRegistered(workspace: Workspace): void; onSelectIssue(workspaceId: string, issueId: string): void;
  onLogout(): void; onNavigate(route: AppRoute): void;
}) {
  const t = useText();
  const [showAdd, setShowAdd] = useState(false);
  const tabs = useRef(new Map<SettingsSection, HTMLButtonElement>());
  const select = (section: SettingsSection) => onNavigate({ dest: 'settings', workspaceId, section, runId: null });
  const workspaceSection = ['workspace', 'checks', 'agents', 'runs'].includes(section);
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
        {section === 'notify' ? <DesktopAttentionSettings attention={attention} /> : null}
        {workspaceSection && !workspacesLoaded ? <p role="status">{t('Loading workspace')}</p> : null}
        {section === 'workspace' && emptyWorkspaces ? <WorkspaceRegistration onRegistered={onRegistered} /> : null}
        {section === 'checks' ? <p className="dim">{t('Only commands registered per workspace below count as independent QA evidence.')}</p> : null}
        {workspaceSection && section !== 'workspace' && emptyWorkspaces ? <p className="muted">{t('Create a workspace first.')}</p> : null}
        {workspaceSection ? workspaces.map(workspace => {
          const data = workspacesById.get(workspace.id);
          if (!data) return <div className="ws-grp" key={workspace.id}><b>{workspace.name}</b> <span className="muted">{t('Loading workspace')}</span></div>;
          if (section === 'workspace') return <WorkspaceSection key={workspace.id} data={data} gitBindings={gitBindings} onSaved={onSaved} />;
          if (section === 'checks') return <ChecksSection key={workspace.id} data={data} gitBindings={gitBindings} online={online} onSaved={onSaved} />;
          const content = section === 'agents' ? <AgentsSection data={data} online={online} onSaved={onSaved} />
            : <RunsSection data={data} runId={workspaceId === workspace.id ? runId : null} online={online} onSelectIssue={issueId => onSelectIssue(workspace.id, issueId)} />;
          return workspaces.length === 1 ? <div key={workspace.id}>{content}</div> : <div key={workspace.id} className="ws-grp">
            <div className="ws-grp-h"><WorkspaceBadge name={workspace.name} /><b>{workspace.name}</b></div>{content}
          </div>;
        }) : null}
        {section === 'workspace' && workspaces.length ? <>
          <div className="srow"><div className="sl"><b>{t('Other projects')}</b></div>
            <button type="button" className="btn" disabled={!online} aria-expanded={showAdd} onClick={() => setShowAdd(open => !open)}><UiIcon name="plus" size={14} />{t('Add a workspace')}</button></div>
          {showAdd ? <div className="sform-box"><WorkspaceRegistration onRegistered={workspace => { setShowAdd(false); onRegistered(workspace); }} /></div> : null}
        </> : null}
      </div>
    </div></div>
  </>;
}
