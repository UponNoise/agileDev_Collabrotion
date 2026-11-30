import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DisplayIssue, InboxEntry, IssueData, WorkspaceData } from '../web/api.ts';
import type { InboxData } from '../web/Decisions.tsx';
import type { AppRoute } from '../web/routes.ts';
import { translate } from '../web/locales.ts';
import {
  buildWorkspaceTree, ensureVisibleInTree, hasWorkspaceAttentionDot, issueActionsForPacket,
  partitionDoneColumn, resolveVisibleTreeTid, treeKeyAction, whoActs
} from '../web/work-model.ts';

const workspace = { id: 'one', name: 'First' } as WorkspaceData['workspace'];
const other = { id: 'two', name: 'Second' } as WorkspaceData['workspace'];
const makeIssue = (id: string, state: DisplayIssue['state'], parentId: string | null = null): DisplayIssue => ({
  id, state, parentId, titleSuffix: id, workspaceId: workspace.id, stage: null, savedState: null
} as DisplayIssue);
const makeRun = (issueId: string, kind: WorkspaceData['activeRuns'][number]['kind'] = 'worker', state: WorkspaceData['activeRuns'][number]['state'] = 'RUNNING') => ({
  id: `${issueId}/${kind}`, issueId, state, kind
} as WorkspaceData['activeRuns'][number]);
const makeEntry = (kind: InboxEntry['kind'], issueId: string, status: InboxEntry['status'] = 'WAITING'): InboxEntry => ({
  id: `${kind}/${issueId}`, workspaceId: workspace.id, issueId, kind, status, blocking: true,
  ...(kind === 'DEFECT_TRIAGE' ? { defect: { confirmable: true } } : {})
} as InboxEntry);
const root = makeIssue('root', 'IN_PROGRESS');
const child = makeIssue('work-child', 'NOT_STARTED', root.id);
const doneChild = makeIssue('done-child', 'DONE', root.id);
const abandonedChild = makeIssue('abandoned-child', 'ABANDONED', root.id);
const closed = makeIssue('closed', 'DONE');
const archivedChild = makeIssue('archived-child', 'DONE', closed.id);
const abandoned = makeIssue('abandoned', 'ABANDONED');
const leaf = makeIssue('leaf', 'NOT_STARTED');
const workspaceData = {
  workspace, issues: [root, doneChild, abandonedChild, child, closed, archivedChild, abandoned, leaf],
  activeRuns: [], designs: [], actors: [], profiles: []
} as unknown as WorkspaceData;
const snapshots = new Map([[workspace.id, workspaceData]]);
const labels = { allWorkspaces: 'All workspaces', done: 'Done' };
const entries = [makeEntry('DESIGN_REVIEW', root.id), makeEntry('AGENT_QUESTION', child.id),
  makeEntry('DEFECT_TRIAGE', archivedChild.id), makeEntry('JOIN_REQUEST', '')];
const inbox = { entries, summary: { attention: 4 }, workspaces: [] } as unknown as InboxData;
const issueRoute = (issueId: string): AppRoute => ({ dest: 'issue', workspaceId: workspace.id, issueId });
const folded = new Set(['done:one', 'done:two', 'req:closed']);
const build = (keys = folded) => buildWorkspaceTree([workspace, other], snapshots, inbox, keys, labels);

test('decision queue group headings use UI translations in both languages', () => {
  const decisions = readFileSync(new URL('../web/Decisions.tsx', import.meta.url), 'utf8');
  assert.match(decisions, /'needs-you': 'Decision inbox', accepted: 'Accepted', later: 'Later'/);
  assert.match(decisions, /className="ctx-h">\{t\(groupLabel\[group.group\]\)\}/);
  const labels = ['Decision inbox', 'Accepted', 'Later'];
  assert.deepEqual(labels.map(label => translate('en', label)), ['Needs you', 'Accepted', 'Later']);
  assert.deepEqual(labels.map(label => translate('zh-CN', label)), ['待我决策', '已接受', '以后再看']);
});

