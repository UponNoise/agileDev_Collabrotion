import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { QaReport, Run } from '../src/contracts';
import { ApiError, command, errorText, harnessName, mutation } from './api';
import type { DefectRecord, InboxEntry, IssueData, IssueMessageView, WorkspaceData } from './api';
import { RunTranscriptDrawer } from './RunTranscriptDrawer';
import { PREVIEW_FIRST_BYTES, PREVIEW_MAX_BYTES, base64Bytes, decodeWindow, previewWindow } from './card-model';
import type { Preview } from './card-model';
import { AuditDetails, Markdown, useCodeText, useSentence, useSeverityText } from './CardKit';
import { Avatar, ProgressRing, StatusIcon, UiIcon } from './Icons';
import type { IssueDialog } from './IssueForms';
import { useDateText, useRoleWords, useText } from './Preferences';
import { RequirementContent, RequirementEditButton } from './RequirementContent';
import { poolRoute, routeUrl } from './routes';
import type { AppRoute, WorkMode } from './routes';
import { wakeReasonSentence } from './sentences';
import {
  activeRunForIssue,
  ownsIssueRun,
  actorInitials,
  enrichHistoryEvents,
  historyAuditRow,
  isActiveAgent,
  issueDepthInList,
  issueIconKind,
  issueStatusForPacket,
  issueSteps,
  issueActionsForPacket,
  issueStatusForWorkspace,
  orderedTasks,
  requirementProgress
} from './work-model';
import type { BoardColumnId, LifecycleActionId, RareActionId, ToolbarActionId } from './work-model';
import { LiveChip, whoActs, withTriageCount } from './WorkspaceViews';

type IssueTab = 'overview' | 'history' | 'discussion';
export type OverviewSectionId = 'req' | 'des' | 'tasks' | 'crit' | 'prob' | 'deliv' | 'sessions';

export function defaultSectionOpen(section: OverviewSectionId, problemCount = 0): boolean {
  if (section === 'req') return true;
  if (section === 'prob') return problemCount > 0;
  return false;
}

export function previewSnippet(text: string): string {
  const normalized = text
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '';
  return normalized.length > 48 ? `${normalized.slice(0, 48)}…` : normalized;
}

function CollapsibleSection({
  title,
  preview,
  extra,
  action,
  open,
  onToggle,
  children
}: {
  title: string;
  preview: string;
  extra?: ReactNode;
  action?: ReactNode;
  open: boolean;
  onToggle(open: boolean): void;
  children: ReactNode;
}) {
  return (
    <details
      className="csec"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next !== open) onToggle(next);
      }}
    >
      <summary>
        <UiIcon name="chev" size={13} />
        <span className="csec-h">{title}</span>
        {extra}
        {preview ? <span className="csec-pv">{preview}</span> : null}
        {action ? <span className="csec-act">{action}</span> : null}
      </summary>
      <div className="csec-b">{children}</div>
    </details>
  );
}

