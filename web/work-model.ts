import type { Actor, Design, GitBinding, Harness, InboxKind, Issue, Run, Workspace } from '../src/contracts';
import type { DisplayIssue, InboxEntry, IssueData, WorkspaceData } from './api';
import type { InboxData } from './Decisions';
import type { AppRoute } from './routes';
import { listGroup } from './decision-model.ts';
import { channelSentence, historySentence, resolvePartyNames, statusSentence } from './sentences.ts';
import type { HistoryEventData, IssueStatusInput, PartyActor, PartyNames, Sentence } from './sentences.ts';

export type StatusIconKind = 'todo' | 'dev' | 'review' | 'you' | 'done' | 'rework' | 'crit' | 'hold' | 'gone';

export interface RequirementProgress {
  done: number;
  total: number;
  waiting: number;
}

export interface BoardColumn {
  id: 'todo' | 'dev' | 'review' | 'qa' | 'acceptance' | 'done';
  labelKey: string;
  icon: StatusIconKind;
  progress?: number;
  items: DisplayIssue[];
}

export interface IssueStep {
  id: string;
  labelKey: string;
  status: 'done' | 'cur' | 'todo';
}

export function isNeedsYou(entry: Pick<InboxEntry, 'kind' | 'blocking' | 'defect'>): boolean {
  return listGroup(entry) === 'needs-you';
}

export function isActionableEntry(entry: Pick<InboxEntry, 'kind' | 'blocking' | 'defect' | 'status'>): boolean {
  return isNeedsYou(entry) || (entry.kind === 'CLOSURE_BLOCKED' && entry.status === 'READY_TO_COMPLETE');
}

export type ActiveRunLike = Pick<Run, 'id' | 'issueId' | 'kind' | 'state' | 'actorId' | 'harness' | 'createdAt'> & {
  startedAt?: string | null;
};

export type WorkData = WorkspaceData & { blockersByIssue?: ReadonlyMap<string, readonly string[]> };

export function orderedTasks(tasks: readonly DisplayIssue[]): DisplayIssue[] {
  return [...tasks.filter(task => !isTerminal(task)), ...tasks.filter(isTerminal)];
}

export function partitionDoneColumn(items: readonly DisplayIssue[], byId: ReadonlyMap<string, DisplayIssue>) {
  const activeDone: DisplayIssue[] = [];
  const archivedDone: DisplayIssue[] = [];
  for (const item of items) {
    (item.parentId && !isTerminal(byId.get(item.parentId)) ? activeDone : archivedDone).push(item);
  }
  return { activeDone, archivedDone };
}

export function workspaceRepoLabel(workspace: Workspace, bindings: ReadonlyMap<string, GitBinding>, t: (key: string) => string) {
  const binding = workspace.gitBindingId ? bindings.get(workspace.gitBindingId) : undefined;
  if (binding) return { text: binding.repository, mono: true, isGit: true };
  return workspace.gitBindingId ? { text: t('GitHub repository bound'), mono: false, isGit: true }
    : { text: t('File delivery'), mono: false, isGit: false };
}

export function workspaceInitial(name: string): string {
  return (Array.from(name)[0] ?? '').replace(/^[a-z]$/, letter => letter.toUpperCase());
}

export function workspaceAttentionCount(id: string, inbox: InboxData | null): number {
  return inbox?.workspaces.find(workspace => workspace.workspaceId === id)?.attention ??
    inbox?.entries.filter(entry => entry.workspaceId === id && isNeedsYou(entry)).length ?? 0;
}

export function hasWorkspaceAttentionDot(id: string, data: WorkData | undefined, inbox: InboxData | null): boolean {
  return workspaceAttentionCount(id, inbox) > 0 || Boolean(data?.activeRuns.some(run => run.state === 'UNCERTAIN'));
}

export function issueAttentionCounts(entries: readonly InboxEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.issueId && isNeedsYou(entry)) counts.set(entry.issueId, (counts.get(entry.issueId) ?? 0) + 1);
  }
  return counts;
}

export interface TreeNode {
  tid: string;
  parentTid: string | null;
  depth: number;
  guides: number[];
  kind: 'root' | 'ws' | 'req' | 'task' | 'done-group';
  foldKey: string | null;
  expanded: boolean;
  route: AppRoute | null;
  label: string;
  openReqCount: number | null;
  doneReqCount: number | null;
  attentionDot: boolean;
  collapsedAttentionCount: number;
  icon?: StatusIconKind;
  progress?: RequirementProgress;
  fraction?: number;
}