test('workspace-backed Settings sections wait for inventory before showing empty states', () => {
  const app = readFileSync(new URL('../web/App.tsx', import.meta.url), 'utf8');
  const views = readFileSync(new URL('../web/WorkspaceViews.tsx', import.meta.url), 'utf8');
  const settings = views.slice(views.indexOf('export function SettingsView'));
  assert.match(app, /<SettingsView[^>]*workspacesLoaded=\{workspacesLoaded\}/);
  assert.match(settings, /workspaceSection = \['workspace', 'checks', 'agents', 'runs'\]\.includes\(section\)/);
  assert.match(settings, /emptyWorkspaces = workspacesLoaded && workspaces\.length === 0/);
  assert.match(settings, /workspaceSection && !workspacesLoaded \? <p role="status">\{t\('Loading workspace'\)\}/);
  assert.match(settings, /section === 'workspace' && emptyWorkspaces \? <WorkspaceRegistration/);
  assert.match(settings, /workspaceSection && section !== 'workspace' && emptyWorkspaces \? <p[^>]*>\{t\('Create a workspace first\.'\)\}/);
});

test('workspace tree separates archived requirements, retains terminal tasks and rolls up attention', () => {
  const nodes = build();
  assert.deepEqual(nodes.map(node => node.tid), [
    'all', 'ws:one', 'iss:root', 'iss:work-child', 'iss:done-child', 'iss:abandoned-child', 'iss:leaf', 'done:one', 'ws:two'
  ]);
  const byTid = new Map(nodes.map(node => [node.tid, node]));
  assert.equal(byTid.get('ws:one')?.openReqCount, 2);
  assert.equal(byTid.get('ws:two')?.openReqCount, null);
  assert.equal(byTid.get('done:one')?.doneReqCount, 2);
  assert.equal(byTid.get('done:one')?.collapsedAttentionCount, 1);
  assert.equal(byTid.get('iss:root')?.attentionDot, true);
  assert.equal(byTid.get('iss:work-child')?.attentionDot, true);
  assert.deepEqual(byTid.get('iss:work-child')?.guides, [1, 2]);
  assert.equal(byTid.get('iss:leaf')?.foldKey, null);
  assert.equal(byTid.get('iss:work-child')?.foldKey, null);
  assert.equal(build(new Set([...folded, 'req:root'])).find(node => node.tid === 'iss:root')?.collapsedAttentionCount, 2);
  assert.equal(build(new Set(['root']))[0]?.collapsedAttentionCount, 4);
  assert.equal(build(new Set(['ws:one'])).find(node => node.tid === 'ws:one')?.collapsedAttentionCount, 4);
  assert.equal(hasWorkspaceAttentionDot(workspace.id, undefined, inbox), true);
  assert.equal(hasWorkspaceAttentionDot(other.id, { ...workspaceData, activeRuns: [makeRun(root.id, 'worker', 'UNCERTAIN')] }, null), true);
  assert.equal(hasWorkspaceAttentionDot(other.id, workspaceData, inbox), false);
  const source = readFileSync(new URL('../web/WorkspaceTree.tsx', import.meta.url), 'utf8');
  assert.match(source, /observe\(`done:\$\{workspace.id\}`, true\)/);
  assert.match(source, /issue.state !== 'IN_PROGRESS'/);
  assert.match(source, /node.kind === 'req' \? <span className="tsp"/);
  assert.match(source, /t-weak/);
  assert.match(source, /aria-current=\{active \? 'page'/);
});

test('tree selection falls back to visible ancestors and direct links open the archive path', () => {
  assert.equal(resolveVisibleTreeTid(build(), { dest: 'all' }, snapshots), 'all');
  assert.equal(resolveVisibleTreeTid(build(), { dest: 'workspace', workspaceId: 'one', mode: 'board' }, snapshots), 'ws:one');
  assert.equal(resolveVisibleTreeTid(build(), issueRoute(child.id), snapshots), 'iss:work-child');
  const collapsed = build(new Set([...folded, 'req:root']));
  const decisions: AppRoute = { dest: 'decisions', workspaceId: null, issueId: null, kind: null, entryId: null };
  assert.equal(resolveVisibleTreeTid(collapsed, decisions, snapshots, entries[1]), 'iss:root');
  assert.equal(resolveVisibleTreeTid(collapsed, decisions, snapshots, entries[2]), 'done:one');
  assert.equal(resolveVisibleTreeTid(collapsed, decisions, snapshots, entries[3]), 'ws:one');
  const visible = ensureVisibleInTree(new Set([...folded, 'root', 'ws:one']), issueRoute(archivedChild.id), snapshots);
  const archivedNodes = build(visible);
  assert.equal(resolveVisibleTreeTid(archivedNodes, issueRoute(archivedChild.id), snapshots), 'iss:archived-child');
  assert.equal(archivedNodes.find(node => node.tid === 'iss:abandoned')?.parentTid, 'done:one');
  assert.deepEqual(archivedNodes.find(node => node.tid === 'iss:archived-child')?.guides, [1, 2, 3]);
});

test('tree keyboard operations distinguish navigation, movement and folding', () => {
  const nodes = build();
  const at = (tid: string, key: string) => treeKeyAction(nodes, nodes.findIndex(node => node.tid === tid), key);
  assert.equal(at('all', 'ArrowRight')?.focus?.tid, 'ws:one');
  assert.equal(at('done:one', 'ArrowRight')?.toggle, 'done:one');
  assert.equal(at('iss:root', 'ArrowLeft')?.toggle, 'req:root');
  assert.equal(at('iss:work-child', 'ArrowLeft')?.focus?.tid, 'iss:root');
  assert.deepEqual(at('iss:root', 'ArrowDown')?.navigate, issueRoute(child.id));
  assert.equal(at('iss:work-child', 'ArrowUp')?.focus?.tid, 'iss:root');
  assert.equal(at('iss:work-child', 'Home')?.focus?.tid, 'all');
  assert.equal(at('iss:work-child', 'End')?.focus?.tid, 'ws:two');
  assert.deepEqual(at('iss:work-child', 'Enter')?.navigate, issueRoute(child.id));
  assert.equal(at('done:one', ' ')?.toggle, 'done:one');
});

function actions(issue: DisplayIssue, packet: Partial<IssueData> = {}, data: Partial<WorkspaceData> = {}, inboxEntries: InboxEntry[] = []) {
  return issueActionsForPacket({ issue, parent: null, runs: [], planning: null, readiness: { ready: false, blocking: [] }, ...packet } as IssueData,
    { ...workspaceData, ...data }, inboxEntries);
}

test('primary buttons bind exactly to the selected decision packet in each action class', () => {
  const labels = {
    DESIGN_REVIEW: 'Review the design', DELIVERY_ACCEPTANCE: 'Accept', SCOPE_DECISION: 'Decide the scope',
    RUN_RECONCILE: 'Check the run', CLOSURE_BLOCKED: 'Inspect completion', DEFECT_TRIAGE: 'See the report', AGENT_QUESTION: 'Answer'
  } as const;
  for (const kind of Object.keys(labels) as (keyof typeof labels)[]) {
    const entry = makeEntry(kind, root.id, kind === 'CLOSURE_BLOCKED' ? 'BLOCKED' : 'WAITING');
    assert.deepEqual(actions(root, {}, {}, [makeEntry('AGENT_QUESTION', child.id), entry]).primary, {
      entryId: entry.id, issueId: root.id, workspaceId: workspace.id, kind, labelKey: labels[kind]
    });
    assert.notEqual(translate('zh-CN', labels[kind]), labels[kind]);
  }
  assert.equal(actions(root, {}, {}, [makeEntry('CLOSURE_BLOCKED', root.id, 'READY_TO_COMPLETE')]).primary?.labelKey, 'Complete');
});

test('action visibility follows live execution, capacity, readiness, and each lifecycle state', () => {
  const work = (...args: Parameters<typeof actions>) => actions(...args).work.map(action => action.id);
  assert.equal(work(closed).includes('scope'), false);
  assert.equal(work(child, { parent: closed }).includes('scope'), false);
  assert.equal(work(child, { parent: root }, { activeRuns: [makeRun(child.id)] }).includes('scope'), false);
  assert.equal(work(child, { parent: root }, { activeRuns: [makeRun(root.id)] }).includes('scope'), false);
  assert.equal(work(root, {}, { activeRuns: [makeRun(child.id)] }).includes('scope'), false);
  assert.equal(work(root, {}, { activeRuns: [makeRun(root.id, 'consult')] }).includes('scope'), true);
  assert.equal(work(root).includes('create_task'), true);
  assert.equal(work(root, {}, { activeRuns: [makeRun(root.id)] }).includes('create_task'), false);
  assert.equal(work(root, {}, { issues: Array.from({ length: 100 }, (_, index) => makeIssue(`child-${index}`, 'NOT_STARTED', root.id)) }).includes('create_task'), false);
  assert.equal(work(child).includes('create_task'), false);
  assert.equal(work(closed).includes('create_task'), false);
  assert.equal(work(child).includes('assignment'), true);
  assert.equal(work(child).includes('dispatch'), false);
  const ready = { ready: true, blocking: [] };
  assert.equal(work(child, { readiness: ready }).includes('dispatch'), true);
  assert.equal(work(child, { readiness: ready }, { activeRuns: [makeRun(child.id)] }).includes('assignment'), false);
  const planning = { ready: true, children: { inScope: 2, done: 2 } } as IssueData['planning'];
  assert.equal(work(root, { planning, readiness: ready }).includes('dispatch'), true);
  assert.equal(work(root, { readiness: ready }).includes('dispatch'), false);
  for (const state of ['NOT_STARTED', 'IN_PROGRESS', 'LEAD_REVIEW', 'LEAD_REJECTED', 'QA_TEST', 'QA_REJECTED',
    'USER_ACCEPTANCE', 'USER_REJECTED', 'ON_HOLD', 'ABANDONED', 'DONE'] as const) {
    const issue = makeIssue('state', state);
    assert.equal(work(issue).includes('qa'), !['DONE', 'ABANDONED', 'ON_HOLD', 'USER_ACCEPTANCE'].includes(state), state);
    assert.equal(work(issue).includes('assignment'), state === 'NOT_STARTED' || state.endsWith('REJECTED'), state);
  }
  assert.equal(work({ ...child, state: 'LEAD_REVIEW', stage: 'FINAL' }).includes('qa'), false);
  assert.equal(work(child, {}, { activeRuns: [makeRun(child.id, 'qa')] }).includes('qa'), false);
  assert.deepEqual(actions(root).lifecycle.map(action => action.id), ['hold']);
  assert.deepEqual(actions(root, {}, { issues: [doneChild, abandonedChild] }).lifecycle.map(action => action.id), ['hold', 'abandon']);
  assert.deepEqual(actions(abandoned).more, []);
  const design = { status: 'DRAFT' } as IssueData['design'];
  const gitIssue = { ...root, state: 'QA_TEST', candidate: { snapshotId: 'snapshot' } } as DisplayIssue;
  const gitWorkspace = { ...workspace, commonDir: 'common', gitBindingId: 'binding' };
  assert.deepEqual(actions(gitIssue, { design, planning }, { workspace: gitWorkspace }).more.map(action => action.id),
    ['design', 'design_submit', 'decomposition', 'git', 'grants', 'plan']);
});

test('Done board partitions archived rows and the actor reflects attention, not just issue state', () => {
  const items = [closed, doneChild, archivedChild];
  const lookup = new Map(workspaceData.issues.map(issue => [issue.id, issue]));
  assert.deepEqual(partitionDoneColumn(items, lookup), { activeDone: [doneChild], archivedDone: [closed, archivedChild] });
  for (const kind of ['DESIGN_REVIEW', 'DELIVERY_ACCEPTANCE', 'SCOPE_DECISION', 'RUN_RECONCILE', 'DEFECT_TRIAGE', 'AGENT_QUESTION'] as const) {
    assert.deepEqual(whoActs(root, [], 'You', [makeEntry(kind, root.id)]), { name: 'You', isYou: true });
  }
  assert.deepEqual(whoActs(root, [], 'You', [makeEntry('CLOSURE_BLOCKED', root.id, 'BLOCKED')]), { name: 'PM', isYou: false });
  const source = readFileSync(new URL('../web/WorkspaceViews.tsx', import.meta.url), 'utf8');
  assert.match(source, /archiveOpen = showArchived \|\| Boolean\(filter.trim\(\)\)/);
});