function FilePreviewRow({
  workspaceId,
  issueId,
  snapshotId,
  path,
  size
}: {
  workspaceId: string;
  issueId: string;
  snapshotId: string;
  path: string;
  size: number | null;
}) {
  const t = useText();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ bytes: Uint8Array; total: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const next = previewWindow(state?.bytes.length ?? 0, state?.total ?? size ?? PREVIEW_MAX_BYTES);
    if (!next && state) return;
    setBusy(true);
    setFailed(false);
    try {
      const read = await command<{ content: string; totalBytes: number }>('artifact_read', {
        workspaceId,
        issueId,
        snapshotId,
        path,
        encoding: 'base64',
        offset: next?.offset ?? 0,
        limit: next?.limit ?? PREVIEW_FIRST_BYTES
      });
      const chunk = base64Bytes(read.content);
      const joined = new Uint8Array((state?.bytes.length ?? 0) + chunk.length);
      if (state) joined.set(state.bytes);
      joined.set(chunk, state?.bytes.length ?? 0);
      setState({ bytes: joined, total: read.totalBytes });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const preview: Preview | null = state
    ? decodeWindow(state.bytes, state.bytes.length >= Math.min(state.total, PREVIEW_MAX_BYTES))
    : null;
  const more = state ? previewWindow(state.bytes.length, state.total) : null;
  const sizeLabel =
    size === null ? '' : size > 9999 ? `${Math.round(size / 1024)} KB` : `${size} B`;

  return (
    <div className="file-item">
      <button
        type="button"
        className="frow"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open && !state) void load();
        }}
      >
        <UiIcon name="chev" size={13} />
        <span className="grow">{path}</span>
        {sizeLabel ? <small>{sizeLabel}</small> : null}
      </button>
      {open ? (
        <div className="file-preview-box">
          {failed ? <p className="prev-n">{t('This file could not be read.')}</p> : null}
          {preview?.kind === 'binary' ? <p className="prev-n">{t('This file cannot be previewed as text.')}</p> : null}
          {preview?.kind === 'text' ? <pre className="prev" tabIndex={0}>{preview.text}</pre> : null}
          {state && more ? (
            <button type="button" className="btn sm" disabled={busy} onClick={() => void load()}>
              {t('Show more')}
            </button>
          ) : null}
          {state && !more && state.total > PREVIEW_MAX_BYTES ? (
            <p className="prev-n">{t('Only the first 64 KiB are shown.')}</p>
          ) : null}
          {!state && busy ? <p className="prev-n">{t('Loading…')}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

const REJECTION_STAGE_LABEL: Record<string, string> = {
  PRE_QA: 'Initial review',
  QA: 'Independent QA',
  FINAL: 'Final review',
  USER: 'Your acceptance'
};

export function IssuePanel({
  packet,
  workspace,
  entries,
  online,
  mode,
  column,
  sectionOpen,
  onToggleSection,
  onClose,
  onDialog,
  onRefresh,
  onNavigate
}: {
  packet: IssueData;
  workspace: WorkspaceData;
  entries: readonly InboxEntry[];
  online: boolean;
  mode: WorkMode;
  column?: BoardColumnId;
  sectionOpen?: Readonly<Record<string, boolean>>;
  onToggleSection?(key: string, open: boolean): void;
  onClose(): void;
  onDialog(dialog: Omit<IssueDialog, 'id'>): void;
  onRefresh(): void;
  onNavigate(route: AppRoute): void;
}) {
  const t = useText();
  const render = useSentence();
  const codeText = useCodeText();
  const severityText = useSeverityText();
  const dateText = useDateText();
  const roleWords = useRoleWords();
  const issue = packet.issue;
  const [localSectionOpen, setLocalSectionOpen] = useState<Record<string, boolean>>({});
  const sectionState = sectionOpen ?? localSectionOpen;

  const [tab, setTab] = useState<IssueTab>('overview');
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePos, setMorePos] = useState<{ x: number; y: number } | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const [history, setHistory] = useState(packet.history);
  const [nextAfter, setNextAfter] = useState(packet.nextAfter);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const [defects, setDefects] = useState<DefectRecord[]>([]);
  const [qaReport, setQaReport] = useState<QaReport | null>(null);
  const [messages, setMessages] = useState<IssueMessageView[]>([]);
  const [noteText, setNoteText] = useState('');
  const [noteRecipient, setNoteRecipient] = useState('');
  const [noteSending, setNoteSending] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [inspectRun, setInspectRun] = useState<Run | null>(null);
  const [priorityBusy, setPriorityBusy] = useState(false);
  const depth = useMemo(() => issueDepthInList(issue, workspace.issues), [issue, workspace.issues]);

  async function updatePriority(next: number) {
    if (priorityBusy || !online || next === issue.priority) return;
    setPriorityBusy(true);
    setActionError(null);
    try {
      await mutation('issue_update', {
        workspaceId: issue.workspaceId,
        issueId: issue.id,
        expectedVersion: issue.version,
        priority: next,
      });
      onRefresh();
    } catch (failure) {
      setActionError(errorText(failure));
    } finally {
      setPriorityBusy(false);
    }
  }

  useEffect(() => {
    setTab('overview');
    setMoreOpen(false);
    setNoteText('');
    setNoteError(null);
    setActionError(null);
    setEditing(false);
    setInspectRun(null);
  }, [issue.id]);

  // Keep full history merged so newest-first order is accurate
  useEffect(() => {
    setHistory(packet.history);
    setNextAfter(packet.nextAfter);
  }, [issue.id]);

  useEffect(() => {
    setHistory((previous) => {
      const merged = [...new Map([...previous, ...packet.history].map((item) => [item.sequence, item])).values()].sort(
        (a, b) => a.sequence - b.sequence
      );
      return merged;
    });
    setNextAfter((previous) => {
      if (packet.nextAfter === null && previous === null) return null;
      if (packet.nextAfter === null) return previous;
      return Math.max(previous ?? 0, packet.nextAfter);
    });
  }, [packet.history, packet.nextAfter]);

  // Automatically fetch remaining history pages when History tab is opened so newest events appear first
  const loadRemainingHistory = useCallback(async () => {
    if (nextAfter === null || loadingHistory) return;
    setLoadingHistory(true);
    try {
      let cursor: number | null = nextAfter;
      let pages = 0;
      const collected: IssueData['history'] = [];
      while (cursor !== null && pages < 5) {
        const next: IssueData = await command<IssueData>('ui_issue', {
          workspaceId: issue.workspaceId,
          issueId: issue.id,
          after: cursor,
          limit: 100
        });
        collected.push(...next.history);
        cursor = next.nextAfter;
        pages += 1;
      }
      if (collected.length) {
        setHistory((previous) =>
          [...new Map([...previous, ...collected].map((item) => [item.sequence, item])).values()].sort(
            (a, b) => a.sequence - b.sequence
          )
        );
      }
      setNextAfter(cursor);
    } catch (failure) {
      setActionError(failure instanceof ApiError ? codeText(failure.code) : errorText(failure));
    } finally {
      setLoadingHistory(false);
    }
  }, [nextAfter, loadingHistory, issue.workspaceId, issue.id, codeText]);

  useEffect(() => {
    if (tab === 'history' && nextAfter !== null) {
      void loadRemainingHistory();
    }
  }, [tab, nextAfter, loadRemainingHistory]);

  // Fetch defects for this issue
  useEffect(() => {
    let active = true;
    command<{ defects: DefectRecord[] }>('defect_list', {
      workspaceId: issue.workspaceId,
      issueId: issue.id,
      limit: 50
    })
      .then((result) => {
        if (active) setDefects(result.defects.filter((item) => item.state === 'OPEN' || item.state === 'PROPOSED'));
      })
      .catch(() => {
        if (active) setDefects([]);
      });
    return () => {
      active = false;
    };
  }, [issue.workspaceId, issue.id, workspace.cursor]);

  // Fetch latest QA report for criteria results if available
  const qaReportId = useMemo(() => {
    if (packet.decisionRisks?.qaReport?.id) return packet.decisionRisks.qaReport.id;
    const found = packet.evidence.find((item) => item.kind === 'qa_report');
    return found?.id ?? null;
  }, [packet.decisionRisks?.qaReport?.id, packet.evidence]);

  useEffect(() => {
    setQaReport(null);
    if (!qaReportId) return;
    let active = true;
    command<{ evidence: QaReport }>('evidence_get', {
      workspaceId: issue.workspaceId,
      issueId: issue.id,
      kind: 'qa_report',
      evidenceId: qaReportId
    })
      .then((result) => {
        if (active) setQaReport(result.evidence);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [issue.workspaceId, issue.id, qaReportId]);

  // Fetch messages for Discussion tab (and count)
  const loadMessages = useCallback(async () => {
    try {
      const collected: IssueMessageView[] = [];
      let cursor: string | null = null;
      let pages = 0;
      while (pages < 10) {
        const result: { messages: IssueMessageView[]; nextCursor: string | null } = await command('message_list', {
          workspaceId: issue.workspaceId,
          issueId: issue.id,
          ...(cursor ? { cursor } : {}),
          limit: 20
        });
        collected.push(...result.messages);
        cursor = result.nextCursor;
        pages += 1;
        if (!cursor) break;
      }
      setMessages(collected);
    } catch {
      setMessages([]);
    }
  }, [issue.workspaceId, issue.id]);

  useEffect(() => {
    void loadMessages();
  }, [loadMessages, workspace.cursor]);

  // Close More popover on outside click or Escape
  useEffect(() => {
    if (!moreOpen) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (moreMenuRef.current?.contains(target) || moreBtnRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMoreOpen(false);
        moreBtnRef.current?.focus();
      }
    };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  // Eligible agents for NOTE composer (lead, pm, assigned developer, assigned QA)
  const eligibleRecipients = useMemo(() => {
    const allowed = workspace.actors.filter((actor) => {
      if (!isActiveAgent(actor)) return false;
      if (actor.role === 'lead' || actor.role === 'pm') return true;
      if (actor.role === 'worker' && issue.assignee === actor.id) return true;
      if (actor.role === 'qa' && issue.qaAssignee === actor.id) return true;
      return false;
    });
    return allowed;
  }, [workspace.actors, issue.assignee, issue.qaAssignee]);

  useEffect(() => {
    if (!eligibleRecipients.some((actor) => actor.id === noteRecipient)) {
      setNoteRecipient(eligibleRecipients[0]?.id ?? '');
    }
  }, [eligibleRecipients, noteRecipient]);

  async function sendNote() {
    const body = noteText.trim();
    if (!body || !noteRecipient || noteSending || !online) return;
    setNoteSending(true);
    setNoteError(null);
    try {
      await mutation('message_send', {
        workspaceId: issue.workspaceId,
        issueId: issue.id,
        recipient: { kind: 'actor', actorId: noteRecipient },
        kind: 'NOTE',
        body
      });
      setNoteText('');
      await loadMessages();
      onRefresh();
    } catch (failure) {
      setNoteError(failure instanceof ApiError ? codeText(failure.code) : errorText(failure));
    } finally {
      setNoteSending(false);
    }
  }


  const liveRun = useMemo(
    () =>
      packet.runs.find(
        (run) =>
          ownsIssueRun(run) &&
          ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'UNCERTAIN'].includes(run.state)
      ) ?? activeRunForIssue(workspace.activeRuns, issue.id),
    [packet.runs, workspace.activeRuns, issue.id]
  );

  const statusText = withTriageCount(render(issueStatusForPacket(packet, workspace, entries, roleWords)), issue, entries, t);
  const icon = issueIconKind(issue, liveRun);
  const childTasks = useMemo(
    () => orderedTasks(workspace.issues.filter((item) => item.parentId === issue.id)),
    [workspace.issues, issue.id]
  );
  const progress = useMemo(
    () => (!issue.parentId ? requirementProgress(issue.id, workspace.issues, entries) : null),
    [issue.parentId, issue.id, workspace.issues, entries]
  );
  const steps = useMemo(
    () => issueSteps(issue, packet.design?.status ?? null, childTasks.length > 0),
    [issue, packet.design?.status, childTasks.length]
  );

  const actions = issueActionsForPacket(packet, workspace, entries);
  const primaryRoute: AppRoute | null = actions.primary ? { dest: 'decisions', ...actions.primary } : null;
  const workspaceRoute = poolRoute(issue.workspaceId, mode, undefined, column);
  const issueRoute = (issueId: string) => poolRoute(issue.workspaceId, mode, issueId, column);
  const follow = (event: React.MouseEvent, route: AppRoute) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(route);
  };

  async function runIssueAction(id: ToolbarActionId | LifecycleActionId | RareActionId) {
    if (!online) return;
    setMoreOpen(false);
    setActionError(null);
    if (id === 'design_submit') {
      try {
        await mutation('design_submit', {
          workspaceId: issue.workspaceId,
          issueId: issue.id,
          expectedVersion: issue.version
        });
        onRefresh();
      } catch (failure) {
        setActionError(failure instanceof ApiError ? codeText(failure.code) : errorText(failure));
      }
      return;
    }
    if (id === 'create_task') {
      onDialog({ kind: 'create', parent: issue });
      return;
    }
    if (id === 'hold' || id === 'resume' || id === 'abandon' || id === 'reopen') {
      onDialog({ kind: 'transition', packet, action: id });
      return;
    }
    onDialog({ kind: id, packet });
  }

  const timeline = useMemo(
    () => enrichHistoryEvents(history, workspace.actors, packet.runs, issue, harnessName),
    [history, workspace.actors, packet.runs, issue]
  );

  const declinedByMessage = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of history) {
      if (item.operation === 'consult_declined' && item.data && typeof item.data === 'object') {
        const reason = (item.data as Record<string, unknown>).reason;
        if (typeof reason === 'string') map.set(item.targetId, reason);
      }
    }
    return map;
  }, [history]);

  const answeredQuestionIds = useMemo(() => {
    const answered = new Set<string>();
    for (const msg of messages) {
      if (msg.kind === 'REPLY' && msg.replyTo) answered.add(msg.replyTo);
    }
    return answered;
  }, [messages]);

  const actorNameById = (id?: string | null) => {
    if (!id) return null;
    return workspace.actors.find((actor) => actor.id === id)?.name ?? null;
  };

  const singleLead = useMemo(() => {
    const leads = workspace.actors.filter((actor) => isActiveAgent(actor) && actor.role === 'lead');
    return leads.length === 1 ? leads[0]!.name : null;
  }, [workspace.actors]);

  const criteria = issue.criteria.length ? issue.criteria : packet.design?.criteria ?? [];
  const lastUpdated = history.at(-1)?.at ?? null;
  const resultText: Record<string, string> = { PASS: 'Passed', FAIL: 'Failed', BLOCKED: 'Blocked', NOT_RUN: 'Not run' };
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const hasLive = liveRun || workspace.activeRuns.some(
      (run) => ['STARTING', 'RUNNING', 'STOPPING'].includes(run.state) && childTasks.some((child) => child.id === run.issueId)
    );
    if (!hasLive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [childTasks, workspace.activeRuns, liveRun]);

  const openMoreMenu = () => {
    if (moreOpen) {
      setMoreOpen(false);
      return;
    }
    const rect = moreBtnRef.current?.getBoundingClientRect();
    if (rect) {
      const appWidth = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--app-width')) || window.innerWidth;
      setMorePos({ x: Math.max(8, Math.min(rect.right - 220, appWidth - 236)), y: rect.bottom + 6 });
    }
    setMoreOpen(true);
  };

  const isSectionOpen = (section: OverviewSectionId) =>
    sectionState[`${issue.id}:${section}`] ?? defaultSectionOpen(section, defects.length);
  const toggleSection = (section: OverviewSectionId, next: boolean) => {
    const key = `${issue.id}:${section}`;
    if (onToggleSection) onToggleSection(key, next);
    else setLocalSectionOpen((previous) => ({ ...previous, [key]: next }));
  };

  return (
    <>
      <header className="bar">
        <div className="crumb">
          <a href="/" onClick={event => follow(event, poolRoute())}>{t('Requirements')}</a>
          <UiIcon name="chev" size={12} />
          <a href={routeUrl(workspaceRoute)} onClick={event => follow(event, workspaceRoute)}>{workspace.workspace.name}</a>
          <UiIcon name="chev" size={12} />
          {packet.parent ? <><a href={routeUrl(issueRoute(packet.parent.id))} onClick={event => follow(event, issueRoute(packet.parent!.id))}>{packet.parent.title}</a><UiIcon name="chev" size={12} /></> : null}
          <b>{issue.key}</b>
        </div>
        <button type="button" className="icon-btn" aria-label={t('Close details')} onClick={onClose}><UiIcon name="x" size={16} /></button>
      </header>
      <div className="scroll">
        <div className="issue">
          <div className="i-main">
            <div className="ihead6">
              <div className="ihead-row">
                <h1>{issue.titleSuffix}</h1>
                {!['DONE', 'ABANDONED'].includes(issue.state) ? (
                  <select
                    className="prio-inline"
                    aria-label={t('Priority')}
                    value={issue.priority}
                    disabled={!online || priorityBusy}
                    onChange={event => void updatePriority(Number(event.target.value))}
                  >
                    <option value={0}>{t('P0 · Critical')}</option>
                    <option value={1}>{t('P1 · High')}</option>
                    <option value={2}>{t('P2 · Normal')}</option>
                    <option value={3}>{t('P3 · Low')}</option>
                    <option value={4}>{t('P4 · Lowest')}</option>
                  </select>
                ) : null}
              </div>
              {primaryRoute || actions.work.length || actions.lifecycle.length || actions.more.length ? <div className="act-bar" role="group" aria-label={t('Issue actions')}>
                {primaryRoute && actions.primary ? <a className="btn primary sm" href={routeUrl(primaryRoute)} onClick={event => follow(event, primaryRoute)}>{t(actions.primary.labelKey)}</a> : null}
                {actions.work.map(action => <button key={action.id} type="button" className={`btn sm ${action.tier}`} disabled={!online} onClick={() => void runIssueAction(action.id)}>{t(action.labelKey)}</button>)}
                {actions.lifecycle.length && (primaryRoute || actions.work.length) ? <span className="act-sep" /> : null}
                {actions.lifecycle.map(action => <button key={action.id} type="button" className={`btn sm ${action.tier}`} disabled={!online} onClick={() => void runIssueAction(action.id)}>{t(action.labelKey)}</button>)}
                {actions.more.length ? <button ref={moreBtnRef} type="button" className="btn ghost sm more-btn" aria-haspopup="menu" aria-expanded={moreOpen} disabled={!online} onClick={openMoreMenu}>
                  <UiIcon name="more" />{t('More')}
                </button> : null}
              </div> : null}
              <div className={`status ${actions.primary ? 'you' : ''}`}>
                {progress?.total && issue.state !== 'DONE' ? <ProgressRing {...progress} /> : <StatusIcon kind={icon.kind} progress={icon.progress} />}
                <p>{statusText}</p>
                {liveRun && ['STARTING', 'RUNNING', 'STOPPING'].includes(liveRun.state) ? <LiveChip startedAt={liveRun.startedAt ?? liveRun.createdAt} now={now} /> : null}
              </div>
              {actionError ? (
                <p className="error" role="alert">
                  {actionError}
                </p>
              ) : null}
            </div>
            {steps.length ? (
              <ol className="steps" aria-label={t('Progress')}>
                {steps.map((step) => (
                  <li key={step.id} className={step.status} aria-current={step.status === 'cur' ? 'step' : undefined}>
                    {step.status === 'done' ? (
                      <StatusIcon kind="done" />
                    ) : step.status === 'cur' ? (
                      <StatusIcon
                        kind={
                          ['LEAD_REJECTED', 'QA_REJECTED', 'USER_REJECTED'].includes(issue.state)
                            ? 'rework'
                            : issue.state === 'USER_ACCEPTANCE'
                              ? 'you'
                              : 'dev'
                        }
                        progress={0.5}
                      />
                    ) : (
                      <StatusIcon kind="todo" />
                    )}
                    {t(step.labelKey)}
                  </li>
                ))}
              </ol>
            ) : null}
            <div
              className="tabs"
              role="tablist"
              aria-label={t('Issue sections')}
              onKeyDown={(event) => {
                const tabs: IssueTab[] = ['overview', 'history', 'discussion'];
                const index = tabs.indexOf(tab);
                const next = {
                  ArrowLeft: tabs[(index + tabs.length - 1) % tabs.length],
                  ArrowRight: tabs[(index + 1) % tabs.length],
                  Home: tabs[0],
                  End: tabs.at(-1)
                }[event.key];
                if (!next) return;
                event.preventDefault();
                setTab(next);
                event.currentTarget.querySelector<HTMLButtonElement>(`#tab-${next}`)?.focus();
              }}
            >
              <button
                type="button"
                role="tab"
                id="tab-overview"
                aria-selected={tab === 'overview'}
                tabIndex={tab === 'overview' ? 0 : -1}
                aria-controls="panel-overview"
                onClick={() => setTab('overview')}
              >
                {t('Overview')}
              </button>
              <button
                type="button"
                role="tab"
                id="tab-history"
                aria-selected={tab === 'history'}
                tabIndex={tab === 'history' ? 0 : -1}
                aria-controls="panel-history"
                onClick={() => setTab('history')}
              >
                {t('History')}
              </button>
              <button
                type="button"
                role="tab"
                id="tab-discussion"
                aria-selected={tab === 'discussion'}
                tabIndex={tab === 'discussion' ? 0 : -1}
                aria-controls="panel-discussion"
                onClick={() => setTab('discussion')}
              >
                {t('Discussion')}
                {(messages.length + (packet.handoffs?.length ?? 0)) > 0 ? <span className="c">{messages.length + (packet.handoffs?.length ?? 0)}</span> : null}
              </button>
            </div>

            {tab === 'overview' ? (
              <div className="ov" role="tabpanel" id="panel-overview" aria-labelledby="tab-overview">
                <CollapsibleSection
                  title={t('Requirement content')}
                  preview={previewSnippet(issue.description)}
                  action={
                    !editing && actions.work.some((action) => action.id === 'scope') ? (
                      <RequirementEditButton
                        online={online}
                        onEdit={() => {
                          setEditing(true);
                          toggleSection('req', true);
                        }}
                      />
                    ) : undefined
                  }
                  open={isSectionOpen('req')}
                  onToggle={(next) => toggleSection('req', next)}
                >
                  <RequirementContent
                    issue={issue}
                    editing={editing}
                    online={online}
                    onEditingChange={setEditing}
                    onSaved={onRefresh}
                  />
                  {issue.agentSpec ? (
                    <details className="audit agent-spec-fold">
                      <summary>{t('Agent specification (technical)')}</summary>
                      <div className="agent-spec-body">
                        <Markdown source={issue.agentSpec} />
                      </div>
                    </details>
                  ) : null}
                </CollapsibleSection>

                {packet.lastRejection ? (
                  <div className="quote">
                    <small>
                      {t(REJECTION_STAGE_LABEL[packet.lastRejection.stage] ?? 'Rejection')} · {dateText(packet.lastRejection.at)}
                    </small>
                    <p>{packet.lastRejection.reason || t('Returned for rework.')}</p>
                  </div>
                ) : null}

                {!issue.parentId && packet.design ? (
                  <CollapsibleSection
                    title={t('Design')}
                    preview={previewSnippet(packet.design.humanSummary ?? packet.design.content)}
                    extra={
                      <>
                        {packet.design.status === 'DRAFT' ? <span className="chip">{t('Draft')}</span> : null}
                        {packet.design.status === 'IN_REVIEW' ? <span className="chip you">{t('Awaits you')}</span> : null}
                        {packet.design.status === 'CHANGES_REQUESTED' ? <span className="chip rework">{t('Changes requested')}</span> : null}
                      </>
                    }
                    open={isSectionOpen('des')}
                    onToggle={(next) => toggleSection('des', next)}
                  >
                    {packet.design.status === 'APPROVED' ? (
                      <details className="audit">
                        <summary>{t('Approved design')}</summary>
                        <div className="design-expanded">
                          <Markdown source={packet.design.humanSummary ?? packet.design.content} />
                          {packet.design.testPlan ? (
                            <details className="audit agent-spec-fold">
                              <summary>{t('Test plan')}</summary>
                              <div className="agent-spec-body">
                                <Markdown source={packet.design.testPlan} />
                              </div>
                            </details>
                          ) : null}
                          {packet.design.agentSpec ? (
                            <details className="audit agent-spec-fold">
                              <summary>{t('Agent specification (technical)')}</summary>
                              <div className="agent-spec-body">
                                <Markdown source={packet.design.agentSpec} />
                              </div>
                            </details>
                          ) : null}
                        </div>
                      </details>
                    ) : (
                      <>
                        <Markdown source={packet.design.humanSummary ?? packet.design.content} />
                        {packet.design.testPlan ? (
                          <details className="audit agent-spec-fold">
                            <summary>{t('Test plan')}</summary>
                            <div className="agent-spec-body">
                              <Markdown source={packet.design.testPlan} />
                            </div>
                          </details>
                        ) : null}
                        {packet.design.agentSpec ? (
                          <details className="audit agent-spec-fold">
                            <summary>{t('Agent specification (technical)')}</summary>
                            <div className="agent-spec-body">
                              <Markdown source={packet.design.agentSpec} />
                            </div>
                          </details>
                        ) : null}
                      </>
                    )}
                  </CollapsibleSection>
                ) : null}

                {depth < 3 ? (
                  <CollapsibleSection
                    title={t('Tasks')}
                    preview={childTasks.length === 1 ? t('1 task') : childTasks.length ? t('{count} tasks').replace('{count}', String(childTasks.length)) : ''}
                    action={
                      actions.work.some((action) => action.id === 'create_task') ? (
                        <button
                          type="button"
                          className="btn ghost sm"
                          disabled={!online}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            onDialog({ kind: 'create', parent: issue });
                          }}
                        >
                          {t('New task')}
                        </button>
                      ) : undefined
                    }
                    open={isSectionOpen('tasks')}
                    onToggle={(next) => toggleSection('tasks', next)}
                  >
                    {childTasks.length ? <table className="task-tbl">
                      <thead><tr><th>{t('Task')}</th><th>{t('Status')}</th><th>{t('Who acts')}</th></tr></thead>
                      <tbody>{childTasks.map(child => {
                        const run = activeRunForIssue(workspace.activeRuns, child.id);
                        const status = issueIconKind(child, run);
                        const text = withTriageCount(render(issueStatusForWorkspace(child, workspace, entries, roleWords)), child, entries, t);
                        const actor = whoActs(child, workspace.actors, t('You'), entries, t('PM'));
                        return <tr key={child.id}>
                          <td><a href={routeUrl(issueRoute(child.id))} onClick={event => follow(event, issueRoute(child.id))}>
                            <StatusIcon kind={status.kind} progress={status.progress} /><span className="mono muted">{child.key}</span><span className="cut">{child.titleSuffix}</span>
                          </a></td>
                          <td><div className="task-status" title={text}><span className="cut">{text}</span>
                            {run && ['STARTING', 'RUNNING', 'STOPPING'].includes(run.state) ? <LiveChip startedAt={run.startedAt ?? run.createdAt} now={now} /> : null}</div></td>
                          <td><span className={`cell-who${actor.isYou ? ' you' : ''}`}><Avatar name={actor.name} isYou={actor.isYou} /><span className="cut">{actor.name ?? t('Unassigned')}</span></span></td>
                        </tr>;
                      })}</tbody>
                    </table> : <p className="muted">{t('No tasks yet. Plan tasks after design approval or add a new task directly.')}</p>}
                  </CollapsibleSection>
                ) : null}

                {criteria.length ? (
                  <CollapsibleSection
                    title={t('Acceptance criteria')}
                    preview={criteria.length === 1 ? t('1 criterion') : t('{count} criteria').replace('{count}', String(criteria.length))}
                    open={isSectionOpen('crit')}
                    onToggle={(next) => toggleSection('crit', next)}
                  >
                    <div className="clist">
                      {criteria.map((criterion) => {
                        const result = qaReport?.results.find((item) => item.criterionId === criterion);
                        return (
                          <div className="crow" key={criterion}>
                            {result ? (
                              <StatusIcon kind={result.result === 'PASS' ? 'done' : result.result === 'FAIL' ? 'crit' : 'todo'} />
                            ) : (
                              <span className="dotmark" aria-hidden="true" />
                            )}
                            <b>
                              {criterion}
                              {result ? (
                                <span className="sr-only"> {t(resultText[result.result] ?? 'No result')}</span>
                              ) : null}
                            </b>
                            {result?.reason ? <small>{result.reason}</small> : null}
                          </div>
                        );
                      })}
                    </div>
                  </CollapsibleSection>
                ) : null}

                {defects.length ? (
                  <CollapsibleSection
                    title={t('Open problems')}
                    preview={defects.length === 1 ? t('1 problem') : t('{count} problems').replace('{count}', String(defects.length))}
                    open={isSectionOpen('prob')}
                    onToggle={(next) => toggleSection('prob', next)}
                  >
                    {defects.map((defect) => (
                      <div
                        className={`risk ${['BLOCKER', 'MAJOR'].includes(defect.severity) && defect.state === 'OPEN' ? 'hot' : ''}`}
                        key={defect.id}
                      >
                        <div className="rt">
                          <span className={`chip ${['BLOCKER', 'MAJOR'].includes(defect.severity) ? 'crit' : defect.severity === 'MINOR' ? 'warn' : ''}`}>
                            {severityText(defect.severity)}
                          </span>
                          <span className="grow">{defect.actual}</span>
                          {defect.state === 'PROPOSED' ? <span className="chip">{t('Not confirmed yet')}</span> : null}
                        </div>
                      </div>
                    ))}
                  </CollapsibleSection>
                ) : null}

                {issue.candidate ? (
                  <CollapsibleSection
                    title={t('Delivery')}
                    preview={previewSnippet(issue.candidate.summary || issue.candidate.files.map((file) => file.path).join(', '))}
                    extra={packet.git?.entries.filter((entry) => /^https:\/\//.test(entry.url)).map((entry) => (
                      <a
                        key={`${entry.repository}-${entry.sha}`}
                        className="lnk sec-right"
                        href={entry.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(event) => event.stopPropagation()}
                      >
                        {t('View the commit on GitHub')}
                        <UiIcon name="ext" size={13} />
                      </a>
                    ))}
                    open={isSectionOpen('deliv')}
                    onToggle={(next) => toggleSection('deliv', next)}
                  >
                    {issue.candidate.summary ? <Markdown source={issue.candidate.summary} /> : null}
                    {issue.candidate.files.length && issue.candidate.snapshotId ? (
                      <div className="file-list">
                        {issue.candidate.files.map((file) => (
                          <FilePreviewRow
                            key={file.path}
                            workspaceId={issue.workspaceId}
                            issueId={issue.id}
                            snapshotId={issue.candidate!.snapshotId!}
                            path={file.path}
                            size={packet.snapshot?.files.find((item) => item.path === file.path)?.bytes ?? null}
                          />
                        ))}
                      </div>
                    ) : null}
                  </CollapsibleSection>
                ) : null}

                {packet.runs.length ? (
                  <CollapsibleSection
                    title={t('Sessions')}
                    preview={packet.runs.length === 1 ? t('1 session') : t('{count} sessions').replace('{count}', String(packet.runs.length))}
                    open={isSectionOpen('sessions')}
                    onToggle={(next) => toggleSection('sessions', next)}
                  >
                    <div className="tr-runs-list">
                      {[...packet.runs].sort((a, b) => Date.parse(b.startedAt ?? b.createdAt) - Date.parse(a.startedAt ?? a.createdAt)).map(run => {
                        const kindLabel = run.kind === 'lead' ? t('Lead decision') : run.kind === 'pm' ? t('Planning and dispatch')
                          : run.kind === 'consult' ? t('Answering') : run.kind === 'qa' ? t('Independent QA') : t('Development');
                        const model = run.modelSettings?.model?.value;
                        return (
                          <div className="tr-run-row" key={run.id}>
                            <div className="tr-run-info">
                              <b>{kindLabel}</b>
                              <small className="muted">
                                {harnessName(run.harness)}
                                {model ? ` · ${model}` : ''}
                                {' · '}{dateText(run.startedAt ?? run.createdAt)}
                              </small>
                            </div>
                            <span className={`chip ${run.state === 'SUCCEEDED' ? 'ok' : run.state === 'FAILED' || run.state === 'UNCERTAIN' ? 'crit' : ''}`}>{run.state}</span>
                            <button type="button" className="btn sm" onClick={() => setInspectRun(run)}>{t('View session')}</button>
                          </div>
                        );
                      })}
                    </div>
                  </CollapsibleSection>
                ) : null}

                <AuditDetails
                  rows={[
                    ['Issue ID', issue.id],
                    ['Issue version', issue.version],
                    ['Scope revision', issue.scopeRevision],
                    ['State code', issue.stage ? `${issue.state} · ${issue.stage}` : issue.state],
                    ['Design', packet.design?.id],
                    ['Design hash', packet.design?.hash],
                    ['Candidate', issue.candidate?.id],
                    ['Digest', packet.deliveryDigest],
                    ['Snapshot', issue.candidate?.snapshotId],
                    ['Snapshot hash', packet.snapshot?.hash],
                    ['Commit', packet.git?.entries[0]?.sha],
                    ['Blockers', (issue.state === 'USER_ACCEPTANCE' ? packet.closureBlocked : packet.readiness.blocking).join(', ')]
                  ]}
                />
                {inspectRun ? (
                  <RunTranscriptDrawer
                    run={inspectRun}
                    issueLabel={issue.key}
                    onClose={() => setInspectRun(null)}
                  />
                ) : null}
              </div>
            ) : null}

            {tab === 'history' ? (
              <div className="ov" role="tabpanel" id="panel-history" aria-labelledby="tab-history">
                {loadingHistory ? <p className="muted" role="status">{t('Loading…')}</p> : null}
                {timeline.length ? (
                  <ol className="tl">
                    {timeline.map((item) => (
                      <li key={item.sequence}>
                        <Avatar name={item.actorName} initials={actorInitials(item.actorName)} />
                        <p>
                          <b>{item.actorName}</b> {render(item.sentence)}
                        </p>
                        <time>{dateText(item.at)}</time>
                        {item.reason ? <small>{item.reason}</small> : null}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="muted">{t('No records yet.')}</p>
                )}
                {nextAfter !== null ? (
                  <button type="button" className="btn sm" disabled={loadingHistory} onClick={() => void loadRemainingHistory()}>
                    {t('Show more')}
                  </button>
                ) : null}
                <AuditDetails
                  rows={[...history]
                    .reverse()
                    .map((item): [string, string] => [
                      dateText(item.at),
                      historyAuditRow(item, render)
                    ])}
                />
              </div>
            ) : null}

            {tab === 'discussion' ? (
              <div className="ov" role="tabpanel" id="panel-discussion" aria-labelledby="tab-discussion">
                <div className="msgs">
                  {(() => {
                    const handoffs = packet.handoffs ?? [];
                    const stageLabel: Record<string, string> = {
                      DESIGN: 'Design handoff',
                      DELIVERY: 'Delivery report',
                      PRE_QA_REVIEW: 'Initial review',
                      QA_REPORT: 'QA report',
                      FINAL_REVIEW: 'Final review',
                      ALERT: 'Flow alert',
                    };
                    const timelineItems = [
                      ...handoffs.map(item => ({ type: 'handoff' as const, at: item.createdAt, item })),
                      ...messages.map(item => ({ type: 'message' as const, at: item.createdAt, item })),
                    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
                    if (!timelineItems.length) return <p className="muted">{t('No messages or stage handoffs yet.')}</p>;
                    return timelineItems.map(entry => {
                      if (entry.type === 'handoff') {
                        const h = entry.item;
                        const verdictTone = h.verdict === 'PASS' ? 'ok' : h.verdict === 'FAIL' || h.verdict === 'BLOCKED' ? 'crit' : '';
                        return (
                          <div className="msg handoff-card" key={`h-${h.id}`}>
                            <Avatar name={h.actorName} initials={actorInitials(h.actorName)} isYou={h.role === 'human'} />
                            <div className="mh handoff-head">
                              <b>{h.actorName}</b>
                              <span className="chip">{t(stageLabel[h.stage] ?? h.stage)}</span>
                              {h.verdict ? <span className={`chip ${verdictTone}`}>{h.verdict}</span> : null}
                              <span>{dateText(h.createdAt)}</span>
                            </div>
                            <div className="mb handoff-body">
                              <Markdown source={h.body} />
                              {h.testPlan ? (
                                <details className="tr-details">
                                  <summary>{t('Test plan')}</summary>
                                  <Markdown source={h.testPlan} />
                                </details>
                              ) : null}
                              {h.files?.length ? (
                                <details className="tr-details">
                                  <summary>{t('Delivered files')} ({h.files.length})</summary>
                                  <ul className="handoff-files">{h.files.map(file => <li key={file}><code>{file}</code></li>)}</ul>
                                </details>
                              ) : null}
                              {h.criteria?.length ? (
                                <details className="tr-details" open={h.verdict === 'FAIL' || h.verdict === 'BLOCKED'}>
                                  <summary>{t('Criteria results')} ({h.criteria.length})</summary>
                                  <ul className="handoff-criteria">
                                    {h.criteria.map(c => (
                                      <li key={c.id}>
                                        <span className={`chip ${c.result === 'PASS' ? 'ok' : c.result === 'FAIL' ? 'crit' : ''}`}>{c.result}</span>
                                        {' '}<b>{c.id}</b>
                                        {c.reason ? <small className="muted"> — {c.reason}</small> : null}
                                      </li>
                                    ))}
                                  </ul>
                                </details>
                              ) : null}
                            </div>
                          </div>
                        );
                      }
                      const msg = entry.item;
                      const senderName =
                        msg.sender.role === 'human'
                          ? t('You')
                          : actorNameById(msg.sender.principalId) ?? actorNameById(msg.sender.actorId) ?? t('Agent');
                      const recipientName =
                        msg.recipient.kind === 'owner'
                          ? t('You')
                          : actorNameById(msg.recipient.actorId) ?? t('Agent');
                      const pending = msg.kind === 'QUESTION' && !answeredQuestionIds.has(msg.id);
                      const declinedReason = declinedByMessage.get(msg.id);
                      const wakeText = msg.delivery
                        ? msg.delivery.reason
                          ? render(wakeReasonSentence(msg.delivery.reason))
                          : t('Woke {harness} to answer').replace('{harness}', harnessName(msg.delivery.harness))
                        : declinedReason
                          ? render(wakeReasonSentence(declinedReason))
                          : null;
                      return (
                        <div className="msg" key={msg.id}>
                          <Avatar
                            name={senderName}
                            initials={msg.sender.role === 'human' ? t('You').slice(0, 1) : actorInitials(senderName)}
                            isYou={msg.sender.role === 'human'}
                          />
                          <div className="mh">
                            <b>{senderName}</b>
                            <span>
                              {t('to')} {recipientName}
                            </span>
                            <span>{dateText(msg.createdAt)}</span>
                            {pending ? (
                              <span className={`chip ${msg.recipient.kind === 'owner' ? 'you' : ''}`}>
                                {msg.recipient.kind === 'owner' ? t('Waiting for you') : t('Waiting for a reply')}
                              </span>
                            ) : null}
                          </div>
                          <div className="mb">
                            <Markdown source={msg.body} />
                          </div>
                          {wakeText ? <div className="mb muted msg-wake">{wakeText}</div> : null}
                        </div>
                      );
                    });
                  })()}
                </div>
                {eligibleRecipients.length ? (
                  <form
                    className="composer"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void sendNote();
                    }}
                  >
                    <label className="sr-only" htmlFor="issue-note-body">
                      {t('Message')}
                    </label>
                    <textarea
                      id="issue-note-body"
                      rows={2}
                      maxLength={16000}
                      placeholder={t('Leave a message for an agent')}
                      value={noteText}
                      disabled={!online || noteSending}
                      onChange={(event) => setNoteText(event.target.value)}
                    />
                    {noteError ? (
                      <p className="error" role="alert">
                        {noteError}
                      </p>
                    ) : null}
                    <div className="abar-row">
                      <label className="sr-only" htmlFor="issue-note-recipient">
                        {t('Recipient')}
                      </label>
                      <select
                        id="issue-note-recipient"
                        className="sel"
                        value={noteRecipient}
                        disabled={!online || noteSending}
                        onChange={(event) => setNoteRecipient(event.target.value)}
                      >
                        {eligibleRecipients.map((actor) => (
                          <option key={actor.id} value={actor.id}>
                            {actor.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="submit"
                        className="btn"
                        disabled={!online || noteSending || !noteText.trim() || !noteRecipient}
                      >
                        {t('Send')}
                      </button>
                    </div>
                  </form>
                ) : (
                  <p className="muted">{t('Enroll or assign an agent to leave a message.')}</p>
                )}
              </div>
            ) : null}
          </div>

          <aside className="i-side" aria-label={t('Properties')}>
            <div className="prop"><small>{t('Workspace')}</small><a className="prop-lnk" href={routeUrl(workspaceRoute)} onClick={event => follow(event, workspaceRoute)}>{workspace.workspace.name}</a></div>
            {packet.parent ? <div className="prop"><small>{t('Requirement')}</small><a className="prop-lnk" href={routeUrl(issueRoute(packet.parent.id))} onClick={event => follow(event, issueRoute(packet.parent!.id))}>{packet.parent.title}</a></div> : null}
            {issue.parentId ? (
              <>
                <div className="prop">
                  <small>{t('Developer')}</small>
                  <span>
                    <Avatar name={actorNameById(issue.assignee)} initials={actorNameById(issue.assignee) ? actorInitials(actorNameById(issue.assignee)!) : undefined} />
                    <span className="cut">{actorNameById(issue.assignee) ?? t('Unassigned')}</span>
                  </span>
                </div>
                <div className="prop">
                  <small>{t('Independent QA')}</small>
                  <span>
                    <Avatar name={actorNameById(issue.qaAssignee)} initials={actorNameById(issue.qaAssignee) ? actorInitials(actorNameById(issue.qaAssignee)!) : undefined} />
                    <span className="cut">{actorNameById(issue.qaAssignee) ?? t('Unassigned')}</span>
                  </span>
                </div>
              </>
            ) : null}
            <div className="prop">
              <small>{t('Lead')}</small>
              <span>
                <Avatar name={singleLead} initials={singleLead ? actorInitials(singleLead) : undefined} />
                <span className="cut">{singleLead ?? t('Lead')}</span>
              </span>
            </div>
            {!issue.parentId && progress ? (
              <div className="prop">
                <small>{t('Tasks')}</small>
                <span>
                  {progress.total ? `${progress.done} / ${progress.total}` : t('Not planned')}
                </span>
              </div>
            ) : null}
            {issue.dueDate ? <div className="prop"><small>{t('Due date')}</small><span>{dateText(issue.dueDate)}</span></div> : null}
            <div className="prop">
              <small>{t('Delivery')}</small>
              <span>{issue.artifactMode === 'artifact' ? t('Files') : t('Git commit')}</span>
            </div>
            {lastUpdated ? (
              <div className="prop">
                <small>{t('Updated')}</small>
                <span>{dateText(lastUpdated)}</span>
              </div>
            ) : null}
          </aside>
        </div>
      </div>

      {moreOpen && morePos && actions.more.length ? (
        <div
          ref={moreMenuRef}
          className="pop"
          role="menu"
          aria-label={t('More')}
          style={{ left: `${morePos.x}px`, top: `${morePos.y}px` }}
        >
          {actions.more.map((action) => (
            <button key={action.id} type="button" role="menuitem" disabled={!online} onClick={() => void runIssueAction(action.id)}>
              {t(action.labelKey)}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}