export function buildWorkspaceTree(workspaces: readonly Workspace[], workspacesById: ReadonlyMap<string, WorkData>,
  inboxData: InboxData | null, folded: ReadonlySet<string>, labels: { allWorkspaces: string; done: string }): TreeNode[] {
  const nodes: TreeNode[] = [];
  const add = (node: Omit<TreeNode, 'openReqCount' | 'doneReqCount' | 'attentionDot' | 'collapsedAttentionCount'> &
    Partial<Pick<TreeNode, 'openReqCount' | 'doneReqCount' | 'attentionDot' | 'collapsedAttentionCount'>>) => {
    nodes.push({ openReqCount: null, doneReqCount: null, attentionDot: false, collapsedAttentionCount: 0, ...node });
  };
  const rootExpanded = !folded.has('root');
  add({ kind: 'root', tid: 'all', parentTid: null, depth: 0, guides: [], foldKey: 'root', expanded: rootExpanded,
    route: { dest: 'all' }, label: labels.allWorkspaces, collapsedAttentionCount: rootExpanded ? 0 : inboxData?.summary.attention ?? 0 });
  if (!rootExpanded) return nodes;
  const attention = issueAttentionCounts(inboxData?.entries ?? []);
  for (const workspace of workspaces) {
    const data = workspacesById.get(workspace.id);
    const wsTid = `ws:${workspace.id}`;
    const doneTid = `done:${workspace.id}`;
    const expanded = !folded.has(wsTid);
    const open: DisplayIssue[] = [];
    const done: DisplayIssue[] = [];
    const tasks = new Map<string, DisplayIssue[]>();
    for (const issue of data?.issues ?? []) {
      if (!issue.parentId) (isTerminal(issue) ? done : open).push(issue);
      else {
        const siblings = tasks.get(issue.parentId) ?? [];
        siblings.push(issue);
        tasks.set(issue.parentId, siblings);
      }
    }
    add({ kind: 'ws', tid: wsTid, parentTid: 'all', depth: 1, guides: [], foldKey: wsTid, expanded,
      route: { dest: 'workspace', workspaceId: workspace.id, mode: 'list' }, label: workspace.name,
      openReqCount: data ? open.length : null, attentionDot: hasWorkspaceAttentionDot(workspace.id, data, inboxData),
      collapsedAttentionCount: expanded ? 0 : workspaceAttentionCount(workspace.id, inboxData) });
    if (!expanded) continue;
    const designByIssue = new Map(data?.designs.map(design => [design.issueId, design.status]));
    const count = (issue: DisplayIssue) => (attention.get(issue.id) ?? 0) +
      (tasks.get(issue.id) ?? []).reduce((sum, child) => sum + (attention.get(child.id) ?? 0), 0);
    const addRequirement = (issue: DisplayIssue, archived: boolean) => {
      const children = orderedTasks(tasks.get(issue.id) ?? []);
      const tid = `iss:${issue.id}`;
      const depth = archived ? 3 : 2;
      const guides = archived ? [1, 2] : [1];
      const foldKey = children.length ? `req:${issue.id}` : null;
      const open = foldKey !== null && !folded.has(foldKey);
      const design = designByIssue.get(issue.id);
      const status = design === 'IN_REVIEW' ? { kind: 'you' as const, progress: 0.9 }
        : design === 'DRAFT' || design === 'CHANGES_REQUESTED' ? { kind: 'dev' as const, progress: 0.25 }
        : issueIconKind(issue, activeRunForIssue(data?.activeRuns ?? [], issue.id));
      add({ kind: 'req', tid, parentTid: archived ? doneTid : wsTid, depth, guides, foldKey, expanded: open,
        route: { dest: 'issue', workspaceId: workspace.id, issueId: issue.id }, label: issue.titleSuffix, icon: status.kind,
        fraction: status.progress, progress: requirementProgress(issue.id, children, []),
        attentionDot: (!foldKey || open) && attention.has(issue.id), collapsedAttentionCount: foldKey && !open ? count(issue) : 0 });
      if (!open) return;
      for (const task of children) {
        const status = issueIconKind(task, activeRunForIssue(data?.activeRuns ?? [], task.id));
        add({ kind: 'task', tid: `iss:${task.id}`, parentTid: tid, depth: depth + 1, guides: [...guides, depth],
          foldKey: null, expanded: false, route: { dest: 'issue', workspaceId: workspace.id, issueId: task.id }, label: task.titleSuffix,
          icon: status.kind, fraction: status.progress, attentionDot: attention.has(task.id) });
      }
    };
    for (const issue of open) addRequirement(issue, false);
    if (done.length) {
      const doneExpanded = !folded.has(doneTid);
      add({ kind: 'done-group', tid: doneTid, parentTid: wsTid, depth: 2, guides: [1], foldKey: doneTid, expanded: doneExpanded,
        route: null, label: labels.done, doneReqCount: done.length,
        collapsedAttentionCount: doneExpanded ? 0 : done.reduce((sum, issue) => sum + count(issue), 0) });
      if (doneExpanded) for (const issue of done) addRequirement(issue, true);
    }
  }
  return nodes;
}

