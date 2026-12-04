import type { Actor, GrantRequest, Issue } from './contracts.js';

export const grantRequestLifetimeMs = 7 * 24 * 3600_000;
export const requestedGrantLifetimeMs = 24 * 3600_000;
export type GrantRequestStatus = 'PENDING' | 'APPROVED' | 'REFUSED' | 'EXPIRED' | 'STALE';

export function grantRequestStatus(request: GrantRequest, issue: Issue, scopeHash: string, requester: Actor | null, now: number): GrantRequestStatus {
  if (request.state !== 'PENDING') return request.state;
  if (now >= Date.parse(request.expiresAt)) return 'EXPIRED';
  if (issue.state === 'DONE' || issue.state === 'ABANDONED' || request.scopeHash !== scopeHash || !requester || requester.disabledAt) return 'STALE';
  return 'PENDING';
}
