import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Workspace } from '../src/contracts.ts';
import type { DisplayIssue, InboxEntry } from '../web/api.ts';
import { parseLocation, poolRoute, routeUrl } from '../web/routes.ts';
import { boardColumns, boardTiles } from '../web/work-model.ts';

Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
after(() => Reflect.deleteProperty(globalThis, 'React'));
const { BrandMark } = await import('../web/Icons.tsx');
const { defaultSectionOpen, previewSnippet } = await import('../web/IssuePanel.tsx');

const workspace = { id: 'ws-1', name: 'Demo' } as Workspace;
const makeIssue = (id: string, state: DisplayIssue['state'], parentId: string | null = 'req-1'): DisplayIssue => ({
  id,
  workspaceId: workspace.id,
  key: `DEM-${id.toUpperCase()}`,
  parentId,
  titleSuffix: `Title ${id}`,
  state,
  stage: null,
  savedState: null,
  priority: 2,
  dependencies: []
} as DisplayIssue);

test('boardTiles computes counts, up to three previews, moreCount and waitingCount', () => {
  const req = makeIssue('req-1', 'IN_PROGRESS', null);
  const issues: DisplayIssue[] = [
    req,
    makeIssue('t1', 'NOT_STARTED'),
    makeIssue('t2', 'IN_PROGRESS'),
    makeIssue('t3', 'IN_PROGRESS'),
    makeIssue('t4', 'QA_REJECTED'),
    makeIssue('t5', 'IN_PROGRESS'),
    makeIssue('t6', 'LEAD_REVIEW'),
    makeIssue('t7', 'USER_ACCEPTANCE'),
    makeIssue('t8', 'DONE')
  ];
  const entries = [
    { issueId: 't2', kind: 'AGENT_QUESTION', blocking: true },
    { issueId: 't4', kind: 'DEFECT_TRIAGE', blocking: true, defect: { confirmable: true } },
    { issueId: 't7', kind: 'DELIVERY_ACCEPTANCE', blocking: true }
  ] as unknown as InboxEntry[];

  const { columns } = boardColumns(issues, '');
  const tiles = boardTiles(columns, entries);

  assert.deepEqual(
    tiles.map((tile) => [tile.id, tile.count, tile.preview.map((item) => item.id), tile.moreCount, tile.waitingCount]),
    [
      ['todo', 1, ['t1'], 0, 0],
      ['dev', 4, ['t2', 't3', 't4'], 1, 2],
      ['review', 1, ['t6'], 0, 0],
      ['qa', 0, [], 0, 0],
      ['acceptance', 1, ['t7'], 0, 1],
      ['done', 1, ['t8'], 0, 0]
    ]
  );

  const withoutEntries = boardTiles(columns);
  assert.deepEqual(withoutEntries.map((tile) => tile.waitingCount), [0, 0, 0, 0, 0, 0]);
});

test('board column route parameter round-trips in routes.ts', () => {
  const route = poolRoute('ws-1', 'board', undefined, 'dev');
  const url = routeUrl(route);
  assert.equal(url, '/?workspace=ws-1&mode=board&column=dev');
  const { pathname, search } = new URL(url, 'http://localhost');
  assert.deepEqual(parseLocation(pathname, search), { route, legacy: null });

  const inspectorRoute = poolRoute('ws-1', 'board', 'iss-9', 'qa');
  assert.equal(routeUrl(inspectorRoute), '/w/ws-1/issues/iss-9');
  assert.deepEqual(parseLocation('/w/ws-1/issues/iss-9', '', 'board', 'qa').route, inspectorRoute);

  assert.deepEqual(parseLocation('/', '?workspace=ws-1&mode=board&column=invalid').route, poolRoute('ws-1', 'board'));
});

test('collapsible overview section defaults open Requirement and non-empty Open problems only', () => {
  assert.equal(defaultSectionOpen('req', 0), true);
  assert.equal(defaultSectionOpen('prob', 0), false);
  assert.equal(defaultSectionOpen('prob', 2), true);
  assert.equal(defaultSectionOpen('des', 3), false);
  assert.equal(defaultSectionOpen('tasks', 3), false);
  assert.equal(defaultSectionOpen('crit', 3), false);
  assert.equal(defaultSectionOpen('deliv', 3), false);

  assert.equal(previewSnippet('  short   summary '), 'short summary');
  assert.equal(previewSnippet('a'.repeat(48)), 'a'.repeat(48));
  assert.equal(previewSnippet('a'.repeat(60)), `${'a'.repeat(48)}…`);
  assert.equal(previewSnippet('## Goal\n\n- **Fast** start with `npm ci`\n1. then build'), 'Goal Fast start with npm ci then build');
});

test('BrandMark renders distinct gradient ids and add-workspace submits bindRemote origin', () => {
  const twoMarks = renderToStaticMarkup(
    createElement('div', null, createElement(BrandMark, { size: 32 }), createElement(BrandMark, { size: 32 }))
  );
  const gradientIds = [...twoMarks.matchAll(/linearGradient id="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(gradientIds.length, 2);
  assert.notEqual(gradientIds[0], gradientIds[1]);

  const appSource = readFileSync(new URL('../web/App.tsx', import.meta.url), 'utf8');
  assert.match(appSource, /<BrandMark size=\{32\} \/>/);

  const htmlSource = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(htmlSource, /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg" \/>/);
  assert.match(readFileSync(new URL('../web/public/favicon.svg', import.meta.url), 'utf8'), /<linearGradient id="agm"/);
  assert.match(readFileSync(new URL('../src/http.ts', import.meta.url), 'utf8'), /path === '\/favicon\.svg'/);

  const viewsSource = readFileSync(new URL('../web/WorkspaceViews.tsx', import.meta.url), 'utf8');
  assert.match(viewsSource, /mutation<\{ workspace: Workspace \}>\('workspace_register',[\s\S]*?bindRemote:\s*'origin'/);
  assert.match(viewsSource, /className="btn sm addws5"/);
  assert.match(viewsSource, /boardData\.notOnBoard\.length/);
});