function treeAncestors(workspaceId: string, issueId: string | null, data: ReadonlyMap<string, WorkData>) {
  const issues = data.get(workspaceId)?.issues ?? [];
  const issue = issues.find(item => item.id === issueId);
  const requirement = issue?.parentId ? issues.find(item => item.id === issue.parentId) : issue;
  return { issue, requirement, archived: isTerminal(requirement) };
}

export function ensureVisibleInTree(folded: ReadonlySet<string>, route: AppRoute, data: ReadonlyMap<string, WorkData>): Set<string> {
  const next = new Set(folded);
  if (route.dest !== 'workspace' && route.dest !== 'issue') return next;
  next.delete('root');
  next.delete(`ws:${route.workspaceId}`);
  if (route.dest === 'issue') {
    const { issue, archived } = treeAncestors(route.workspaceId, route.issueId, data);
    if (archived) next.delete(`done:${route.workspaceId}`);
    if (issue?.parentId) next.delete(`req:${issue.parentId}`);
  }
  return next;
}

export function resolveVisibleTreeTid(nodes: readonly TreeNode[], route: AppRoute, data: ReadonlyMap<string, WorkData>,
  selection?: Pick<InboxEntry, 'issueId' | 'workspaceId'> | null): string | null {
  if (route.dest === 'all') return 'all';
  if (route.dest === 'settings' || (route.dest === 'decisions' && !selection)) return null;
  const workspaceId = route.dest === 'decisions' ? selection!.workspaceId : route.workspaceId;
  const issueId = route.dest === 'decisions' ? selection!.issueId : route.dest === 'issue' ? route.issueId : null;
  const { issue, archived } = treeAncestors(workspaceId, issueId, data);
  const visible = new Set(nodes.map(node => node.tid));
  return [issueId && `iss:${issueId}`, issue?.parentId && `iss:${issue.parentId}`, archived && `done:${workspaceId}`,
    `ws:${workspaceId}`, 'all'].find((tid): tid is string => Boolean(tid && visible.has(tid))) ?? null;
}

export function treeKeyAction(nodes: readonly TreeNode[], index: number, key: string): { focus?: TreeNode; navigate?: AppRoute; toggle?: string } | null {
  const node = nodes[index];
  if (!node) return null;
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const focus = nodes[index + (key === 'ArrowUp' ? -1 : 1)];
    return { focus, navigate: focus?.route ?? undefined };
  }
  if (key === 'ArrowRight') return node.foldKey && !node.expanded ? { toggle: node.foldKey }
    : { focus: nodes[index + 1]?.parentTid === node.tid ? nodes[index + 1] : undefined };
  if (key === 'ArrowLeft') return node.foldKey && node.expanded ? { toggle: node.foldKey }
    : { focus: nodes.find(item => item.tid === node.parentTid) };
  if (key === 'Home' || key === 'End') return { focus: key === 'Home' ? nodes[0] : nodes.at(-1) };
  if (key === 'Enter' || key === ' ') return node.route ? { navigate: node.route } : { toggle: node.foldKey ?? undefined };
  return null;
}

export function activeRunForIssue(runs: readonly ActiveRunLike[], issueId: string): ActiveRunLike | null {
  return runs.find((run) => run.issueId === issueId && run.kind !== 'consult') ?? null;
}

export function requirementProgress(
  requirementId: string,
  issues: readonly DisplayIssue[],
  entries: readonly Pick<InboxEntry, 'issueId' | 'kind' | 'blocking' | 'defect'>[]
): RequirementProgress {
  const children = issues.filter((issue) => issue.parentId === requirementId);
  const inScope = children.filter((child) => child.state !== 'ABANDONED' && child.scope?.status !== 'EXCLUDED');
  const childIds = new Set(children.map((child) => child.id));
  const waiting = entries.filter(
    (entry) => isNeedsYou(entry) && (entry.issueId === requirementId || childIds.has(entry.issueId))
  ).length;
  return {
    done: inScope.filter((child) => child.state === 'DONE').length,
    total: inScope.length,
    waiting
  };
}

export const ROLE_LABEL: Record<Actor['role'], string> = {
  human: 'Owner', lead: 'Lead', pm: 'PM', worker: 'Developer', qa: 'Independent QA',
};

export function isActiveAgent(actor: Actor): actor is Actor & { role: PartyActor['role'] } {
  return actor.role !== 'human' && !actor.disabledAt;
}

