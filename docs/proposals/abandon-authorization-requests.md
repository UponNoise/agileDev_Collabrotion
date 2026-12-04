# Abandon authorization requests

Status: requested by the owner on 2026-12-04 ("给主PM agent加上权限，在获取用户授权后可以选择放弃"). Built outside the hub as a fast iteration, like the round 5 and round 6 interface work. Acceptance: AC59.

## Problem and audience

Abandoning an issue needs a human or a human grant. Grants already exist: the owner can open an issue, choose More → Grant an agent and fill in the grantee, action, expiry and reason; the lead or PM then calls `issue_transition` with the `grantId`. An agent cannot ask for a grant, though. Revision R1 withdrew `approval_request`, so a PM that finds a duplicate can only send a message. The owner then abandons the issue or fills in the grant form, which is the same work. On 2026-12-04 five duplicates (ADC-0013 to ADC-0016, ADC-0018) were waiting on the owner for this reason; the owner then abandoned them by hand.

## Goals

- A logical PM or lead asks the owner to authorize abandoning one exact issue and gives a reason.
- The owner answers once in Needs you or on the issue page.
- Approval gives that agent a single-use abandon grant. The agent then decides whether to use it.

## Non-goals

- Other actions (hold, resume, reopen, complete). The request record carries an `action` field so that they can be added later.
- Batch approval, standing or role-wide authority, withdrawal by the agent, notifications.
- Changes to the abandon transition, to scope decisions for abandoned children, or to the existing grant form.

## Proposed behavior

1. `grant_request` (lead and PM, available over MCP) takes `workspaceId`, `issueId`, `expectedVersion`, `idempotencyKey`, `action: "abandon"` and a `reason` of up to 2,000 characters. It stores a pending request bound to the issue's authorization scope hash. The request expires after seven days. The issue and its version stay unchanged, and the event `grant_request` is recorded on the issue. The service refuses the request when:
   - the caller is a managed-run identity (`ROLE_DENIED`);
   - the issue is `DONE` or `ABANDONED` (`INVALID_TRANSITION`);
   - the issue has children that are not `DONE` or `ABANDONED` (`CHILD_DISPOSITION_REQUIRED`);
   - the caller already has a pending request for the same issue and action (`GRANT_REQUEST_PENDING`);
   - the caller already holds an available abandon grant for the issue (`GRANT_AVAILABLE`).
2. A pending request appears as a non-blocking `GRANT_REQUEST` card in Needs you, and the issue page's primary action opens it. The card shows the requester's name and role, the reason and the age. It also states the effect: approval lets that agent abandon the issue once within 24 hours. A request stops being pending, and its card disappears, when it expires, when its issue becomes terminal, when the issue's scope hash changes, or when its requester is disabled.
3. `grant_request_decide` (human only) takes `workspaceId`, `issueId`, `expectedVersion`, `idempotencyKey`, `requestId`, `expectedRequestVersion`, `decision: "APPROVE" | "REFUSE"` and an optional `note`.
   - `APPROVE` creates a grant exactly as `grant_create` does: the requester is the grantee, the action is abandon, the scope hash is the current one, `maxUses` is 1, the grant expires after 24 hours and its reason is the request's reason. It records `grant_create` and `grant_request_decide` and leaves the issue version unchanged, unlike `grant_create` from the grant form.
   - `REFUSE` issues no grant and records `grant_request_decide`.
   - A request that is no longer pending is refused with `GRANT_REQUEST_EXPIRED`, `GRANT_REQUEST_STALE` or `INVALID_TRANSITION`.
4. `grant_request_list` (human, lead and PM) lists the requests for one issue with status `PENDING`, `APPROVED` (with `grantId`), `REFUSED`, `EXPIRED` or `STALE`. Agents see only their own requests.
5. While the grant is available, the requester's issue brief offers `issue_transition` with `action: "abandon"` and the `grantId`. The transition itself is unchanged. The abandonment records the `grantId` and the grantor.

## Constraints

- Workflow rules stay in the service. The card only calls `grant_request_decide`.
- A request is not authority. Only the human decision creates a grant.
- The inbox entry derives from the stored request, as `JOIN_REQUEST` does. Agents still cannot create, dismiss or resolve inbox entries directly.

## Risks

- Request floods: each requester can have only one pending request per issue and action, and the card does not block anything.
- Stale authority: the grant is single-use, lasts 24 hours and is bound to the scope hash, so the existing `STALE`, `EXPIRED` and `EXHAUSTED` rules apply.

## Decisions

- Requesters are logical leads and PMs, the roles that can already hold grants. The card names who is asking.
- A grant lasts 24 hours and can be used once. A request lasts seven days.

## Acceptance

AC59 in [acceptance](../acceptance.md).
