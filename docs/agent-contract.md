# Agent and adapter contract 0.1

Status: historical P0 API design proposal (sections 1–6) plus accepted R2 specification (section 10). For the current implemented agent API, tool schemas, error shape, and role profiles, read [the agent guide](agent-guide.md) (authoritative source: `src/contracts.ts`, `src/agent-profiles.ts`, `src/issue-brief.ts`).

Implemented ADC-0009 subset. Lead and PM can call `agent_list` for scoped identities. Human sessions can decide with `join_request_decide` and disable with `agent_disable`. Local applicants use `POST /api/join` and `POST /api/join/poll`, then retire their own joined identity through `POST /api/join/retire`. The join and retire routes are outside the MCP catalog. New events carry a `channel` in event data. The per-boot stop token authorizes only the service stop route.

Implemented abandon-request subset, 2026-12-04. Lead and PM can call `grant_request` with `action: "abandon"` and `grant_request_list`. Human sessions decide with `grant_request_decide` from a `GRANT_REQUEST` card. Approval issues the requester a single-use abandon grant valid for 24 hours. The request is a stored record, like a join request, and the withdrawn `approval_request` stays withdrawn. See [the proposal](proposals/abandon-authorization-requests.md).

## 1. Tool design principles

- Return the smallest useful work packet, legal next actions, and precise blocker reasons.
- Require workspace/item scope; derive identity and authority from the authenticated connection.
- Keep human decisions outside the agent tool surface.
- Treat state changes as commands, not arbitrary patches to a status field.
- Require version preconditions and idempotency on every mutation.
- Support both structured results and an equivalent compact text projection for hosts that do not preserve structured output.
- Make long operations create observable run records and return promptly; never keep a tool call open for an entire development task.

Use server namespace `agiledev`; raw tool names below are illustrative stable API names. Host-visible prefixes vary by client. Advertise tools by role/scope where supported, but enforce permissions even if a host exposes every name.

## 2. Proposed tool inventory

> Historical P0 proposal. Do not use these snake_case names, `contract_version`, or `issue_get` `view=brief|full|history|evidence` inputs against the running service; the implemented API uses camelCase, `issue_get` `view: "summary" | "full"`, and `discussion` (`src/contracts.ts`, `src/workflow.ts`). See [the agent guide](agent-guide.md) for current tools.