export function whoActs(issue: DisplayIssue, allActors: readonly Actor[], youLabel: string,
  entries: readonly InboxEntry[] = [], pmLabel = 'PM'): { name: string | null; isYou: boolean } {
  const related = entries.filter(entry => entry.issueId === issue.id);
  if (related.some(isNeedsYou)) return { name: youLabel, isYou: true };
  const actors = allActors.filter(isActiveAgent);
  const single = (role: Actor['role']) => {
    const matches = actors.filter(actor => actor.role === role);
    return matches.length === 1 ? matches[0]!.name : null;
  };
  if (related.some(entry => entry.kind === 'CLOSURE_BLOCKED' && entry.status === 'BLOCKED')) return { name: single('pm') ?? pmLabel, isYou: false };
  if (issue.state === 'USER_ACCEPTANCE' && !issue.acceptedDigest) return { name: youLabel, isYou: true };
  if (issue.state === 'LEAD_REVIEW') return { name: single('lead'), isYou: false };
  const assignee = issue.state === 'QA_TEST' ? issue.qaAssignee : issue.assignee;
  return { name: actors.find(actor => actor.id === assignee)?.name ?? null, isYou: false };
}

function agentParties(actors: readonly Actor[]) {
  return actors.filter(isActiveAgent);
}

function actorName(actors: readonly Pick<Actor, 'id' | 'name'>[], id?: string | null): string | null {
  if (!id) return null;
  return actors.find((actor) => actor.id === id)?.name ?? null;
}

export function partyNamesForIssue(
  actors: readonly Actor[],
  issue: Pick<Issue, 'assignee' | 'qaAssignee'>,
  roleWords: PartyNames
): PartyNames {
  const active = agentParties(actors);
  return resolvePartyNames(
    active,
    { dev: actorName(active, issue.assignee), qa: actorName(active, issue.qaAssignee) },
    roleWords
  );
}

export function issueStatusForWorkspace(
  issue: DisplayIssue,
  workspace: Pick<WorkData, 'issues' | 'designs' | 'actors' | 'activeRuns' | 'blockersByIssue'>,
  entries: readonly InboxEntry[],
  roleWords: PartyNames
): Sentence {
  const byId = new Map(workspace.issues.map((item) => [item.id, item]));
  const parent = issue.parentId ? byId.get(issue.parentId) ?? null : null;
  const designId = parent?.designId ?? issue.designId;
  const designStatus = workspace.designs.find((design) => design.id === designId)?.status ?? null;
  const run = activeRunForIssue(workspace.activeRuns, issue.id);
  const mine = entries.filter((entry) => entry.issueId === issue.id);
  const question = mine.find((entry) => entry.kind === 'AGENT_QUESTION');
  const closure = mine.find((entry) => entry.kind === 'CLOSURE_BLOCKED');
  const progress = !issue.parentId ? requirementProgress(issue.id, workspace.issues, entries) : null;
  const hasChildren = !issue.parentId && workspace.issues.some((child) => child.parentId === issue.id);
  const blockers = closure
    ? closure.blockers
    : workspace.blockersByIssue?.get(issue.id) ?? mine.flatMap((entry) => entry.blockers).concat(issue.scope?.blocking ?? []);
  const abandonment: IssueStatusInput['abandonment'] =
    issue.state !== 'ABANDONED'
      ? null
      : issue.scope?.action === 'EXCLUDE'
        ? { status: 'EXCLUDED' }
        : issue.scope?.action === 'REPLACE'
          ? { status: 'REPLACED', replacementKeys: [] }
          : { status: 'UNDECIDED' };
  const input: IssueStatusInput = {
    state: issue.state,
    stage: issue.stage,
    isTask: Boolean(issue.parentId),
    parentState: parent?.state ?? null,
    designStatus,
    planReady: Boolean(issue.planId) || hasChildren,
    blockers,
    questionFrom: question ? (question.question?.senderName ?? question.pendingBy?.name ?? null) : null,
    progress,
    run: run ? { state: run.state, rework: Boolean(issue.initialReview || issue.qaReview || issue.finalReview) } : null,
    accepted: Boolean(issue.acceptedDigest || closure),
    abandonment,
    names: partyNamesForIssue(workspace.actors, issue, roleWords)
  };
  return statusSentence(input);
}

