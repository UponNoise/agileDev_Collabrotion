import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import React, { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Run, Workspace } from '../src/contracts.ts';
import type { DisplayIssue } from '../web/api.ts';
import type { InboxData } from '../web/Decisions.tsx';
import { poolRoute, routeUrl } from '../web/routes.ts';
import type { WorkData } from '../web/work-model.ts';

Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
after(() => Reflect.deleteProperty(globalThis, 'React'));
const { PreferencesProvider } = await import('../web/Preferences.tsx');
const { IssueTableRow, PoolView, RunsTable } = await import('../web/WorkspaceViews.tsx');

const studio = { id: 'studio', name: 'Studio' } as Workspace;
const docs = { id: 'docs', name: 'Docs' } as Workspace;
const makeIssue = (workspace: Workspace, id: string, titleSuffix: string, state: DisplayIssue['state'] = 'NOT_STARTED',
  parentId: string | null = null): DisplayIssue => ({
  workspaceId: workspace.id, id, titleSuffix, state, parentId, key: id.toUpperCase(), priority: 2, dependencies: []
} as DisplayIssue);
const requirement = makeIssue(studio, 'studio-1', 'Ship the studio');
const task = makeIssue(studio, 'studio-2', 'Write studio tests', 'IN_PROGRESS', requirement.id);
const docIssue = makeIssue(docs, 'docs-1', 'Publish the guide');
const workspaces = [studio, docs];
const workspacesById = new Map<string, WorkData>([
  [studio.id, { workspace: studio, issues: [requirement, task, makeIssue(studio, 'studio-3', 'Closed requirement', 'DONE')],
    actors: [], activeRuns: [], designs: [], profiles: [] } as unknown as WorkData],
  [docs.id, { workspace: docs, issues: [docIssue], actors: [], activeRuns: [], designs: [], profiles: [] } as unknown as WorkData]
]);
const inbox = { entries: [], workspaces: [{ workspaceId: studio.id, attention: 3 }] } as unknown as InboxData;

function render(child: ReactNode) {
  const globals = { document: { documentElement: { getBoundingClientRect: () => ({ width: 1440 }) } }, innerHeight: 900,
    localStorage: { getItem: () => '{"locale":"en"}' } };
  const original = Object.entries(globals).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    return [key, descriptor] as const;
  });
  try {
    return renderToStaticMarkup(createElement(PreferencesProvider, { children: child }));
  } finally {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

function renderPool(workspace: Workspace, issueId: string | null = null) {
  return render(createElement(PoolView, {
    workspaces, workspacesLoaded: true, workspacesById, data: workspacesById.get(workspace.id)!, workspaceId: workspace.id,
    mode: 'list', issueId, gitBindings: new Map(), inbox, entries: [], filter: '', online: true,
    onCreate() {}, onRegistered() {}, onFilter() {}, onNavigate() {}, inspector: 'Inspector content'
  }));
}

test('pool tabs show workspace counts and link to only the selected workspace list', () => {
  const html = renderPool(studio);
  assert.match(html, /role="tablist" aria-label="Workspaces"/);
  assert.match(html, /href="\/\?workspace=studio" aria-selected="true"[^>]*>.*?Studio<\/span><span class="wcnt"[^>]*>1<\/span><span class="wwait"[^>]*>3<\/span>/);
  assert.match(html, /href="\/\?workspace=docs" aria-selected="false"[^>]*>.*?Docs<\/span><span class="wcnt"[^>]*>1<\/span>/);
  assert.match(html, /Ship the studio/);
  assert.doesNotMatch(html, /Publish the guide|Inspector content/);
  const next = renderPool(docs);
  assert.match(next, /href="\/\?workspace=docs" aria-selected="true"/);
  assert.match(next, /Publish the guide/);
  assert.doesNotMatch(next, /Ship the studio/);
});

test('issue rows open the inspector from any plain cell without intercepting row controls', () => {
  const visited: string[] = [];
  let prevented = 0;
  const row = IssueTableRow({ children: null, onSelect: () => visited.push(routeUrl(poolRoute(studio.id, 'list', task.id))) });
  const click = (interactive: boolean, ctrlKey = false) => row.props.onClick({
    target: { closest: (selector: string) => interactive && selector.includes('button') }, ctrlKey,
    preventDefault: () => { prevented++; }
  });
  click(false);
  click(true);
  click(false, true);
  assert.deepEqual(visited, ['/w/studio/issues/studio-2']);
  assert.equal(prevented, 1);

  const html = renderPool(studio, task.id);
  assert.match(html, /<tr class="child selected">.*?href="\/w\/studio\/issues\/studio-2"[^>]*aria-current="true"/);
  assert.match(html, /<aside class="insp5" aria-label="Issue details">Inspector content<\/aside>/);
});

test('the Runs table identifies each workspace, links to its inspector, and keeps live run controls', () => {
  const timestamp = '2026-12-02T01:02:00Z';
  const runs = [
    { id: 'live', issueId: requirement.id, workspaceId: studio.id, state: 'RUNNING', kind: 'worker' },
    { id: 'lost', issueId: docIssue.id, workspaceId: docs.id, state: 'UNCERTAIN', kind: 'qa' }
  ].map(run => ({ ...run, createdAt: timestamp, startedAt: timestamp, harness: 'codex' } as Run));
  const html = render(createElement(RunsTable, {
    runs, workspaces, workspacesById, runId: 'lost', online: true, onSelectIssue() {}, onStop() {}
  }));
  for (const label of ['Issue', 'Workspace', 'Agent', 'Kind', 'Started', 'Result']) {
    assert.ok(html.includes(`<th scope="col">${label}</th>`), label);
  }
  assert.match(html, /href="\/w\/studio\/issues\/studio-1".*?<td>Studio<\/td>.*?>Stop<\/button>/);
  assert.match(html, /<tr class="selected">.*?href="\/w\/docs\/issues\/docs-1".*?<td>Docs<\/td>.*?>Check the run<\/button>/);
  const source = readFileSync(new URL('../web/WorkspaceViews.tsx', import.meta.url), 'utf8');
  assert.match(source, /mutation\('run_interrupt', \{\s*workspaceId: stopping.workspaceId,\s*runId: stopping.id,\s*expectedVersion: stopping.version,\s*\.\.\.formKey\(form\),\s*reason: String\(form.get\('reason'\)\)/);
});
