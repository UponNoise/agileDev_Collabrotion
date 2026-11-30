import { useEffect, useMemo, useRef, useState } from 'react';
import type { Workspace } from '../src/contracts';
import type { InboxEntry } from './api';
import type { InboxData } from './Decisions';
import { ProgressRing, StatusIcon, UiIcon, WorkspaceBadge } from './Icons';
import { useText } from './Preferences';
import { routeUrl } from './routes';
import type { AppRoute } from './routes';
import { buildWorkspaceTree, ensureVisibleInTree, resolveVisibleTreeTid, treeKeyAction } from './work-model';
import type { WorkData } from './work-model';

export function WorkspaceTree({ workspaces, data, inbox, route, selection, drawerOpen, onNavigate }: {
  workspaces: readonly Workspace[]; data: ReadonlyMap<string, WorkData>; inbox: InboxData | null;
  route: AppRoute; selection: InboxEntry | null; drawerOpen: boolean; onNavigate(route: AppRoute, keepDrawer?: boolean): void;
}) {
  const t = useText();
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const observed = useRef(new Set<string>());
  const [focused, setFocused] = useState<string | null>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const routeData = route.dest === 'issue' ? data.get(route.workspaceId) : undefined;
  const target = route.dest === 'issue' ? routeData?.issues.find(issue => issue.id === route.issueId) : undefined;
  const targetParent = target?.parentId ? routeData?.issues.find(issue => issue.id === target.parentId) : target;
  const targetState = targetParent?.state;
  const targetParentId = target?.parentId;

  useEffect(() => {
    const defaults: string[] = [];
    const observe = (key: string, closed: boolean) => {
      if (observed.current.has(key)) return;
      observed.current.add(key);
      if (closed) defaults.push(key);
    };
    for (const workspace of workspaces) {
      observe(`done:${workspace.id}`, true);
      for (const issue of data.get(workspace.id)?.issues ?? []) {
        if (!issue.parentId) observe(`req:${issue.id}`, issue.state !== 'IN_PROGRESS');
      }
    }
    if (defaults.length) setFolded(previous => new Set([...previous, ...defaults]));
  }, [data, workspaces]);

  const currentData = useRef(data);
  currentData.current = data;
  useEffect(() => {
    setFolded(previous => ensureVisibleInTree(previous, route, currentData.current));
  }, [route, targetParentId, targetState]);

  const nodes = useMemo(() => buildWorkspaceTree(workspaces, data, inbox, folded, {
    allWorkspaces: t('All workspaces'), done: t('Archived done')
  }), [workspaces, data, inbox, folded, t]);
  const selected = resolveVisibleTreeTid(nodes, route, data, selection);
  const tabStop = nodes.some(node => node.tid === focused) ? focused : selected ?? 'all';
  const focus = (tid: string) => {
    setFocused(tid);
    elements.current.get(tid)?.focus();
  };
  useEffect(() => {
    if (drawerOpen) elements.current.get(selected ?? 'all')?.focus();
  }, [drawerOpen]);

  const toggle = (key: string) => setFolded(previous => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return <div className="workspace-tree" role="tree" aria-label={t('Workspace tree')}>
    {nodes.map((node, index) => {
      const active = node.tid === selected && route.dest !== 'decisions';
      const Row = node.route ? 'a' : 'div';
      return <Row key={node.tid} ref={(element: HTMLElement | null) => {
        if (element) elements.current.set(node.tid, element);
        else elements.current.delete(node.tid);
      }} href={node.route ? routeUrl(node.route) : undefined} className={`tnode t-${node.kind}${node.tid === selected && !active ? ' t-weak' : ''}`}
      role="treeitem" aria-level={node.depth + 1} aria-current={active ? 'page' : undefined}
      aria-expanded={node.foldKey ? node.expanded : undefined} tabIndex={node.tid === tabStop ? 0 : -1}
      style={{ paddingLeft: 6 + node.depth * 12 }} onFocus={() => setFocused(node.tid)}
      onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (node.route) onNavigate(node.route);
        else if (node.foldKey) toggle(node.foldKey);
      }} onKeyDown={event => {
        const action = treeKeyAction(nodes, index, event.key);
        if (!action) return;
        event.preventDefault();
        if (action.toggle) toggle(action.toggle);
        if (action.focus) focus(action.focus.tid);
        if (action.navigate) onNavigate(action.navigate, event.key.startsWith('Arrow'));
      }}>
        {node.guides.map(guide => <span key={guide} className="tguide" style={{ left: 13 + guide * 12 }} aria-hidden="true" />)}
        {node.foldKey ? <span className="tchev" aria-hidden="true" onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          focus(node.tid);
          toggle(node.foldKey!);
        }}><UiIcon name={node.expanded ? 'chevd' : 'chev'} size={12} /></span> : node.kind === 'req' ? <span className="tsp" /> : null}
        {node.kind === 'root' ? <UiIcon name="layers" size={15} /> : node.kind === 'ws' ? <WorkspaceBadge name={node.label} attention={node.attentionDot} />
          : node.kind === 'done-group' ? <UiIcon name="archive" size={14} /> : node.progress?.total ? <ProgressRing {...node.progress} />
          : node.icon ? <StatusIcon kind={node.icon} progress={node.fraction} /> : null}
        <span className="cut">{node.label}</span>
        {node.collapsedAttentionCount > 0 ? <span className="you-cnt" aria-label={t('{count} in Needs you').replace('{count}', String(node.collapsedAttentionCount))}>{node.collapsedAttentionCount}</span>
          : node.attentionDot ? <>{node.kind !== 'ws' ? <span className="you-dot" aria-hidden="true" /> : null}<span className="sr-only">{t('Decision inbox')}</span></> : null}
        {node.openReqCount !== null || node.doneReqCount !== null ? <span className="tcnt">{node.openReqCount ?? node.doneReqCount}</span> : null}
      </Row>;
    })}
  </div>;
}