export function issueStatusForPacket(
  packet: IssueData,
  workspace: Pick<WorkspaceData, 'issues' | 'actors' | 'activeRuns'>,
  entries: readonly InboxEntry[],
  roleWords: PartyNames
): Sentence {
  const issue = packet.issue;
  const liveRun =
    packet.runs.find(
      (run) =>
        run.kind !== 'consult' &&
        ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'UNCERTAIN'].includes(run.state)
    ) ?? activeRunForIssue(workspace.activeRuns, issue.id);
  const mine = entries.filter((entry) => entry.issueId === issue.id);
  const question = mine.find((entry) => entry.kind === 'AGENT_QUESTION');
  const progress = !issue.parentId ? requirementProgress(issue.id, workspace.issues, entries) : null;
  const isRejection = ['LEAD_REJECTED', 'QA_REJECTED', 'USER_REJECTED'].includes(issue.state);
  const rejectedClassification =
    issue.state === 'USER_REJECTED'
      ? (() => {
          const event = [...packet.history]
            .reverse()
            .find((item) => item.operation === 'delivery_rejection_classified');
          const value = (event?.data as Record<string, unknown> | undefined)?.classification;
          return value === 'DEFECT' || value === 'SCOPE_CHANGE' || value === 'CLARIFICATION' ? value : null;
        })()
      : null;
  const abandonment: IssueStatusInput['abandonment'] =
    issue.state !== 'ABANDONED'
      ? null
      : issue.scope?.action === 'EXCLUDE'
        ? { status: 'EXCLUDED' }
        : issue.scope?.action === 'REPLACE'
          ? { status: 'REPLACED', replacementKeys: [] }
          : { status: 'UNDECIDED' };
  const accepted = Boolean(issue.acceptedDigest && issue.acceptedDigest === packet.deliveryDigest);
  const blockers = issue.state === 'USER_ACCEPTANCE' ? packet.closureBlocked : packet.readiness.blocking;
  return statusSentence({
    state: issue.state,
    stage: issue.stage,
    isTask: Boolean(issue.parentId),
    parentState: packet.parent?.state ?? null,
    designStatus: packet.design?.status ?? null,
    planReady: packet.planning ? packet.planning.ready : Boolean(issue.planId),
    blockers,
    questionFrom: question ? (question.question?.senderName ?? question.pendingBy?.name ?? null) : null,
    progress,
    run: liveRun ? { state: liveRun.state, rework: Boolean(packet.lastRejection) } : null,
    accepted,
    rejection: isRejection
      ? {
          stage: packet.lastRejection?.stage ?? issue.stage,
          classification: rejectedClassification
        }
      : null,
    abandonment,
    names: partyNamesForIssue(workspace.actors, issue, roleWords)
  });
}

export function issueIconKind(
  issue: Pick<Issue, 'state' | 'stage'>,
  run?: Pick<Run, 'state'> | null
): { kind: StatusIconKind; progress?: number } {
  if (run?.state === 'UNCERTAIN') return { kind: 'crit' };
  switch (issue.state) {
    case 'NOT_STARTED':
      return { kind: 'todo' };
    case 'IN_PROGRESS':
      return { kind: 'dev', progress: 0.25 };
    case 'LEAD_REVIEW':
      return { kind: 'review', progress: issue.stage === 'FINAL' ? 0.75 : 0.42 };
    case 'QA_TEST':
      return { kind: 'review', progress: 0.58 };
    case 'USER_ACCEPTANCE':
      return { kind: 'you', progress: 0.9 };
    case 'DONE':
      return { kind: 'done' };
    case 'ON_HOLD':
      return { kind: 'hold' };
    case 'ABANDONED':
      return { kind: 'gone' };
    default:
      return { kind: 'rework' };
  }
}

export function matchesFilter(issue: DisplayIssue, filterText: string, parentTitle?: string | null): boolean {
  const query = filterText.trim().toLowerCase();
  if (!query) return true;
  const haystack = `${issue.key} ${issue.titleSuffix} ${parentTitle ?? ''}`.toLowerCase();
  return haystack.includes(query);
}

const REWORK_STATES = new Set(['LEAD_REJECTED', 'QA_REJECTED', 'USER_REJECTED']);

