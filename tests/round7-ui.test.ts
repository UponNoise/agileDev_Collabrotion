import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import React, { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Workspace } from '../src/contracts.ts';
import type { DisplayIssue, WorkspaceData } from '../web/api.ts';
import { translate } from '../web/locales.ts';

Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
after(() => Reflect.deleteProperty(globalThis, 'React'));
const { PreferencesProvider } = await import('../web/Preferences.tsx');
const { IssueForm } = await import('../web/IssueForms.tsx');
const { RequirementContent, RequirementEditButton } = await import('../web/RequirementContent.tsx');

function render(locale: 'en' | 'zh-CN', child: ReactNode) {
  const globals = {
    document: { documentElement: { getBoundingClientRect: () => ({ width: 1440 }) } },
    innerHeight: 900,
    localStorage: { getItem: () => JSON.stringify({ locale }) }
  };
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

const workspace = { id: 'ws-1', name: 'Demo', keyPrefix: 'DEM' } as Workspace;
const parentIssue: DisplayIssue = {
  id: 'req-1',
  workspaceId: workspace.id,
  key: 'DEM-1',
  parentId: null,
  title: '导航改版',
  titleSuffix: '导航改版',
  description: 'Keep top navigation concise and clear.',
  criteria: ['AC1'],
  state: 'NOT_STARTED',
  stage: null,
  savedState: null,
  version: 1,
  priority: 2,
  dependencies: []
} as unknown as DisplayIssue;

test('locales use 子需求 and 父需求 instead of 子单 or 父单', () => {
  const localesSource = readFileSync(new URL('../web/locales.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(localesSource, /子单|父单/);

  const expected: [string, string][] = [
    ['New task', '添加子需求'],
    ['Requirement description', '需求内容'],
    ['Requirement content', '需求内容'],
    ['Task name', '子需求名称'],
    ['Tasks', '子需求'],
    ['{done} of {total} tasks done', '{done}/{total} 个子需求完成'],
    ['{done} of {total} tasks done, {n} waiting for you', '{done}/{total} 个子需求完成，{n} 件事等你'],
    [
      'No tasks yet. Plan tasks after design approval or add a new task directly.',
      '还没有子需求。批准设计后可拆解，或直接添加子需求。'
    ],
    ['Design approved; {pm} plans the tasks next', '设计已批准，等 {pm} 拆解子需求'],
    ['Some criteria overlap; {pm} explains why', '有标准重复分给了子需求，等 {pm} 说明'],
    ['Waiting for {pm} to plan the tasks', '等 {pm} 拆解子需求'],
    ['The design or tasks changed; {pm} updates the plan', '设计或子需求变了，等 {pm} 更新拆解'],
    ['Add', '添加'],
    [
      'The content changed while you were editing. Copy your text, cancel, and open the editor again.',
      '需求内容在你编辑时被改过。请先复制你的修改，取消后重新打开编辑器。'
    ]
  ];
  for (const [key, chinese] of expected) {
    assert.equal(translate('zh-CN', key), chinese, key);
  }
});

test('add sub-requirement dialog renders parent prefix and suffix input without old placeholder or notice', () => {
  const workspaceData = {
    workspace,
    issues: [parentIssue],
    actors: [],
    activeRuns: [],
    designs: [],
    profiles: [],
    connections: [],
    cursor: 1,
    total: 1,
    nextOffset: null,
    statusCounts: {}
  } as unknown as WorkspaceData;

  const html = render(
    'zh-CN',
    createElement(IssueForm, {
      dialog: { id: 'd-1', kind: 'create', parent: parentIssue },
      workspace: workspaceData,
      workspaces: [workspace],
      onClose() {},
      onSaved() {},
      onReload() {}
    })
  );

  assert.match(
    html,
    /<span class="prefix" title="导航改版——"><span class="prefix-title">导航改版<\/span><span class="prefix-sep">——<\/span><\/span>/
  );
  assert.match(html, /<input[^>]*name="title"/);
  assert.doesNotMatch(html, /\[Feature\] Area: action -&gt; outcome|\[Feature\] Area: action -> outcome/);
  assert.doesNotMatch(html, /New issues start as Not started|新需求默认“未开始”/);
});

test('RequirementContent renders view and edit modes and RequirementEditButton renders 编辑 in Chinese', () => {
  const viewHtml = render(
    'en',
    createElement(RequirementContent, {
      issue: parentIssue,
      editing: false,
      online: true,
      onEditingChange() {},
      onSaved() {}
    })
  );
  assert.match(viewHtml, /Keep top navigation concise and clear\./);
  assert.doesNotMatch(viewHtml, /<textarea/);

  const editHtml = render(
    'en',
    createElement(RequirementContent, {
      issue: parentIssue,
      editing: true,
      online: true,
      onEditingChange() {},
      onSaved() {}
    })
  );
  assert.match(editHtml, /<textarea[^>]*>Keep top navigation concise and clear\.<\/textarea>/);
  assert.match(editHtml, />Save<\/button>/);
  assert.match(editHtml, />Cancel<\/button>/);

  const editButtonHtml = render(
    'zh-CN',
    createElement(RequirementEditButton, {
      online: true,
      onEdit() {}
    })
  );
  assert.match(editButtonHtml, />编辑<\/button>/);

  const requirementContentSource = readFileSync(new URL('../web/RequirementContent.tsx', import.meta.url), 'utf8');
  assert.match(requirementContentSource, /if \(issue\.description !== base\)[\s\S]*?await mutation\('issue_update'/);
});
