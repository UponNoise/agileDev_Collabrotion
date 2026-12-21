import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DisplayIssue, InboxEntry, IssueData, WorkspaceData } from '../web/api.ts';
import { translate } from '../web/locales.ts';
import { boardColumns, issueActionsForPacket, whoActs } from '../web/work-model.ts';

const workspace = { id: 'one', name: 'First' } as WorkspaceData['workspace'];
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
  assert.match(settings, /workspaceSection = \['workspace', 'checks'\]\.includes\(section\)/);
  assert.doesNotMatch(settings, /section === 'runs'/);
  assert.match(settings, /emptyWorkspaces = workspacesLoaded && workspaces\.length === 0/);
  assert.match(settings, /workspaceSection && !workspacesLoaded \? <p role="status">\{t\('Loading workspace'\)\}/);
  assert.match(settings, /section === 'workspace' && emptyWorkspaces \? <WorkspaceRegistration/);
  assert.match(settings, /workspaceSection && section !== 'workspace' && emptyWorkspaces \? <p[^>]*>\{t\('Create a workspace first\.'\)\}/);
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
  assert.equal(work(child).includes('create_task'), true);
  const grandChild = makeIssue('grand-child', 'NOT_STARTED', child.id);
  const deepLeaf = makeIssue('deep-leaf', 'NOT_STARTED', grandChild.id);
  assert.equal(work(deepLeaf, {}, { issues: [root, child, grandChild, deepLeaf] }).includes('create_task'), false);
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

test('the Done tile keeps archived rows and the actor reflects attention, not just issue state', () => {
  const done = boardColumns([root, doneChild, closed, archivedChild], '').columns.find(column => column.id === 'done');
  assert.deepEqual(done?.items.map(item => item.id), [doneChild.id, archivedChild.id]);
  for (const kind of ['DESIGN_REVIEW', 'DELIVERY_ACCEPTANCE', 'SCOPE_DECISION', 'RUN_RECONCILE', 'DEFECT_TRIAGE', 'AGENT_QUESTION'] as const) {
    assert.deepEqual(whoActs(root, [], 'You', [makeEntry(kind, root.id)]), { name: 'You', isYou: true });
  }
  assert.deepEqual(whoActs(root, [], 'You', [makeEntry('CLOSURE_BLOCKED', root.id, 'BLOCKED')]), { name: 'PM', isYou: false });
  const source = readFileSync(new URL('../web/WorkspaceViews.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /showArchived|arch-toggle/);
});