export function boardColumns(
  issues: readonly DisplayIssue[],
  filterText: string
): { columns: BoardColumn[]; notOnBoard: DisplayIssue[] } {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const parentsWithKids = new Set(issues.filter((issue) => issue.parentId).map((issue) => issue.parentId!));
  const boardItems = issues.filter((issue) => {
    const isTaskOrActiveStandalone =
      Boolean(issue.parentId) || (!parentsWithKids.has(issue.id) && issue.state !== 'NOT_STARTED');
    if (!isTaskOrActiveStandalone) return false;
    const parent = issue.parentId ? byId.get(issue.parentId) : null;
    return matchesFilter(issue, filterText, parent?.titleSuffix);
  });
  const columns: BoardColumn[] = [
    {
      id: 'todo',
      labelKey: 'To do',
      icon: 'todo',
      items: boardItems.filter((issue) => issue.state === 'NOT_STARTED')
    },
    {
      id: 'dev',
      labelKey: 'Development',
      icon: 'dev',
      progress: 0.25,
      items: boardItems.filter((issue) => issue.state === 'IN_PROGRESS' || REWORK_STATES.has(issue.state))
    },
    {
      id: 'review',
      labelKey: 'Review',
      icon: 'review',
      progress: 0.42,
      items: boardItems.filter((issue) => issue.state === 'LEAD_REVIEW')
    },
    {
      id: 'qa',
      labelKey: 'Independent QA',
      icon: 'review',
      progress: 0.58,
      items: boardItems.filter((issue) => issue.state === 'QA_TEST')
    },
    {
      id: 'acceptance',
      labelKey: 'Your acceptance',
      icon: 'you',
      progress: 0.9,
      items: boardItems.filter((issue) => issue.state === 'USER_ACCEPTANCE')
    },
    {
      id: 'done',
      labelKey: 'Done',
      icon: 'done',
      items: boardItems.filter((issue) => issue.state === 'DONE')
    }
  ];
  const notOnBoard = boardItems.filter((issue) => issue.state === 'ON_HOLD' || issue.state === 'ABANDONED');
  return { columns, notOnBoard };
}

export function issueSteps(
  issue: Pick<Issue, 'parentId' | 'state' | 'stage'>,
  designStatus: Design['status'] | null,
  hasTasks: boolean
): IssueStep[] {
  if (issue.state === 'ON_HOLD' || issue.state === 'ABANDONED') return [];
  if (issue.parentId) {
    const labels: [string, string][] = [
      ['dev', 'Develop'],
      ['initial', 'Initial review'],
      ['qa', 'Independent QA'],
      ['final', 'Final review'],
      ['accept', 'Your acceptance']
    ];
    const index =
      issue.state === 'DONE'
        ? 5
        : issue.state === 'USER_ACCEPTANCE'
          ? 4
          : issue.state === 'LEAD_REVIEW'
            ? issue.stage === 'FINAL'
              ? 3
              : 1
            : issue.state === 'QA_TEST'
              ? 2
              : 0;
    return labels.map(([id, labelKey], position) => ({
      id,
      labelKey,
      status: position < index ? 'done' : position === index ? 'cur' : 'todo'
    }));
  }
  const labels: [string, string][] = [
    ['design', 'Design'],
    ['plan', 'Plan'],
    ['tasks', 'Tasks'],
    ['accept', 'Whole acceptance']
  ];
  const index =
    issue.state === 'DONE'
      ? 4
      : issue.state === 'USER_ACCEPTANCE'
        ? 3
        : designStatus !== 'APPROVED'
          ? 0
          : !hasTasks
            ? 1
            : 2;
  return labels.map(([id, labelKey], position) => ({
    id,
    labelKey,
    status: position < index ? 'done' : position === index ? 'cur' : 'todo'
  }));
}

export interface EnrichedHistoryItem {
  sequence: number;
  actorName: string;
  at: string;
  sentence: Sentence;
  reason: string | null;
}

export function enrichHistoryEvents(
  events: readonly IssueData['history'][number][],
  actors: readonly Actor[],
  runs: readonly Pick<Run, 'id' | 'actorId'>[],
  issue: Pick<Issue, 'assignee'>,
  formatHarness: (value?: string | null) => string
): EnrichedHistoryItem[] {
  const deliveryReasons = new Map<string, string>();
  for (const event of events) {
    if (event.operation === 'delivery_decide' && event.data && typeof event.data === 'object') {
      const record = event.data as Record<string, unknown>;
      if (typeof record.approvalId === 'string' && typeof record.reason === 'string' && record.reason.trim()) {
        deliveryReasons.set(record.approvalId, record.reason.trim());
      }
    }
  }
  const out: EnrichedHistoryItem[] = [];
  for (const event of events) {
    const raw = (event.data && typeof event.data === 'object' ? event.data : {}) as HistoryEventData;
    const data: HistoryEventData = { ...raw };
    if (event.operation === 'issue_assign') {
      const targetId = typeof raw.changes?.assignee?.after === 'string' ? raw.changes.assignee.after : null;
      const found = actorName(actors, targetId);
      if (found) data.name = found;
    } else if (event.operation === 'qa_configure') {
      const targetId = typeof raw.changes?.qaAssignee?.after === 'string' ? raw.changes.qaAssignee.after : null;
      const found = actorName(actors, targetId);
      if (found) data.name = found;
    } else if (event.operation === 'work_dispatch') {
      const runId = typeof raw.runId === 'string' ? raw.runId : null;
      const run = runId ? runs.find((item) => item.id === runId) : null;
      const found = actorName(actors, run?.actorId ?? issue.assignee);
      if (found) data.name = found;
    } else if (event.operation === 'grant_create') {
      const granteeId = typeof raw.granteeId === 'string' ? raw.granteeId : null;
      const found = actorName(actors, granteeId);
      if (found) data.name = found;
    } else if (event.operation === 'consult_queued' && typeof raw.harness === 'string') {
      data.harness = formatHarness(raw.harness);
    }
    const sentence = historySentence(event.operation, data);
    if (!sentence) continue;
    let reason: string | null =
      typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : null;
    if (!reason && event.operation === 'delivery_rejection_classified' && typeof raw.approvalId === 'string') {
      reason = deliveryReasons.get(raw.approvalId) ?? null;
    }
    out.push({
      sequence: event.sequence,
      actorName: event.actorName,
      at: event.at,
      sentence,
      reason
    });
  }
  return out.reverse();
}

