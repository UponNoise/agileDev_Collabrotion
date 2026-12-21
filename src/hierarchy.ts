import type { Issue, State } from './contracts.js';
import type { Store } from './store.js';

/** Maximum allowed hierarchy depth (levels): 0 (root) -> 1 (module) -> 2 (feature) -> 3 (leaf). */
export const MAX_HIERARCHY_DEPTH = 4;

export function ancestors(store: Store, issue: Issue): Issue[] {
  const chain: Issue[] = [];
  const seen = new Set<string>([issue.id]);
  let current = issue;
  while (current.parentId) {
    if (seen.has(current.parentId)) break;
    seen.add(current.parentId);
    let parent: Issue;
    try {
      parent = store.get<Issue>('issue', current.parentId);
    } catch {
      break;
    }
    chain.push(parent);
    current = parent;
  }
  return chain;
}

export function rootIssue(store: Store, issue: Issue): Issue {
  const chain = ancestors(store, issue);
  return chain.length ? chain[chain.length - 1]! : issue;
}

export function issueDepth(store: Store, issue: Issue): number {
  return ancestors(store, issue).length;
}

export function descendants(store: Store, issue: Issue): Issue[] {
  const result: Issue[] = [];
  const seen = new Set<string>([issue.id]);
  const queue: string[] = [issue.id];
  while (queue.length) {
    const parentId = queue.shift()!;
    for (const child of store.issueChildren(issue.workspaceId, parentId)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      result.push(child);
      queue.push(child.id);
    }
  }
  return result;
}

export function effectivePriority(store: Store, issue: Issue): number {
  let best = issue.priority;
  for (const anc of ancestors(store, issue)) {
    if (anc.priority < best) best = anc.priority;
  }
  return best;
}

export function hasAncestorState(store: Store, issue: Issue, ...states: State[]): boolean {
  return ancestors(store, issue).some(anc => states.includes(anc.state));
}

export function ancestorHeldOrAbandoned(store: Store, issue: Issue): boolean {
  return hasAncestorState(store, issue, 'ON_HOLD', 'ABANDONED');
}