| Tool | Purpose / main inputs | Role and constraints |
| --- | --- | --- |
| `workspace_resolve` | Resolve/select binding from trusted host context, advertised roots, or explicit validated path | No disk-wide scan; ambiguous results require selection; registration is idempotent |
| `issue_list` | Filter by workspace, parent, state, role, assignee, readiness; cursor + page size | Workspace-scoped; default 20 compact rows |
| `issue_get` | `workspace_id`, `issue_id`, `view=brief\|full\|history\|evidence`, optional cursor | Brief includes next actions; history/evidence paginated |
| `issue_create` | Workspace, optional parent, type, parent title or task suffix, draft description | Human/lead/PM; always `NOT_STARTED`; no implicit execution |
| `issue_update` | Allowed metadata fields or new draft content revision, expected version | No status/role/grant patch; material design/scope edits create a revision |
| `design_submit` | Requirement, exact draft revision, review summary | Lead; freezes review candidate and requests human decision |
| `plan_apply` | Requirement/design revision, task specs, criterion map, dependencies, assignments/dates, expected aggregate versions | PM/lead; validates whole plan atomically and creates unstarted tasks |
| `work_dispatch` | Ready issue, assignment, adapter/binding, budget policy, versions | PM/lead coordinator; durable queued run with its `base` record (optional input `start: "candidate" \| "workspace"`, default `"candidate"`), no duplicate on retry |
| `work_claim` | Issue/assignment, acknowledged scope/criteria revision, verified run binding, expected version | Service coordinator only (`claimReservedWork` in `src/workflow.ts`; `work_claim` has no agent role in `src/agent-profiles.ts`); the worker acts inside the managed run with its run token |
| `work_heartbeat` | Assignment/lease, current fence, expected lease version | Owning run; extends lease without taking another run's ownership |
| `work_submit` | Issue, round, scope/design revision, artifact manifest, criterion/self-check evidence, lease fence | Owning worker; transitions to initial lead review only |
| `review_submit` | Issue, stage, verdict, criterion results, report/evidence, current digest | Assigned lead or independent QA; stage-specific rules; no human impersonation |
| `issue_transition` | Action enum, reason/evidence references, expected version | Only legal lifecycle commands; hold/abandon/reopen/complete need human authority as specified |
| `approval_request` | Withdrawn by revision R1, 2026-11-09 | Pending human decisions derive from authoritative state; agents cannot create, dismiss, or resolve inbox entries |
| `run_get` | Run/dispatch ID, compact status/event cursor | Reports queued/running/uncertain and provider references truthfully |
| `run_interrupt` | Run ID, reason, expected version | Authorized coordinator; stop request is distinct from confirmed termination |
| `gap_list` | Workspace/parent, severity/category, cursor | Explains deterministic gaps with IDs and remediation |
| `iteration_list` / `iteration_get` | Workspace, state, cursor; or an iteration with its members and derived progress | Read within scope |
| `iteration_create` / `iteration_update` / `iteration_start` / `iteration_close` / `iteration_membership_set` | Iteration versions, complete source/destination membership revision/hash, all affected issue versions, adoption match-set hash, unfinished dispositions | Lead/PM; one atomic membership transaction; metadata does not stale artifact approvals or gate work; add/remove/transfer/adoption races reject without partial moves |
| `defect_list` / `defect_get` | Workspace, issue, state, severity, origin, cursor; or a defect | Read within the caller's existing scope |
| `defect_propose` | Target issue, severity, reproduction, expected/actual behavior, optional criteria | Any agent on an issue it can read; creates `PROPOSED` only, for human triage |

The user's 2026-11-11 clarification preserves proposal access to unstarted/unsealed readable issues. A pending proposal has null confirmed origin and an explicit issue-scope observation when no immutable artifact exists; it grants no defect-blocking authority. Human triage may reject or convert it to a linked `NOT_STARTED` requirement (`CONVERTED`). Confirmation requires valid current source context and immutable evidence, preserving the original observation; neither an agent nor a conversion creates QA, approval, or completion evidence.

The W2b proposal contract requires the current target issue version; list/get use existing workspace and issue read scope, including assignment restrictions, and do not write migration or mutation receipts. Human triage binds both defect and issue versions. `REJECT` records a reason; `NEW_REQUIREMENT` requires explicit title, description, and criteria and creates an unassigned top-level draft; `CONFIRM` requires explicit severity and an exact current delivery observation. Confirmation in `USER_ACCEPTANCE` is user-acceptance origin; confirmation on `DONE` is escaped origin and requires `REOPEN` or `DEFER`. A direct human escaped report requires the exact recorded closed delivery. Withdrawal binds the defect version and a reason and excludes QA origins. Rejection classification belongs to the same human delivery-rejection transaction; `DEFECT` requires 1–20 findings, `SCOPE_CHANGE` waits for a newer explicitly approved design, and `CLARIFICATION` records feedback without defects. These are service integration preconditions, not a claim that the helper-only checkpoint exposes public endpoints.

The common schema envelope contains `contract_version`, `workspace_id`, and for mutations `expected_version` plus `idempotency_key`. Multi-record commands list all relevant aggregate preconditions. Lease renewals use the lease version; other commands use the issue/plan version. Read-only queries do not require mutation keys.

Human web endpoints additionally support design decisions, acceptance decisions, grants/revocations, and explicit scope exclusion/reopen decisions. They are not registered as agent-callable tools. A future chat-human adapter must pass the same human attribution tests before forwarding those commands.