export type ToolbarActionId = 'scope' | 'create_task' | 'assignment' | 'dispatch' | 'qa';
export type LifecycleActionId = 'hold' | 'resume' | 'abandon' | 'reopen';
export type RareActionId = 'design' | 'design_submit' | 'decomposition' | 'git' | 'grants' | 'restore' | 'plan';
export interface PrimaryIssueAction {
  entryId: string;
  workspaceId: string;
  issueId: string;
  kind: InboxKind;
  labelKey: string;
}
export interface ToolbarButton {
  id: ToolbarActionId | LifecycleActionId;
  labelKey: string;
  tier: 'soft-accent' | 'standard' | 'quiet' | 'danger-outline';
}
export interface RareMenuAction { id: RareActionId; labelKey: string }
export interface IssueActions {
  primary: PrimaryIssueAction | null;
  work: ToolbarButton[];
  lifecycle: ToolbarButton[];
  more: RareMenuAction[];
}

export function isTerminal(issue?: Pick<Issue, 'state'> | null): boolean {
  return issue?.state === 'DONE' || issue?.state === 'ABANDONED';
}

export function issueActionsForPacket(
  packet: IssueData, workspace: Pick<WorkspaceData, 'workspace' | 'issues' | 'activeRuns'>, entries: readonly InboxEntry[]
): IssueActions {
  const issue = packet.issue;
  const root = packet.parent ?? issue;
  const isTask = Boolean(issue.parentId);
  const terminal = isTerminal(issue);
  const live = [...workspace.activeRuns, ...packet.runs]
    .filter(run => run.kind !== 'consult' && ['QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'UNCERTAIN'].includes(run.state));
  const runs = [...new Map(live.map(run => [run.id, run])).values()];
  const children = isTask ? [] : workspace.issues.filter(child => child.parentId === issue.id);
  const childIds = new Set(children.map(child => child.id));
  const ownRun = runs.some(run => run.issueId === issue.id);
  const childRun = runs.some(run => childIds.has(run.issueId));
  const planning = packet.planning;
  const integrationIdle = !isTask && issue.state === 'IN_PROGRESS' && !issue.candidate && !issue.lease &&
    planning?.ready && planning.children.inScope > 0 && planning.children.done === planning.children.inScope;
  const canAssign = !ownRun && (issue.state === 'NOT_STARTED' || issue.state.endsWith('REJECTED') || integrationIdle);
  const canDispatch = canAssign && packet.readiness.ready;
  const entry = entries.find(item => item.issueId === issue.id && (isNeedsYou(item) || item.kind === 'CLOSURE_BLOCKED'));
  const primary = entry ? { entryId: entry.id, workspaceId: entry.workspaceId, issueId: issue.id, kind: entry.kind,
    labelKey: entry.kind === 'DELIVERY_ACCEPTANCE' ? 'Accept' : decisionActionVerb(entry.kind, entry.status) } : null;
  const work: ToolbarButton[] = [];
  const lifecycle: ToolbarButton[] = [];
  const more: RareMenuAction[] = [];
  if (!terminal && !isTerminal(root) && !ownRun && !childRun && !runs.some(run => run.issueId === root.id)) work.push({ id: 'scope', labelKey: 'Edit', tier: 'standard' });
  if (!isTask && !terminal && !ownRun && children.length < 100) work.push({ id: 'create_task', labelKey: 'New task', tier: primary || canDispatch ? 'standard' : 'soft-accent' });
  if (canAssign) work.push({ id: 'assignment', labelKey: 'Assign', tier: 'standard' });
  if (canDispatch) work.push({ id: 'dispatch', labelKey: 'Dispatch', tier: primary ? 'standard' : 'soft-accent' });
  if (!['DONE', 'ABANDONED', 'ON_HOLD', 'USER_ACCEPTANCE'].includes(issue.state) &&
    !(issue.state === 'LEAD_REVIEW' && issue.stage === 'FINAL') && !runs.some(run => run.kind === 'qa' && run.issueId === issue.id)) {
    work.push({ id: 'qa', labelKey: 'Configure QA', tier: 'standard' });
  }
  if (!terminal && issue.state !== 'ON_HOLD') lifecycle.push({ id: 'hold', labelKey: 'Hold', tier: 'quiet' });
  if (issue.state === 'ON_HOLD' && issue.savedState) lifecycle.push({ id: 'resume', labelKey: 'Resume', tier: 'quiet' });
  if (!terminal && !children.some(child => !isTerminal(child))) lifecycle.push({ id: 'abandon', labelKey: 'Abandon', tier: 'danger-outline' });
  if (terminal && (!issue.scopeDecisionId || issue.scope?.action === 'RESTORE')) lifecycle.push({ id: 'reopen', labelKey: 'Reopen', tier: 'standard' });
  if (!isTask && !terminal) {
    if (!ownRun && !childRun) more.push({ id: 'design', labelKey: packet.design ? 'Edit design' : 'Write design' });
    if (packet.design?.status === 'DRAFT' || packet.design?.status === 'CHANGES_REQUESTED') more.push({ id: 'design_submit', labelKey: 'Request design review' });
    if (!ownRun && (planning || packet.design?.status === 'APPROVED')) more.push({ id: 'decomposition', labelKey: 'Plan tasks' });
  }
  if (issue.candidate?.snapshotId && issue.artifactMode !== 'artifact' && workspace.workspace.commonDir && workspace.workspace.gitBindingId &&
    ['LEAD_REVIEW', 'QA_TEST', 'USER_ACCEPTANCE'].includes(issue.state)) more.push({ id: 'git', labelKey: 'Attach commit' });
  if (!terminal) more.push({ id: 'grants', labelKey: 'Grant an agent' });
  if (isTask && issue.scopeDecisionId && issue.scope?.action && issue.scope.action !== 'RESTORE') more.push({ id: 'restore', labelKey: 'Restore to the scope' });
  if (!terminal) more.push({ id: 'plan', labelKey: 'Edit schedule' });
  return { primary, work, lifecycle, more };
}

export function inferAgentHarness(
  actor: Pick<Actor, 'id' | 'role' | 'harness'>,
  connections: readonly WorkspaceData['connections'][number][],
  issues: readonly Pick<Issue, 'assignee' | 'harness' | 'qaAssignee' | 'qaHarness'>[]
): Harness | 'other' | null {
  if (actor.harness) return actor.harness;
  const actorConnections = connections
    .filter((connection) => connection.actorId === actor.id)
    .sort((a, b) => Date.parse(b.initializedAt) - Date.parse(a.initializedAt));
  for (const connection of actorConnections) {
    const name = connection.client.name.trim().toLowerCase();
    if (['codex', 'codex-cli', 'codex-mcp-client', 'openai codex'].includes(name)) return 'codex';
    if (['claude code', 'claude-code', 'claude-code-client'].includes(name)) return 'claude-code';
    if (['dsh', 'dsh-mcp-client', 'deepseek harness', 'deepseek-harness'].includes(name)) return 'dsh';
  }
  for (const issue of issues) {
    if (actor.role === 'worker' && issue.assignee === actor.id && issue.harness) return issue.harness;
    if (actor.role === 'qa' && issue.qaAssignee === actor.id && issue.qaHarness) return issue.qaHarness;
  }
  return null;
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function decisionActionVerb(kind: InboxKind, status?: InboxEntry['status']): string {
  switch (kind) {
    case 'DESIGN_REVIEW':
      return 'Review the design';
    case 'DELIVERY_ACCEPTANCE':
      return 'Review the delivery';
    case 'SCOPE_DECISION':
      return 'Decide the scope';
    case 'RUN_RECONCILE':
      return 'Check the run';
    case 'CLOSURE_BLOCKED':
      return status === 'BLOCKED' ? 'Inspect completion' : 'Complete';
    case 'DEFECT_TRIAGE':
      return 'See the report';
    case 'AGENT_QUESTION':
      return 'Answer';
    case 'JOIN_REQUEST':
      return 'Review the join request';
  }
}

export function historyAuditRow(item: IssueData['history'][number], render: (sentence: Sentence) => string) {
  const channel = (item.data as { channel?: string } | null)?.channel;
  return `#${item.sequence} ${item.operation} · ${item.actorName} · ${render(channelSentence(channel))} (${item.targetId})`;
}

export function actorInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2 && /^[A-Za-z0-9]/.test(words[0]!) && /^[A-Za-z0-9]/.test(words[1]!)) {
    return (words[0]![0]! + words[1]![0]!).toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}