Accepted revision R1 adds human-only `inbox_list`, `decision_batch_accept`, defect reports/triage/withdrawal/waivers, and rejection classification; none is MCP-callable or grantable. Batch previews expose each full manifest/review/Git/defect packet and bind exact issue/candidate/digest/decision-set preconditions. A stale batch saves nothing; a valid batch atomically saves all acceptances even when some closures remain blocked. Accepted items remain visible/actionable until explicit authorized completion. Existing `delivery_complete` uses current saved acceptance/authority and all guards; no duplicate human approval is invented. Git/CI/verifier fact callbacks cannot invoke completion or create human decisions. Explicit service-authorized worker/lead/QA/human command transitions remain valid.

Implemented W2c subset: human-only `inbox_list`, `inbox_settings_get`, and versioned/idempotent `inbox_settings_update` derive the first five decision kinds and configure the workspace's 1-168-hour advisory aging threshold. They are absent from MCP and grants. `gap_list` may return scoped `HUMAN_DECISION_AGING` facts; this adds no agent inbox access. Read commands create no events or receipts. [The executable human inbox contract](local-development.md#human-decision-inbox) defines camelCase fields and unknown-age provenance. Defect-triage, batch, versioned defect-set, web, and desktop packages are not implemented by this subset.

Implemented W2a service subset: all seven `iteration_*` operations use the same authenticated Workflow/HTTP/MCP authority and mutation receipts. Human, lead and PM write; worker/QA reads are limited to existing assigned/parent context. `issue_update` and `plan_apply` accept optional `iterationId` and complete top-level `memberships` preconditions. Omitting `iterationId` preserves existing membership; explicit null selects backlog. Legacy labels remain read-only projections, and old writes fail with an `iterationId` hint, including MCP schema validation. The [executable iteration contract](local-development.md#iteration-planning) describes the runtime camelCase fields. This implements service behavior only; the iteration web views and independent AC40/P5 acceptance remain separate.


Implemented W2b register subset: `defect_propose`, `defect_list` and `defect_get` use existing authenticated issue scope. Proposals on unsealed readable issues remain nonblocking with null confirmed origin and an explicit issue-scope observation. Human-only reports, triage, withdrawal and required delivery-rejection classification are excluded from MCP/grants and denied to agents directly in the service. Exact observed versions and immutable delivery context guard confirmation, while scope-change admission waits for a later different approved design. The [executable defect contract](local-development.md#defect-register-service) defines camelCase payloads and migration behavior. Explicit verification, complete-set decision enforcement, MINOR waivers, batch and defect-triage inbox/UI are not implemented by this slice.

Implemented delegation refinement: `grant_list` returns this authenticated lead/PM's paginated issue-specific authority and status. Supply an available `grantId` to `issue_transition` or `delivery_complete`; the service rechecks grantee/action/scope/expiry/uses and all normal transition guards atomically. Human-only `grant_create` binds the displayed `authorizationScopeHash`, current issue version and, for completion, the exact candidate, digest and risk hash. `grant_revoke` checks both issue and grant versions. Neither command is exposed over MCP. See [the executable local contract](local-development.md#human-action-grants) for current camelCase fields and limits.

Implemented planning/integration refinement, 2026-11-07: `plan_apply` now atomically applies complete task scope, dependencies, optional assignments/forecasts, integration criteria, and overlap explanations at exact parent/child versions. `plan_get` defaults to paginated summary coverage, with explicit full/history expansion. A current ready plan gates new child admission; a planning revision is not a human design decision. `dependency_set` shares the aggregate-aware cycle and scope checks. Managed parent workers/QA use `integration_get` and bounded `artifact_read` to inspect accepted child provenance/content while producing/testing a separate assembled snapshot. Parent acceptance binds the child manifest and assembled artifact; it does not imply automatic merge. See [the executable contract](local-development.md#pm-decomposition-and-parent-integration). Reparenting, native-model parent scenarios, and full gap/token-budget acceptance remain outstanding.

Implemented scope refinement, 2026-11-07: human/lead/PM may expand paginated `scope_get` for exact child scope, current human decisions, and replacement bindings. Human-only `scope_decide` is absent from MCP. Exclude/replace/restore decisions invalidate affected parent planning/acceptance, preserve immutable history, and never remove approved criteria. Excluded children remain abandoned and cannot reopen through a lifecycle grant. Parent integration includes exact exclusion-decision references alongside accepted child artifacts. See [the human scope contract](local-development.md#human-delivery-scope).

Implemented execution refinement, 2026-11-09: claim/heartbeat/submission require the reserved run-scoped worker, exact assignment/harness/scope, and isolated directory. Logical workers ask PM to `work_dispatch`; the coordinator claims the `STARTING` run. Submission requires the actual provider session, and review requires a sealed artifact from a successful stopped producer. Old unbound work stays readable and explicitly blocked. Human-only `work_reconcile` is absent from MCP; it records exact stop confirmation/reason and fences/reset ownership while retaining history. Existing held or abandoned disposition is preserved. This does not attach arbitrary external processes or treat a queue intent as execution.

## 3. Representative payloads

> Historical P0 proposal. The service does not use `contract_version`, snake_case fields, or the `retryable` / `current_version` / `correlation_id` error envelope below. Current commands use camelCase and return errors as `{code, message, details, remedy}` (`src/issue-brief.ts`, `src/http.ts`, `src/mcp.ts`); see [the agent guide](agent-guide.md).

Illustrative brief response:

```json
{
  "contract_version": "0.1",
  "workspace_id": "workspace-uuid",
  "issue": {
    "id": "issue-uuid",
    "key": "ADC-0012",
    "title": "Agent workflow——[Feature] Workspace: bind active project -> prevent cross-project writes",
    "version": 7,
    "state": "NOT_STARTED",
    "parent_id": "requirement-uuid",
    "design_revision": "design-r3",
    "scope_revision": "scope-r2",
    "assignee": null
  },
  "readiness": {
    "ready": false,
    "blocking": [{"code": "ASSIGNEE_REQUIRED", "field": "assignee"}],
    "advisory": [{"code": "SCHEDULE_UNSET", "field": "planned_start"}]
  },
  "next_actions": ["plan_apply"],
  "url": "http://127.0.0.1:PORT/w/workspace-uuid/issues/issue-uuid"
}
```

Illustrative submission command:

```json
{
  "contract_version": "0.1",
  "workspace_id": "workspace-uuid",
  "issue_id": "issue-uuid",
  "expected_version": 12,
  "idempotency_key": "dispatch-uuid/round-1/submission-1",
  "lease_id": "lease-uuid",
  "fence": 4,
  "design_revision": "design-r3",
  "scope_revision": "scope-r2",
  "artifact_manifest_id": "artifact-uuid",
  "criterion_results": [
    {"criterion_id": "REQ-AC-01", "result": "PASS", "evidence_ids": ["test-uuid"]}
  ],
  "summary": "Implemented explicit workspace binding; ambiguous roots require selection."
}
```

Evidence IDs must already exist through authenticated run ingestion or validated submission attachments. IDs in these examples are placeholders; production IDs are real opaque UUIDs. `PASS` here is worker self-check evidence, not independent QA.

Illustrative failure:

```json
{
  "ok": false,
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "Issue changed after the supplied version.",
    "retryable": false,
    "current_version": 13,
    "next_action": "Reload the brief and reconcile before submitting."
  },
  "correlation_id": "command-uuid"
}
```

An MCP error uses the protocol's supported error/result form and a concise equivalent text message. No business failure returns a misleading success sentence. Protocol-specific response details are finalized against the selected SDKs in P1.

## 4. Errors and retries

> Historical P0 proposal. Proposed codes `WORKSPACE_AMBIGUOUS`, `LEASE_CONFLICT`, `GIT_VERIFICATION_UNAVAILABLE`, `CAPACITY_REACHED`, `BUDGET_REACHED`, and `STORE_BUSY` do not exist in the source. See [the agent guide](agent-guide.md#10-frequent-refusals) and `src/issue-brief.ts` for active error codes and remedies.

| Code | Meaning / recovery |
| --- | --- |
| `WORKSPACE_UNRESOLVED` / `WORKSPACE_AMBIGUOUS` | Bind/select a validated root; do not guess |
| `SCOPE_DENIED` / `ROLE_DENIED` | Wrong credential/scope; request authorized reassignment, not a caller-specified role change |
| `VERSION_CONFLICT` | Reload and reconcile; do not blindly apply stale state |
| `IDEMPOTENCY_CONFLICT` | Same key, different payload; correct the command and use a new key |
| `DESIGN_APPROVAL_REQUIRED` / `APPROVAL_STALE` | Request approval of the exact current revision/digest |
| `NOT_READY` / `DEPENDENCY_BLOCKED` / `DEPENDENCY_CYCLE` | Return criterion/issue blockers and legal next action |
| `LEASE_CONFLICT` / `LEASE_EXPIRED` / `STALE_FENCE` | Stop advancing work; reconcile with the coordinator |
| `REVIEW_INDEPENDENCE_REQUIRED` | Fresh QA session/run/credential required |
| `EVIDENCE_MISSING` / `EVIDENCE_STALE` | Attach or rerun evidence for the current artifact |
| `GIT_VERIFICATION_UNAVAILABLE` | Keep acceptance pending closure; retry verification when available |
| `CLOSURE_BLOCKED` | Named workflow/child/evidence guard failed; never force-close |
| `CAPABILITY_UNSUPPORTED` / `UNSUPPORTED_PROVIDER` | Disclose adapter limitation; no silent substitute |
| `RUN_UNCERTAIN` | Reconcile old execution before redispatch |
| `CAPACITY_REACHED` / `BUDGET_REACHED` | Queue or request policy change; do not spawn outside the limit |
| `STORE_BUSY` / `SERVICE_UNAVAILABLE` | Bounded retry with same idempotency key and current preconditions |

An exact replay returns its original committed result even if the current issue is newer; return the committed version and an explicit `replayed` indicator so callers know whether a fresh read is needed. Receipts persist for the life of the installation in MVP.

## 5. Work packet and handoff format

Every assignment packet includes:

| Field group | Required content |
| --- | --- |
| Identity | Workspace/item key and URL, parent, role, assignment/run IDs, current versions |
| Scope | Approved design and task revision, owned behavior/files or component, explicit exclusions |
| Acceptance | Criterion IDs, expected behavior, required evidence class, relevant integration checks |
| Dependencies | Blocking issue states, inputs/outputs, interfaces agreed with parallel workers |
| Execution | Validated root/worktree, base commit/artifact, adapter, allowed tools/permissions, lease procedure |
| Constraints | Concurrent-work/budget limits, no independent QA self-pass, no human decision impersonation |
| Completion | Submission schema, artifact/Git evidence, tests, known gaps, next reviewer |

The brief contains references and a compact summary; agents fetch the necessary design/evidence sections on demand. Do not copy the whole project history into every child prompt.

Revision R1 additions: iteration name/end/goal are advisory packet context. QA packets freeze a versioned required defect-set reference, count/hash and paginated complete IDs/versions for every OPEN or stale-WAIVED defect. Reports bind that set and answer each member; accepted reports record their input and resulting sets after own authorized findings/fixes. Human/waiver/batch previews bind the complete confirmed decision set as an additional precondition alongside the existing artifact digest. Relevant concurrent mutations stale affected current evidence, not historical digest identities. Own authorized result sets avoid self-staling. Compact packets/expansion retain the NF05 budget.

Handoff must state implemented behavior, criteria covered, evidence references, final artifact snapshot, known limitations, and anything still blocked. A narrative such as `finished, all good` is not sufficient.

## 6. Role playbooks

**Product lead:** resolve workspace; discuss the requirement; create parent draft(s); write measurable design and non-goals; request human approval. After implementation, review the actual snapshot twice at the specified stages and present the final evidence to the user. The product role remains accountable for gaps even when PM handles dispatch.

**PM:** read the approved or draft revision; propose small tasks with valid names and criterion coverage; declare dependencies and shared interfaces; leave assignment/dates empty when intentionally deferred. Apply a reviewed plan, choose compatible execution adapters, and dispatch only ready work. Reconcile failures and reassign with history. Do not declare new approved scope or use deadline pressure to skip gates. Plan optional iterations and close each with an explicit disposition for every unfinished member; an end date never justifies skipping a gate.

**Worker:** fetch the exact work packet, confirm scope, claim atomically, and work only in its assigned execution directory. Renew ownership, run meaningful self-checks, publish immutable evidence, and submit for initial lead review. On rejection read the failed criteria, implement a new round, and resubmit through the full path.

**QA:** start from a fresh assigned context and approved criteria. Independently inspect and test the candidate, including boundary/negative paths where relevant; record pass/fail/blocked/not-run and reproducible defects. Report tool/environment limitations honestly. Do not change implementation under the QA identity; fixes return to the worker. Give every listed defect an explicit result; never infer that a defect is fixed from unrelated passing checks.

**Coordinator:** persist dispatch before spawn; attach actual provider IDs; bridge permissions/user-input requests to the human; handle heartbeats/events and interruption. A provider's successful turn is not a successful product acceptance.

## 7. Adapter capability matrix and release status

For Antigravity managed MCP isolation, see ADC-0011.

The matrix below records the original plugin-first proposal. The user's 2026-11-09 accepted delivery amendment replaces mandatory native plugin packages and embedded harness views with a primary desktop application plus verified MCP access from all three harnesses and browser fallback. Native plugins/views are optional shortcuts. Other required capability rows remain mandatory and require current evidence. On 2026-12-07 the owner went further (D34–D36, [harness automation](proposals/harness-automation.md) 3.8): no harness gets an AgileDev plugin, skill, sub-agent, hook or role rule, each harness has one `agiledev` MCP entry, the service serves every contract, and the service starts every role.

| Capability | Codex local | Claude Code | DSH | Antigravity (`agy`) |
| --- | --- | --- | --- | --- |
| MCP common tools and text fallback | Required | Required | Required | unconfirmed until verify-agy |
| Validated active workspace binding | Required; explicit selection fallback | Required; explicit selection fallback | Required; explicit selection fallback | unconfirmed until verify-agy |
| Same workspace visible from another entry | Required | Required | Required | unconfirmed until verify-agy |
| Scoped worker/QA identity | Required | Required | Required | unconfirmed until verify-agy |
| Owner's other MCP servers excluded from managed runs | `--ignore-user-config`, with `windows.sandbox="elevated"` on Windows | `--strict-mcp-config` | Disable top-level client rows identified by `--dump-config` | Private `agy-home` (`USERPROFILE`/`HOME`) + fail-closed `<cwd>/.agents/mcp_config.json` check; loaded servers unconfirmed until verify-agy |
| Native plugin package and installation | Not used (D34): one `agiledev` MCP entry | Not used (D34): one `agiledev` MCP entry | Not used (D34): one `agiledev` MCP entry | Not used (D34): one `agiledev` MCP entry |
| Browser dashboard and approval link | Required | Required | Required | Required |
| Embedded overview/review view | P1 surface probe; P5 result required | P1 surface probe; browser baseline | P1 surface probe; P5 result required | Out of scope (ADC-0011) |
| Native or managed dispatch/start/observe/interrupt | Required | Required | Required | Gated by `HARNESS_NOT_VERIFIED`; unconfirmed until verify-agy |
| Owner-installed dependencies in managed worker and QA roots | Optional local node_modules link | Optional local node_modules link | Optional local node_modules link | Optional local node_modules link |
| Managed model settings | Newest cached Sol with high effort; optional owner overrides; inherit when no Sol is available | Harness default or optional owner model; report session model when available | DeepSeek Flash/max by default; selected Gemini Hydrogen/high with Google overlay; optional owner overrides in SDK and headless | `gemini-4-hydrogen-high` (worker), `gemini-4-neon-high` (QA/consult); `AGILEDEV_AGY_{WORKER,QA,CONSULT}_MODEL` overrides; effort from slug suffix |
| Reconcile after unknown execution | Required or explicit operator recovery | Required or explicit operator recovery | Required or explicit operator recovery | Required or explicit operator recovery |
| Resume same provider session | Optional, capability-reported | Optional, capability-reported | Provider-specific, capability-reported | Out of scope (ADC-0011) |
| Reconnect to an owner-started daemon across Windows launch contexts | Shared data directory or explicit endpoint | Shared data directory or explicit endpoint; verify packaged launch contexts separately | Shared data directory or explicit endpoint | unconfirmed until verify-agy |

The user requirement for a plugin with a visual interface is met by a native entry opening the shared web experience plus verified embedded views where the host supports them. D10 must be accepted if browser fallback is necessary on a target the user expects to be fully embedded.

Do not equate Codex local clients with every hosted Codex surface, or Claude Code with Claude Desktop/web. A release lists exact tested host versions, OS, transports, UI mode, execution mode, and limitations. No marketplace approval or public directory publication is assumed.

The AC29/AC38 host drill must use the same owner service from both launch contexts. A packaged Windows process can see a different version of AppData. Set a shared private directory explicitly or use the owner's loopback endpoint with an agent credential. The controlled EXDEV metadata test covers publication and reconnect in one filesystem view. Cross-context discovery from Claude Desktop and a Claude Code bridge launched by it requires separate evidence. See [local development](local-development.md) for connection details.

## 8. Host integration plans

Amended by D34–D36 (2026-12-07): every host connects through one `agiledev` MCP entry and carries no AgileDev plugin, skill, bundle, sub-agent, hook or role instruction. Where the text below differs, D34–D36 govern.

**Codex:** connect through one `agiledev` MCP entry, a local stdio process into the same daemon. For managed execution, use the documented App Server lifecycle and generated version-pinned schemas. Treat under-development plugin installation APIs and surface-specific hooks as optional, not foundations of workflow integrity.

**Claude Code:** connect through one `agiledev` MCP entry. Managed runs use `--strict-mcp-config` with a per-run entry. Test worktree base selection and scope inheritance rather than assuming the parent's current HEAD is used. Do not alter global permission modes to make the adapter pass.

**DSH:** connect through one `agiledev` MCP client entry in a profile patch; no bundle and no visual entry. Use the SDK for managed execution with explicit cwd and recorded provider behavior. Do not edit DSH internal persisted sessions or assume external children are continuable.

**Antigravity:** connect through one `agiledev` entry in its MCP configuration. Managed runs use a private home (ADC-0011).

**Contracts:** role playbooks, tool contracts and usage come from the service: MCP instructions, `guide_get` and managed-run prompts (D35). Hosts carry none of them. Each host's entry is generated by `agiledev connection` or written by `agiledev connect`. Do not copy credentials between hosts.

**Shared sessions (D34, 2026-12-12)**. A shared entry advertises `session_open`, `session_describe`, `session_call` and `session_close`. Pair through [the local CLI](local-development.md#connect-the-same-store-from-different-harnesses). Each handle selects a single agent on that bridge. Use the returned operation list and playbook for that identity. Never put handles or pairing codes in project records. Dedicated run connections still advertise their own role profiles directly.

## 9. Operating modes and degradation

Every role runs in managed mode: the service launches scoped harness runs through adapters (D36). Native mode, where a lead or PM delegates through the host's own sub-agents, is not used. Managed runs must satisfy ownership, independent QA, human gates and audit requirements.

If a host cannot safely propagate credentials or manage subagents, it may use the common issue tools in a disclosed tool-only mode. That is useful interim access, but does not satisfy P5 automatic multi-agent acceptance. Explicit user-approved scope changes are required before downgrading a mandatory target.

Limited delegation depth does not force PM → worker nesting inside the host. PM can write dispatch intents and a root coordinator can create sibling worker/QA sessions. Record the logical PM assignment separately from provider parent-child relationships.

## 10. Revision R2: role profiles, briefs, and messages

Status: accepted by the user on 2026-11-14 with D17–D24. Role profiles (`src/agent-profiles.ts`), compact briefs and remedies (`src/issue-brief.ts`), scoped issue messages (`src/messages.ts`), and fresh consult runs (`src/consult.ts`) are implemented; see [the agent guide](agent-guide.md) for current usage. B27 and B28 (the decision and workspace UI slices) are in progress—service projections (ADC-0002) and the web decision model (ADC-0003) are merged, while the remaining Decisions and Workspace UI tasks and `resume`/`queue` consult modes remain planned. Details and the clarifications from the independent review are in [revision R2](proposals/r2-surfaces-coordination-scope.md) §13. Where this section differs from sections 1–9, this section governs; `decision_batch_accept` is withdrawn. `defect_propose`, `defect_list` and `defect_get` are in every profile.

`tools/list` for a credential contains only its role's profile: operations the service can authorize for that role, and no human-only operation. The service still enforces every permission. One shared definition feeds the listing, the authorization tests and the generated reference.

| Role | Initial profile |
| --- | --- |
| Worker | `issue_get`, `design_get`, `work_heartbeat`, `work_submit`, `integration_get`, `artifact_read`, `evidence_get`, message tools |
| QA | `issue_get`, `design_get`, `check_profile_list`, `qa_check_run`, `qa_check_get`, `qa_report_submit`, `integration_get`, `artifact_read`, `evidence_get`, message tools |
| PM | Planning, dependency, assignment, QA configuration, dispatch, run, iteration, Git evidence, completion and read operations; message tools |
| Lead | The PM profile plus `design_set`, `design_submit`, `review_submit` |
| Consult run | Scoped reads and exactly one `message_send` reply to the originating question's sender. The service denies other sends and preserves exact idempotent replay. |

Every operation states its purpose, preconditions, effect and common rejections. Every input property states what it is and where its value comes from. The MCP `instructions` are the role's playbook.

| Tool or field | Purpose / main inputs | Role and constraints |
| --- | --- | --- |
| `issue_get` additions | `view` (`summary` or `full`), `status`, `blockers[{code, message, subjects, remedy}]`, `nextActions[{operation, args}]` or `waitingOn`, `design{id, status, hash, bytes, decision}`, `lastRejection`, `discussion{visibleCount, pendingCount, questions}` | Within the NF05 budget; `nextActions` entries are objects |
| `design_get` | Issue; returns design content, criteria, requirement scope, status, and decision history with reasons | Read within the caller's issue scope; workers and QA for their own issue and its parent |
| `evidence_get` additions | Design-decision and delivery-decision records | Same scope as today |
| `message_send` | Issue, recipient (role, actor or owner), kind, body, optional `replyTo`, optional wake request, idempotency key | Any agent with scope on the issue; a worker–QA pair on one issue is rejected; `replyTo` must be visible to the sender; returns the delivery state |
| `message_list` | Issue, cursor, page size | Only messages visible to the caller: those it sent or received, plus every message on the issue for the owner, lead and PM; no read receipts |
| `message_wait` | `workspaceId`, `issueId`, `questionId`, `timeoutMs` (0–50000 ms, default 30000) | Bounded long-poll for a reply to a question sent by the caller |

Rejections return `{code, message, details, remedy}`. Authorization is checked before preconditions. Messages carry no authority. An agent cannot create, dismiss or resolve an inbox entry; the only entry a message produces is the owner-question entry derived from an unanswered message to the owner.
