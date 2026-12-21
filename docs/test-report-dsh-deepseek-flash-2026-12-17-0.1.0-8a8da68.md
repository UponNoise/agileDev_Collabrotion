# Independent audit and test report — AgileDev 0.1.0 (8a8da68)

| Field | Value |
| --- | --- |
| Tester | DSH root agent · DeepSeek Flash (`deepseek-official/deepseek-flash`, high thinking) |
| Test date | 2026-12-17 (Asia/Taipei) |
| Target version | package `0.1.0`; git commit `8a8da68` (`main` == `origin/main`, merge of PR #65) |
| Environment | Windows, Node `v24.22.1`, npm `11.19.1`, git bash/pwsh 7; existing hub data at `D:\Git\agiledev-hub\data` inspected read-only |
| Workspace | `D:\Git\agileDev_Collabrotion` |
| Deliverables | this report; reference prototype [`prototype/audit-2026-12-17-minimal-automation.html`](../prototype/audit-2026-12-17-minimal-automation.html) |
| Changes made to repository | only this report and the prototype above (no source or test edits) |

## 1. Verdict for the owner

**Headline:** the multi-IDE bridge is real and mostly works at the protocol level, and the backend of automatic flow is largely present; however **the product at `8a8da68` does not yet meet the requested "only three human-only actions + fully automatic minimal experience" target, the full test suite is not green, and on this machine the real multi-harness automatic flow cannot be started today.**

| Owner expectation | Status at `8a8da68` | One-line reason |
| --- | --- | --- |
| Bridge between different AI IDEs | **Mostly ready (protocol verified; live multi-host flow not yet)** | One credential-free `agiledev` entry per harness (Codex, Claude Code, DSH, Antigravity) over `mcp --shared`; per-agent pairing verified end to end with 45/45 dynamic checks. Live three-harness automatic run (`AC64`, B35) is still unverified and currently blocked by stale/failed seat verification on this machine. |
| Full automatic decomposition, assignment, async message board, design hand-off | **Backend implemented; UI missing; real run blocked** | `FlowDriver`, seat runs (`lead`/`pm`), `automation_*`, issue messages and `guide_get` exist and have passing controlled tests. No automation settings UI exists in `web/`. |
| Automatic wake of the next-role session after state transitions | **Implemented as fresh service-started runs (not resumed sessions)** | `flow-driver.ts` + `seat-runs.ts` queue fresh runs for lead/PM/worker/QA. Sessions are cold-started per step; resume/context cache is explicitly deferred (D30). |
| Workspace and requirement creation | **Implemented (human-only workspace creation)** | `workspace_register` (human only) and `issue_create` (human/lead/PM) work; UI exposes both. A main agent cannot create a workspace itself. |
| Unified parent/child description rules and ownership | **Partial** | One-level hierarchy, strict `[Type] Area: action -> outcome` suffix for agents, parent rename updates display prefix, no reparenting. Gaps: human and agent title rules differ by design; child criteria are not checked against the approved parent design on direct `issue_create`/`issue_update`. |
| Only three user-only actions: delete parent requirement, delete workspace, confirm acceptance | **Not met** | `delivery_decide` is human-only, but **deleting a parent requirement and deleting a workspace do not exist at all** (HTTP returns `UNKNOWN_OPERATION`). Meanwhile there are **29 human-only operations** in total, not 3. |
| Simplified UI within human attention budget | **Partially met** | Actual UI at 1280×800 is clean: one-card decision, plain-language status, collapsible audit details. But navigation has 4 destinations including technical run history, IDs remain visible in the default list, and no automation cockpit exists. Reference prototype supplied. |

**Most urgent defects** (details in §4): [F-01](#f-01) one failing automated test at HEAD and [F-10](#f-10) a second test file stalling on junction traversal; [F-02](#f-02) permission boundary differs from the owner's three-action target; [F-03](#f-03) two of the three requested user-exclusive operations are missing; [F-05](#f-05) automation cannot be operated from the UI; [F-06](#f-06) no currently valid seat verification on this machine.

---

## 2. Scope, method and evidence base

### 2.1 Static review

Read and cross-checked:

- Product and acceptance baseline: [product-spec.md](product-spec.md) (FR32–FR35, D25–D40), [workflow.md](workflow.md), [acceptance.md](acceptance.md) (AC61–AC69), [harness-automation.md](proposals/harness-automation.md), [agent-guide.md](agent-guide.md), [implementation-status.md](implementation-status.md).
- Core service: [workflow.ts](../src/workflow.ts), [flow-driver.ts](../src/flow-driver.ts), [automation.ts](../src/automation.ts), [seat-runs.ts](../src/seat-runs.ts), [runner.ts](../src/runner.ts), [qa-policy.ts](../src/qa-policy.ts), [planning.ts](../src/planning.ts), [inbox.ts](../src/inbox.ts), [agent-profiles.ts](../src/agent-profiles.ts), [contracts.ts](../src/contracts.ts), [http.ts](../src/http.ts).
- Bridge: [mcp.ts](../src/mcp.ts), [connection.ts](../src/connection.ts), [cli.ts](../src/cli.ts), [guide.ts](../src/guide.ts), [harness-verification.ts](../src/harness-verification.ts), [harness.ts](../src/harness.ts).
- UI: [web/App.tsx](../web/App.tsx), [web/routes.ts](../web/routes.ts), [web/WorkspaceViews.tsx](../web/WorkspaceViews.tsx), [web/IssuePanel.tsx](../web/IssuePanel.tsx), [web/locales.ts](../web/locales.ts), and existing prototypes [round6.html](../prototype/round6.html), [round4-notes.md](../prototype/round4-notes.md).
- Tests: `tests/*.test.ts` (55 test files; 517 test cases reported across the runs below) including [flow-driver.test.ts](../tests/flow-driver.test.ts), [connection.test.ts](../tests/connection.test.ts), [git.test.ts](../tests/git.test.ts).

### 2.2 Commands actually run

| Check | Result |
| --- | --- |
| `npm run check` (`tsc` service + web) | **PASS** (exit 0, no diagnostics) |
| `npm test` (`npm run build && node --import tsx --test --test-concurrency=1 tests/*.test.ts`) | **Build PASS; suite NOT green as-is.** First 31 files: **292 pass, 1 fail** (`tests/git.test.ts`, F-01). Then `tests/owner-credential.test.ts` ran >6.5 min at ~100% CPU without result and was cancelled (F-10). Continuing the remaining 22 files separately: **222 pass, 0 fail, 1 skipped** (223 tests, 248.5 s). `owner-credential.test.ts` in isolation: **timeout 39.7 s** with `node_modules` under the service root; **PASS 14.8 s** with `node_modules` outside the junction scan path. Net: **515 passing cases observed** (514 in-repo + 1 isolated pass), **1 real failure (F-01)**, **1 skipped**, plus F-10 test-harness timeout in this checkout. |
| `node dist/cli.js doctor` with `AGILEDEV_DATA_DIR=D:\Git\agiledev-hub\data` (read-only, no model runs) | All four harnesses available; diagnostics listed in [F-06](#f-06) |
| Isolated dynamic E2E script (`D:\QA\agileDev\audit-2026-12-17\dynamic-e2e.mjs`) | **45 / 45 PASS** (§2.3) |
| Headless Chrome UI audit against a disposable service (`ui-audit.mjs`) | **PASS**; 4 screenshots captured at 1280×800 (§2.4) |
| New prototype rendered at 1280×800 in headless Chrome | **PASS**; 4 screenshots (`proto-01-decide.png` … `proto-04-reject.png`) |

No paid model runs were started by this audit. No production hub data, user harness configuration, or repository source was modified.

### 2.3 Dynamic test — isolated disposable service

Started `node dist/cli.js serve` with `AGILEDEV_DATA_DIR=D:\QA\agileDev\audit-2026-12-17\data-dynamic`, `AGILEDEV_PORT=43195`, `AGILEDEV_RUNNER_ENABLED=0`. Registered a scratch workspace, enrolled `lead`, `pm`, `worker`, `qa`, then exercised HTTP `/api/command/*` and a real stdio `mcp --shared` process. 45 checks passed; notable groups:

1. **Workspace and requirement creation (4 checks)** — human `workspace_register` works and is idempotent; `lead issue_create` creates a `NOT_STARTED` parent; worker/PM cannot register workspaces (`ROLE_DENIED`); worker cannot create issues.
2. **Parent/child rules (9 checks)** — agent child title `"plain child name"` refused (`TITLE_FORMAT`); valid suffix accepted; rendered title equals `Parent——[Feature] Bridge: create child task -> explicit suffix validated` (two U+2014); human may use a plain child name (AC60); grandchild refused (`HIERARCHY_LIMIT`); a child with criterion `NOT-IN-PARENT` was **accepted** (gap F-04); parent rename updates child display title while `titleSuffix` stays raw; `issue_update` rejects a `parentId` field.
3. **Deletion and permission boundary (6 checks)** — `issue_delete`, `workspace_delete`, `delete_issue`, `delete_workspace` all return `UNKNOWN_OPERATION`; lead is `ROLE_DENIED` on all 29 human-only operations tested; PM is `ROLE_DENIED` on `design_decide`.
4. **Message board and guidance (5 checks)** — lead sends `NOTE` to PM; PM reads it in thread; unassigned worker gets `SCOPE_DENIED` on parent thread and cannot message owner; `guide_get` returns `{subject: 'lead', 12 topics}` without any repository file.
5. **Automation gate (3 checks)** — `automation_get` default is `enabled:false`, all seats `null`, limits `{reworkRounds:2, dailyRuns:30}`; setting a seat on unverified `dsh/lead` is refused with `HARNESS_NOT_VERIFIED`; enabling with all seats empty is accepted by the service.
6. **Shared MCP bridge (10 checks)** — bridge exposes exactly four tools (`session_open`, `session_describe`, `session_call`, `session_close`); `POST /api/mcp/pair` returns a one-use `mcp.*` code; `session_open` returns a private handle, role `lead`, 52 operations; replaying the same code is rejected (`UNAUTHENTICATED`); `session_call workspace_list` returns the shared workspace; `session_call design_decide` is refused (`ROLE_DENIED`); `session_close` succeeds; the old handle is rejected; all four `connection <harness>` previews contain `--shared` + `AGILEDEV_DATA_DIR` and no credential.
7. **Service lifecycle (1 check)** — `/api/service/stop` stopped the disposable service cleanly.

Raw evidence (temporary, outside the repository, kept only during this session): `D:\QA\agileDev\audit-2026-12-17\dynamic-e2e.log`, `dynamic-results.json`. No secrets were written to these files.

### 2.4 UI audit

Headless Chrome (1280×800) signed into a disposable service with a one-use code and captured:

- Main work list (`ui-02-main.png`): sidebar with `待我决策` (badge 1), `需求池`, `运行记录`, bottom `设置`; clean requirement list with child row; `+ 新建需求`, `+ 添加工作区`, search, list/board toggle, `文件交付` chip.
- Needs-you card (`ui-03-needs-you.png`): narrow queue, breadcrumb, plain-language design review with `验收标准`, `已知问题: 没有未解决的问题。`, collapsed `审计详情`, bottom actions `要求修改` / `批准`.
- Settings (`ui-04-settings.png`): tabs `通用 / 通知 / 工作区 / 智能体 / 测试命令`; workspace shows path, Git delivery note, `添加工作区`.

The disposable UI fixture and Chrome profiles were removed after inspection; screenshots were used only as evidence for this report.

---

## 3. Requirement-by-requirement analysis

### 3.1 Multi-AI-IDE bridge

**What works**

- Four harnesses are first-class: `codex`, `claude-code`, `dsh`, `agy` ([contracts.ts](../src/contracts.ts), [cli.ts](../src/cli.ts)).
- Architecture matches D34–D36 / FR35: each harness gets **one** `agiledev` stdio entry pointing at `<data dir>/current-service/dist/cli.js mcp --shared` with only `AGILEDEV_DATA_DIR` (or an explicit endpoint) in its env — no token in the entry ([connection.ts:36-50](../src/connection.ts#L36-L50)). The shared bridge starts with zero configured roles; each agent pairs independently.
- Pairing: agent runs `mcp-pair` with its own `AGILEDEV_TOKEN` in a private process env → server returns a 60-second single-use code (`mcp.*`) bound to the token hash ([http.ts:138-150](../src/http.ts#L138-L150)). `session_open` redeems it once, creates a private 1-hour session handle, returns role playbook + allowed operations; `session_call` re-checks the operation allowlist on every call ([mcp.ts:61-138](../src/mcp.ts#L61-L138)); `session_close` revokes only that handle.
- The service serves all contracts and usage: `guide_get` returns `{subject, sections[]}` (12 topics for lead), MCP instructions carry the role playbook; generated [agent-guide.md](agent-guide.md) is compared to the service by `guide.test.ts`.
- On this machine, the owner's harness configs are already migrated to the shared entry: Codex `~/.codex/config.toml` (`mcp --shared`, `AGILEDEV_DATA_DIR=D:\Git\agiledev-hub\data`), Antigravity `~/.gemini/config/mcp_config.json` (`agiledev` entry alongside unrelated `blender`), DSH desktop patch (`# agiledev:begin … # agiledev:end` block), Claude `~/.claude.json` (`agiledev` entry). No `AGILEDEV_TOKEN`/`AGILEDEV_ENDPOINT`/`AGILEDEV_DATA_DIR` exists in User or Machine environment variables; the three empty old Antigravity role-plugin directories remain on disk but load no agents (`agy agent` lists only built-ins).

**What is missing or not verified**

- Real model runs through all four harnesses and the real three-harness automatic scenario (AC64/B35) were not run in this audit and remain unverified at this commit. Existing passing evidence for the automatic flow uses `ControlledAdapter` ([flow-driver.test.ts](../tests/flow-driver.test.ts)), not live models.
- A one-time `mcp-pair` code / session handle is a bearer secret for its short lifetime (60 s / 1 h). The docs already warn that anyone who can read the tool trace can act as that agent; keep bridges per-process if transcripts are shared. No issue found in replay/close behavior.
- On this machine the currently present verification records do not give any fresh usable seat pair (see [F-06](#f-06)).

### 3.2 Full automatic decomposition, assignment, design hand-off and auto-wake

**Backend present**

- Per-workspace `automation_settings`: `enabled` (default off), four seats `pm/lead/worker/qa`, limits `reworkRounds` (default 2) and `dailyRuns` (default 30) ([automation.ts](../src/automation.ts)).
- `FlowDriver` ([flow-driver.ts](../src/flow-driver.ts)) ticks on Coordinator's 250 ms loop whenever events changed (or every 30 s); only workspaces with automation on are evaluated. It:
  - starts `lead` or `pm` **seat runs** when the issue's `waitingOn.role` is lead/PM (`queueSeatRun`, [seat-runs.ts](../src/seat-runs.ts)), with issue-version-bound step keys and one active lead/PM run per issue;
  - performs mechanical `work_dispatch` for a ready issue (first dispatch or rework in `LEAD_REJECTED`/`QA_REJECTED` from the rejected candidate) and counts automated candidate-start reworks against `reworkRounds`;
  - records every step as `automation_step` with trigger, seat, harness, model, effort;
  - pauses with one of `REWORK_LIMIT`, `DAILY_LIMIT`, `SEAT_UNAVAILABLE`, `HARNESS_UNAVAILABLE`, `RUN_FAILED`, `NO_PROGRESS`, `STEP_REFUSED`, and surfaces `AUTOMATION_PAUSED` entries in the owner inbox ([inbox.ts:267-278](../src/inbox.ts#L267-L278));
  - only drives issues the owner touched after automation was turned on (`eligible`: a human event on the root requirement or its children after the latest off→on `automation_update`), matching D37.
- The automation identity has role `pm` but is fenced to `issue_get` + `work_dispatch` only ([workflow.ts:85](../src/workflow.ts#L85)); seat runs use the seat's model/effort; automated QA runs inherit `automation:true` for daily-limit accounting ([workflow.ts:1437](../src/workflow.ts#L1437), [qa-policy.ts:57](../src/qa-policy.ts#L57)).
- Seat-run action sets are narrow: lead seat run can only read + `review_submit`/`design_set`/`design_submit`/messaging/`defect_propose`; PM seat run can only read + `plan_apply`/`issue_assign`/`qa_configure`/`work_dispatch`/messaging/`defect_propose` ([agent-profiles.ts:192-200](../src/agent-profiles.ts#L192-L200)). Dynamic test confirmed `design_decide` is still denied to lead/PM.
- Passing controlled tests cover: full drive from design → assignment → initial review → independent QA rework → final review until owner acceptance; rework limit; daily limit rolling window; uncertain run keeps reconcile card; seat wait/recover; PM no-progress pause; automation identity cannot grant itself power ([flow-driver.test.ts](../tests/flow-driver.test.ts)).

**Gaps and limits**

1. **No UI for automation** — see [F-05](#f-05). Without calling HTTP directly, the owner cannot switch automation on, fill seats, change models/limits or press `automation_resume` from the web/desktop UI.
2. **Human gates are much broader than the owner's stated three actions** — see [F-02](#f-02). In current code, the flow stops at every human gate (design approval, scope, defect triage, check-profile approval, run reconciliation, acceptance). The "minimal mode" idea exists only as an owner direction in [implementation-status.md:107-128](implementation-status.md#L107-L128); **no accepted proposal or implementation exists**.
3. **Fresh runs only** — D30 is explicit: each automated step starts a fresh harness run with rejection context; resuming a provider session is deferred ("later spike"). This satisfies "自动唤起下一阶段对应会话" only in the sense of new service-started runs, not continuity/cache reuse of the same session across steps.
4. **Async message board works as information, never as authority** — messages are immutable records with verified sender; lead→PM delivery/list observed; worker cannot read unassigned parent threads; worker cannot address the owner directly; consult wakes are optional, off by default, and require fresh per-harness verification. This matches R2 §12, but it means an agent's note never replaces a human gate.
5. **The live cross-harness run cannot be enabled on this machine now** — see [F-06](#f-06): all seats require a current `verify-harness --record` PASS bound to the local launcher+version; current hub records are DSH PASS at `0.2.2-rc.5` (current doctor reads `0.3.0-rc.3`, so stale), `codex-worker` FAIL and `agy-lead` FAIL, with none for Claude Code. `doctor` reports `MCP_ISOLATION: NOT_GUARANTEED (sdk: manager row present)` for DSH and `DISPATCH: UNAVAILABLE`, `WRITE_CONFINEMENT: UNAVAILABLE`, `COMMAND_EXECUTION: UNAVAILABLE`, `CONSULT_READ_ONLY: UNKNOWN` for agy.

### 3.3 Workspace/requirement creation and parent–child rules

Verified behaviour (dynamic + code):

- `workspace_register` is human-only; an existing root returns the same workspace; `bindRemote` optionally binds GitHub; without a binding a Git repo or plain directory can be registered. UI has `+ 添加工作区`.
- `issue_create`: human/lead/PM may create; new issues always `NOT_STARTED`, no assignee, no schedule injection allowed. Top-level requirement titles are free text; child tasks must use `[Type] Area: action -> outcome` for any non-human creator and are stored as suffix only; human may create a plain child suffix (AC60).
- Hierarchy is strictly one level (grandchild → `HIERARCHY_LIMIT`). Children inherit `artifactMode`/`artifactReason` from parent; conflicting explicit mode → `ARTIFACT_MODE_MISMATCH`. No reparenting operation exists; `issue_update` rejects `parentId`.
- Display title is rendered as `parentTitle——suffix` using two U+2014; renaming a parent immediately changes the child's rendered title and preserves the stored suffix (verified). Parent closed → `PARENT_CLOSED`; active run on parent → `RUN_EXISTS`.
- Plan workflow: `plan_apply` in `READY` mode checks every approved parent design criterion is mapped to a task or explicit integration coverage; unknown task criteria and unexplained overlap block activation ([planning.ts:36-107](../src/planning.ts#L36-L107)).

Gaps:

- **F-04 child criterion rule not enforced at creation/update**: direct `issue_create` with `criteria: ['NOT-IN-PARENT']` was accepted on a child of a requirement whose design criteria were `P-AC1/P-AC2`. `PLAN_UNKNOWN_CRITERIA` only appears later in `planCoverage` when a plan is evaluated/applied. Likewise a child with an empty description is accepted on direct creation (plan coverage flags `TASK_SCOPE_INCOMPLETE` later). So "统一与归属关系确认" is not airtight outside the plan path.
- **Title rules are intentionally not uniform**: agents must match the strict template; humans may use arbitrary names (AC60). If "统一" means one rule for both creators, the current design intentionally diverges; document or add a normalization step if that is not desired.
- "子需求" is the UI label for what the data model calls a child task (`parentId` + `titleSuffix`); actual sub-requirement objects with their own designs are not supported (one-level hierarchy).

### 3.4 Human-only boundary: owner asks for three actions only

Dynamic matrix (lead credential → 29 human-only operations): every call returned `ROLE_DENIED`. Grouped list from [agent-profiles.ts:9-97](../src/agent-profiles.ts#L9-L97):

- **Decisions/gates (6):** `design_decide`, `delivery_decide`, `scope_decide`, `defect_report`, `defect_triage`, `defect_withdraw`.
- **Workspace/identity/governance (8):** `workspace_register`, `workspace_git_bind`, `actor_enroll`, `join_request_decide`, `agent_disable`, `grant_create`, `grant_revoke`, `grant_request_decide`.
- **Recovery (2):** `work_reconcile`, `run_reconcile`.
- **Check profiles (2):** `check_profile_create`, `check_profile_decide`.
- **Settings (4):** `inbox_settings_update`, `wake_settings_update`, `automation_update`, `automation_resume`.
- **Human read/UI projections (7):** `automation_get`, `inbox_list`, `inbox_settings_get`, `wake_settings_get`, `ui_workspace`, `ui_issue`, `ui_runs`.

**Findings**

- [F-02](#f-02): the product's current permission model is far from "only three user-only actions". It preserves the accepted R1/R2/HA gates (design approval, scope decisions, defect triage, reconciliation, check-profile decisions, automation on/off). Meeting the owner's target requires an explicit **R3 minimal-mode specification revision** and service changes; it cannot be achieved by UI tuning alone.
- [F-03](#f-03): **delete parent requirement** and **delete workspace** do not exist as commands (`UNKNOWN_OPERATION` for `issue_delete`, `workspace_delete`, `delete_issue`, `delete_workspace`), have no schema, no implementation, no UI and no mention in docs. Closest existing operations: `issue_transition` with `abandon` (keeps history; not a delete) and workspace has no unregister/delete at all. Therefore the owner currently has no way to perform two of the three actions they want to reserve for themselves.
- **Confirm acceptance**: `delivery_decide` (`ACCEPT`/`REJECT`) is human-only and exact-digest bound. However `delivery_complete` is available to lead/PM when a valid human `grantId` exists (`grant_create` action `complete` bound to current candidate/digest), so acceptance closure can be delegated by the owner. That is deliberate in the accepted model; if "确认验收只有用户可做" must be absolute, delegation/grants for completion must be reconsidered.

### 3.5 Simplified UI and attention budget

**Positives (observed on real built web app, 1280×800, Chinese locale)**

- One-card decision view is genuinely calm: ~12 visible elements; design text, criteria chips and a single primary action; hashes/IDs hidden behind `审计详情`.
- Plain-language status column (`设计等你批准`, `等设计批准`, etc.) and `待我决策` badge let the owner see what is waiting without reading internals.
- Discussions exist in issue details (`历史 / 讨论` tabs; message list + send).
- Dark/light and bilingual localization exist; `styles.css` uses consistent design tokens.

**Frictions against "human attention budget"**

1. **No automation status/controls** in UI ([F-05](#f-05)); the owner cannot see which engine is working, nor start/stop the automatic flow from the product. That is the biggest gap for the desired "agent employees" experience.
2. **Navigation remains four destinations**: `待我决策 / 需求池 / 运行记录 / 设置` ([web/App.tsx](../web/App.tsx)); `运行记录` is an operator/diagnostic view with run IDs, PIDs, error codes, which adds attention load. Earlier R2 target of three destinations was superseded by Round 4/6 but the user's simple-UI request revives it.
3. **Default work list exposes internal keys** (`UIX-0001`, `UIX-0002`) and full technical titles including raw `[Feature] … -> …` suffix. Settings exposes raw filesystem paths, and `通知` is a whole tab for a deferred capability (OS notifications unavailable in portable/browser). Collapsing diagnostics behind audit details in the default list would reduce load.
4. **Automation gaps in web/**: grep for `automation` in `web/` finds only two UI sentence strings (`See why automation stopped` and its zh translation); no `automation_get/update/resume` callers, no seats/limits UI, no Automation settings section ([web/routes.ts:6](../web/routes.ts#L6) has only `general|notify|workspace|agents|checks`).
5. **Build size minor**: Vite reports `dist/web/assets/index-DUyAJvW.js 541.78 kB | gzip 166.72 kB` with a >500 kB chunk warning; consider code splitting when adding the automation panel.

**Reference prototype:** [`prototype/audit-2026-12-17-minimal-automation.html`](../prototype/audit-2026-12-17-minimal-automation.html) — a self-contained, interactive, clearly labelled "建议原型 · 未实现" with three destinations: `待你决定` (acceptance card, delete-parent request, delete-workspace request with collapsed audit details and optional reason only for negative actions), `工作` (one-sentence status per requirement + step chips + auto-run pill), and `设置 · 自动化与席位` (master switch, verified seat table with example pending/verified badges, rework/daily limits, authoritative-note). Rendered and checked at 1280×800; screenshots in the temporary QA folder (`proto-01-decide.png`, `proto-02-work.png`, `proto-03-settings.png`, `proto-04-reject.png`). The prototype does **not** represent implemented behaviour; it deliberately depicts the user-only three-action model, which conflicts with currently accepted human gates and must be reconciled by a spec revision first.

---

## 4. Finding register

### F-01 — Full suite regression: `tests/git.test.ts:101` fails at HEAD

- **Severity:** High (CI/test-suite red; possibly a policy regression)
- **Observed:** `npm test` and isolated `node --import tsx --test --test-concurrency=1 tests/git.test.ts` both fail: `initial repository binding cannot inherit an unrelated design approval and draft rebinding preserves a hold` → `AssertionError [ERR_ASSERTION]: Missing expected exception.` at [tests/git.test.ts:101](../tests/git.test.ts#L101). The test expects `workspace_git_bind` to throw `REBIND_REQUIRES_SCOPE_RESET` when the workspace already has an approved design but no binding yet.
- **Root cause (confirmed by diff):** commit `3bdb118` ("Allow non-GitHub Git workspaces (UGit/local) and default them to snapshot delivery") changed `issue_create` so a Git workspace **without a GitHub binding** defaults issues to `artifactMode='artifact'` with reason `'Local Git workspace without GitHub binding'` ([workflow.ts:1071-1073](../src/workflow.ts#L1071-L1073)); `workspace_git_bind` only resets/guards issues whose `artifactMode !== 'artifact'` ([workflow.ts:977](../src/workflow.ts#L977)). In the test the Git repo has no binding yet, so the issue is now artifact-mode and `affected` is empty; binding succeeds instead of throwing.
- **Impact:** either the test is stale (intended new behaviour for non-GitHub repos) or approved artifact-mode scope can silently be re-attached to a newly bound GitHub repository without scope reset; in both cases HEAD's own suite is failing and the policy must be decided explicitly.
- **Suggested action:** decide whether an approved artifact-mode design may survive first GitHub binding without reset. If yes, update the test and document the rule in workflow/product-spec; if no, include `artifactMode === 'artifact'` issues with approved/current designs in the `workspace_git_bind` reset guard. Re-run full suite.

### F-02 — Permission boundary does not match the owner's "only three user-only actions"

- **Severity:** High (product semantics / scope)
- **Evidence:** [agent-profiles.ts:9-97](../src/agent-profiles.ts#L9-L97) has 29 human-only operations (list in §3.4); dynamic matrix with lead credential returned `ROLE_DENIED` on all 29. The accepted specs explicitly keep design approval, scope, defect triage, check-profile approval, run reconciliation and automation settings human-only (R1/R2/HA decisions in [product-spec.md](product-spec.md) §8, D17–D40). The "minimal mode" desired by the owner (owner only accepts/rejects final result) is recorded only as a direction at [implementation-status.md:107-128](implementation-status.md#L107-L128); no proposal or implementation exists.
- **Suggested action:** before changing code, write and get accepted an R3 minimal-mode spec: what the main agent may decide alone (design, decomposition, scope, defect triage, check runners), how acceptance is recorded with exact digest, how audit still attributes decisions, what happens on design/scope changes (invalidate acceptance), and what safety limits remain. Then implement through the same service authority.

### F-03 — Delete parent requirement and delete workspace are missing

- **Severity:** High (requested user-exclusive actions not available)
- **Evidence:** schemas in [contracts.ts:177-271](../src/contracts.ts#L177-L271) contain no delete operation for issues or workspaces; `workflow.ts` has no branch for any; dynamic calls to `issue_delete`, `workspace_delete`, `delete_issue`, `delete_workspace` return `UNKNOWN_OPERATION`; no UI text or test mentions deleting parent/workspace (grep of `web/` and `docs/`). Issue lifecycle offers only `hold/resume/abandon/reopen`; workspace creation has no counterpart.
- **Suggested action:** design human-only `issue_delete` (restricted to top-level parent requirement, only when safe: no live/uncertain runs, cascade preview for children, immutable audit tombstone/receipt) and `workspace_delete` (only owner, no live runs, explicit confirmation, cascade list, orphan socket/local data handling). They should be absent from agent MCP catalog and HTTP role gate; verify with tests and UI prototype (see prototype's two deletion cards).

### F-04 — Direct child create/update does not validate criteria against the parent design

- **Severity:** Medium (data consistency gap; caught later only by `plan_apply` READY)
- **Evidence:** Dynamic check `child issue_create with criterion outside parent design` was accepted (`criteria:["NOT-IN-PARENT"]`). [workflow.ts:1054-1078](../src/workflow.ts#L1054-L1078) only de-duplicates criteria on create; [workflow.ts:1302-1325](../src/workflow.ts#L1302-L1325) only checks uniqueness on update. `PLAN_UNKNOWN_CRITERIA`/`TASK_SCOPE_INCOMPLETE` exist only in `planCoverage` ([planning.ts:74-82](../src/planning.ts#L74-L82)).
- **Suggested action:** for child tasks created/updated by agents (or all roles, with a clear message), either require `criteria` ⊆ current approved parent design criteria (or allow only before design and mark stale) and require a non-empty description/scope; return `PLAN_UNKNOWN_CRITERIA`/`TASK_SCOPE_INCOMPLETE`-equivalent at write time rather than letting bad data persist until plan review.

### F-05 — Automation has no Web/Desktop UI and cannot be operated by the owner

- **Severity:** Medium–High (core feature unusable from product UI)
- **Evidence:** `web/routes.ts` `SETTINGS_SECTIONS` has only `general|notify|workspace|agents|checks`; `web/App.tsx` `SETTINGS_NAV` has same five; grep of `web/` for `automation` finds only two sentence strings. Backend exposes `automation_get`/`automation_update`/`automation_resume` and `FlowDriver` (human-only), but no UI calls them. Tests for automation are backend/unit tests only.
- **Suggested action:** add Settings → Automation (master switch, seats with only currently-verified harness/role pairs, model/effort, limits, pause reasons, resume) and a plain-language status view per requirement. Use prototype as visual reference; keep main navigation to three destinations.

### F-06 — No currently valid seat verification on this machine; live multi-harness automation blocked (environment, not code defect)

- **Severity:** Medium (blocks live AC64 on this host; platform is designed for this gate)
- **Evidence (read-only):**
  - `node dist/cli.js doctor` with `AGILEDEV_DATA_DIR=D:\Git\agiledev-hub\data`: all four detected — Codex `codex-cli 0.167.0`, Claude Code `2.1.335 (Claude Code)`, DSH `0.3.0-rc.3`, agy `1.5.16`; `missing: []`. Diagnostics: Codex `MCP_ISOLATION ENFORCED (--ignore-user-config)`; Claude Code `MCP_ISOLATION ENFORCED (--strict-mcp-config)`; DSH `RUN_DIRECTORY_RIGHTS OK`, `PIPED_CHILD_PROCESSES UNKNOWN`, **`MCP_ISOLATION NOT_GUARANTEED (sdk: manager row present)`**; agy `MCP_ISOLATION ENFORCED`, **`DISPATCH UNAVAILABLE`**, `CAPABILITY_WRITE_CONFINEMENT UNAVAILABLE`, `CAPABILITY_COMMAND_EXECUTION UNAVAILABLE`, `CAPABILITY_CONSULT_READ_ONLY UNKNOWN` (HEADLESS_RUN/LONG_PROMPT/RUN_TOKEN_ENV/MCP_ISOLATION/CONSULT_REPLY/INTERRUPT CONFIRMED).
  - Hub data records (`verification-*.json`): `dsh` lead/pm/qa/worker **PASS at `0.2.2-rc.5`** (now stale against current `0.3.0-rc.3`; status is bound to launcher+version, [harness-verification.ts:67-100](../src/harness-verification.ts#L67-L100)); `codex` worker **FAIL (RESULT)**; `agy` lead **FAIL (RESULT)**; no records for Claude Code or remaining role pairs. `dispatch-agy.json` (2026-11-28) / `consult-dsh.json` (2026-11-22) are older-format records; `doctor` reports `freshConsultVerified:false` for all.
  - Dynamic check confirmed `automation_update` with `dsh/lead` seat returns `HARNESS_NOT_VERIFIED` on a clean service; `planning`/`automation` tests use injected PASS providers.
- **Suggested action:** owner runs `node dist/cli.js verify-harness <harness> <role> --record` for each intended seat on the current versions (these start real model runs; not run by this audit), restarts the service, then confirms in Settings/Automation. Separately investigate DSH `sdk: manager row present` isolation diagnostic and the agy write-confinement/dispatch failure before relying on those seats. Do not bypass verification by seeding records.

### F-07 — No session/context reuse across automatic steps (design limit vs owner wish)

- **Severity:** Medium (efficiency/cost rather than correctness)
- **Evidence:** D30 in [product-spec.md](product-spec.md) / [harness-automation.md](proposals/harness-automation.md): "Session continuity: Fresh runs with the rejection context, as today. Resuming a harness's earlier session is a later spike." `queueSeatRun` and `work_dispatch` create new runs with new run-scoped credentials; `resume`/`queue` wake modes remain unverified for every harness; `seat-runs.ts` creates fresh runs; only `automation_step`/`rejectionContext` carry prior context across rounds.
- **Suggested action:** accept as current limitation or schedule a session-resume spike (verify `codex exec resume`, Claude `--resume`, DSH `--resume`, agy `--conversation`) with safe isolation; meanwhile rely on compact context (`guide_get`, briefs, rejection context) to keep fresh runs effective.

### F-08 — Documentation drift (status/README/local guide lag behind HEAD)

- **Severity:** Low–Medium (misdirects agents and owners)
- **Evidence:** [implementation-status.md](implementation-status.md) line 3 says "Updated: 2026-12-07" and header still mentions release `0.1.0-ffd0f8f`, while HEAD `8a8da68` includes merged PR #57–#65 (guide_get, connect shared entry, seat runs/messages/verification, flow driver, non-GitHub workspaces, verify-harness fixes). [README.md](../README.md) still opens with "Current delivery: implementation in progress, 2026-11-09 … 105 automated tests" and states full P1–P5 not finished; [local-development.md](local-development.md) "Current command behavior" still describes `check_profile_create` with criteria as the normal path (later sections add built-in runner & `check_profile_propose`). The forward-looking statement in product-spec line 156 says "the rest of the revision is not implemented" — stale for B32/B33/B38 but also no fresh formal acceptance exists for them.
- **Suggested action:** regenerate implementation-status/README summaries from current main; clearly separate implemented, controlled-test-verified, and live/unverified (B35/AC64) items.

### F-09 — Automation can be enabled with zero seats; per-role missing-seat pauses may produce multiple cards

- **Severity:** Low (UX/operational)
- **Evidence:** `tests/automation-settings.test.ts` explicitly asserts "automation can be enabled with all seats empty" (passes); `flow-driver.ts:52-63` creates a workspace-level `SEAT_UNAVAILABLE` pause for each role with problems (`SEAT_MISSING` when seat null); `inbox.ts:267-278` emits one `AUTOMATION_PAUSED` entry per active pause. By inspection, enabling with all four empty produces up to four pause entries (one per missing role), which contradicts the "one card per problem" intent (D40) at least in noise. Not exercised end-to-end in this audit.
- **Suggested action:** either validate at least worker+QA seats before allowing `enabled:true`, or consolidate all missing-seat reasons into one workspace pause/card.

### F-10 — `owner-credential.test.ts` secret scan follows junctions; full `npm test` stalls/times out in this checkout

- **Severity:** Medium (test-suite reliability/performance; full `npm test` did not finish here)
- **Evidence:** `npm test` started 19:46:37. First 31 test files completed: **292 pass, 1 fail** (the fail is F-01). The next file, [tests/owner-credential.test.ts](../tests/owner-credential.test.ts), then ran **>6.5 minutes at ~100% CPU and ~500 MB memory without printing a result** (cancelled at 19:58). The test's data directory contains the `current-service` junction to the repo root; a minimal probe confirmed Node's `readdirSync(dir, {recursive:true, withFileTypes:true})` **follows junctions** on Windows (`link:true:false | sub:false:true | a.txt:false:false`). The repo tree rooted there holds ~52,157 files / 3.28 GB (`node_modules` 15,145 files / 1.03 GB; `release` 18,292 files / 1.54 GB) plus **27 `node_modules` junctions under `.agents/worktrees`** (53 worktree dirs), so the test's secret-scan loop reads tens of GB. The declared 35 s test timeout cannot preempt the long synchronous loop promptly.
- **Controlled reproduction:** In an isolated scratch copy with one `node_modules` layer under the service root, `node --import tsx --test tests/owner-credential.test.ts` failed with **`test timed out after 35000ms`** (39.7 s elapsed). In a second scratch copy with `node_modules` placed one directory above the project root (so the `current-service` junction scan sees only `dist`, `src`, `tests`, small files), the same test **passed in 14.8 s**.
- **Suggested action:** make the test's secret scan skip the `current-service` junction and any symlink/junction (`lstatSync(file).isSymbolicLink()`, `Dirent.isSymbolicLink()`), or limit the scan to files actually created by the test. This is a test-code fix, not a product-logic failure.

### F-11 — Main agent cannot create a workspace; creation roles are narrower than the owner's expectation

- **Severity:** Medium (permission boundary / product semantics)
- **Evidence:** [`src/agent-profiles.ts:38`](../src/agent-profiles.ts#L38) lists `workspace_register` as human-only, and the dynamic matrix returned `ROLE_DENIED` for lead, PM and worker. `issue_create` is available to human/lead/PM (worker/QA denied). The owner's request pairs "工作区新建与需求创建" with main-agent automation; today a human must use the desktop/web for workspace creation.
- **Suggested action:** decide in the R3 minimal-mode spec whether the main agent may register a workspace (with root allowlist/scope checks and audit attribution) or whether workspace creation remains human-only; if changed, add service tests and update the guide/products docs.

### F-12 — `doctor` reports `executionVerified: false` for every harness unconditionally

- **Severity:** Low (misleading diagnostics)
- **Evidence:** [`src/harness.ts:58`](../src/harness.ts#L58) `probeHarness` returns a hard-coded `executionVerified: false` after a version probe. It is not derived from `verification-*.json` or the harness-verification matrix. The real matrix is exposed by `automation_get` and by the per-pair verification records.
- **Suggested action:** either remove the field from `doctor` output or populate it from `HarnessVerifications`; document that `doctor` only checks availability/version/diagnostics, not model execution verification.

### F-13 — Web production bundle has a >500 kB JS chunk

- **Severity:** Low (performance/build hygiene)
- **Evidence:** Vite build (inside `npm test`) succeeded but warned: `dist/web/assets/index-DUyAJvW.js 541.78 kB | gzip 166.72 kB`, exceeding the default 500 kB warning threshold; CSS is `39.71 kB (gzip 8.62 kB)`.
- **Suggested action:** consider route-level code splitting / lazy loading for the automation panel and heavy issue views; re-check at 50–200% zoom and mobile widths.

### F-14 — Parent/child title rules are intentionally asymmetric; no reparenting exists

- **Severity:** Low (accepted design limitation, confirm owner intent)
- **Evidence:** `issue_create` enforces `[Type] Area: action -> outcome` for non-human creators of child tasks, but human-created child titles may be plain suffixes (AC60, also verified dynamically). `issue_update` strictly rejects a `parentId` field (`INVALID_INPUT`), grandchild creation returns `HIERARCHY_LIMIT`, and only one child level is supported. The UI labels child tasks "子需求" although the data model treats them as child tasks (`parentId` + `titleSuffix`).
- **Suggested action:** if the owner wants one title rule for all creators or wants reparenting/sub-requirement objects with their own designs, write that as a spec change and implement in the workflow service; otherwise document the asymmetry and keep it as-is.

### Minor / positive notes

- **Vite chunk size:** build succeeds but warns `dist/web/assets/index-*.js 541.78 kB` exceeds 500 kB; split if adding panels.
- **Doctor `executionVerified` is hard-coded false** in [harness.ts:58](../src/harness.ts#L58) (`probeHarness` version check only); it is not a verification-matrix indicator. Use `automation_get`/`verification-*.json`/`auto matrix` instead. Not a bug per se, but easy to misread.
- **Old Antigravity role-plugin empty directories** remain under `%USERPROFILE%\.gemini\config\plugins\agiledev-*` (empty, no agents loaded; `agy agent` lists only built-ins). Not an active violation; can be cleaned up.
- **Ambient env is clean:** no `AGILEDEV_*` in User/Machine environment; entries hold only data dir/endpoint; all four harness entries use `mcp --shared` as intended by AC68.

---

## 5. Recommendations, in priority order

1. **Decide policy for F-01 and make the suite green.** Either restore the `workspace_git_bind` guard for approved artifact-mode issues or update the stale test plus document that artifact-mode scope is independent of a later GitHub binding. Do not leave a red suite on `main`.
2. **Write the R3/minimal-mode specification before touching permissions.** The owner's three-action boundary conflicts with accepted R1/R2/HA human gates (29 human-only ops). Define exactly what the main agent may do autonomously, how confirm-acceptance is bound to a sealed digest, how deletion works, and what audit/attribution remains. Then implement only through `Workflow.execute` checks (no UI bypass).
3. **Implement the two missing user-only deletion operations** (`issue_delete` for top-level parent requirements, `workspace_delete`) with explicit cascade preview, active-run/uncertain-run guards, human-only HTTP/desktop authorization, audit receipts, and UI cards. Keep them out of the agent MCP catalog. Validate with tests analogous to AC14/AC32/AC36.
4. **Ship the Automation panel in Settings** (master switch, seats limited to currently verified pairs, model/effort, limits, pause reasons + resume) and a plain-language "who is doing what now" view. Use the three-destination layout in [`prototype/audit-2026-12-17-minimal-automation.html`](../prototype/audit-2026-12-17-minimal-automation.html) as starting point.
5. **Tighten child-task write validation (F-04)**: require non-empty description and criteria constrained to the current parent design when written by agents (or flag stale scope immediately). Keep the human plain-title allowance, but normalize displayed title/ID handling in the default UI.
6. **Re-verify harness pairs on this machine for the intended seats** (`verify-harness <harness> <role> --record`), fix DSH `sdk: manager row present` / agy dispatch issues, then run one real multi-harness AC64 scenario. Until then, report automation as "controlled-test verified, live multi-harness unverified".
7. **Housekeeping:** sync implementation-status/README/local-development with HEAD; add lazy loading/code splitting for the web bundle; consider session resume only after the above is green.

---

## 6. Verification ledger (commands and outcomes)

- `npm run check` → exit 0 (service + web tsc, no diagnostics). Run at 2026-12-17 19:46 local.
- `npm test` (log: `D:\QA\agileDev\audit-2026-12-17\npm-test.log`) → build (`tsc` + `vite build`) succeeded; first 31 test files produced **292 ✔ / 1 ✖** (`tests/git.test.ts:101`); `tests/owner-credential.test.ts` then consumed >6.5 min CPU with no output and the job was cancelled to avoid waiting on F-10's junction scan. Remaining 22 files (`test-remainder.log`) → `tests 223, pass 222, fail 0, skipped 1, duration_ms 248491.0621`; the single skip is `window-watch.test.ts` `window watch reports unsupported platforms without spawning a child` (platform-specific). `owner-credential.test.ts` in a scratch copy: timeout after 35 s (39.7 s elapsed, `owner-credential.log`) with one `node_modules` under the junction root; **PASS 14.8 s** when `node_modules` sits one level above the project root (`owner-credential-layered.log`).
- Vite build (during `npm test`) → success; `dist/web/index.html 0.54 kB`, CSS `39.71 kB (gzip 8.62 kB)`, JS `541.78 kB (gzip 166.72 kB)`; one >500 kB chunk warning.
- `node dist/cli.js doctor` (env `AGILEDEV_DATA_DIR=D:\Git\agiledev-hub\data`) → 4 harnesses available (`codex-cli 0.167.0`, `2.1.335 (Claude Code)`, `0.3.0-rc.3`, `1.5.16`), diagnostics as in F-06; no files modified.
- Isolated dynamic E2E → **45/45 PASS** (`dynamic-e2e.log`, `dynamic-results.json`).
- Headless Chrome UI audit → main, needs-you, settings screenshots captured; UI behaviour as §3.5.
- Prototype render → 4 screenshots produced at 1280×800; the capture script completed without errors (DOM click/navigation for all three views plus the reject-reason panel).
- Repository hygiene at audit end → only new untracked deliverable files: this report and `prototype/audit-2026-12-17-minimal-automation.html`; all audit-owned temporary fixtures lived under `D:\QA\agileDev\audit-2026-12-17\` (or the OS temp folders created by the test suite) and were removed after verification.

---

## 7. Limitations and explicit unknowns

- **Live model runs are out of scope of this audit.** No `verify-harness`, `verify-execution`, `verify-qa`, `verify-agy` or real AC64 run was started (they spend provider quota). Therefore real cross-harness automatic flow, real QA evidence and real seat performance at this commit remain unverified; only controlled-adapter tests and protocol-level dynamic checks were performed.
- **UI audit was desktop-width, Chinese, single viewport (1280×800).** Keyboard-only traversal, screen-reader semantics, dark theme, English locale, 50–200% zoom and mobile widths were not re-exercised here; existing automated shell tests were included in `npm test`.
- **Performance budgets (AC37/NF01)** were not independently benchmarked in this audit; existing suite includes focused performance tests and the new tests reported bounded inbox reads.
- **Temporary evidence cleanup:** screenshots, logs and scripts under `D:\QA\agileDev\audit-2026-12-17\` were session-local, outside the repository, and removed when the audit ended; the numbers above are the recorded evidence from that run. No raw tokens or credentials are stored in this report or prototype.

---

## 8. Follow-up handoff for other agents (owner Q&A, 2026-12-17)

This section records the owner's follow-up questions and the answers gathered after the initial report, so other agents can pick up fixes without redoing the investigation. It was verified against `origin/main` = `8a8da68` (remote `refs/heads/main` still points at the same commit) and re-checked `git status`.

### 8.1 Issue classification: UI-independent vs UI-only

| Finding | UI-independent? | Category / where the fix lives |
| --- | --- | --- |
| F-01 `tests/git.test.ts:101` failure | Yes | Test / service policy: `workspace_git_bind` guard vs `artifactMode` default introduced in `3bdb118` |
| F-02 29 human-only operations vs owner's 3 | Yes | Product spec + service authorization (`agent-profiles.ts`, `workflow.ts`); requires accepted R3 minimal-mode revision |
| F-03 delete parent requirement / delete workspace missing; completion grant delegation | Yes | Service schema, `workflow.ts`, HTTP/MCP gate, tests; UI cards are only a presentation layer |
| F-04 child criteria/description not validated at write time | Yes | Service validation (`workflow.ts` `issue_create`/`issue_update`), later `planCoverage` |
| F-06 no currently valid seat verification on this machine | Yes | Machine state / verification records, harness diagnostics; not UI |
| F-07 fresh sessions only, no resume/context cache | Yes | Runtime design (D30), adapter/runner; spec decision needed |
| F-08 docs lag behind HEAD | Yes | Documentation (`implementation-status.md`, `README.md`, `local-development.md`, `product-spec.md`) |
| F-09 zero-seat automation enable and per-role pause cards | Yes (with UI display consequence) | Service validation + `flow-driver.ts` pause consolidation; `inbox.ts` renders cards |
| F-10 `owner-credential.test.ts` junction scan stalls suite | Yes | Test code only (`tests/owner-credential.test.ts`) |
| F-11 main agent cannot create a workspace | Yes | Permission boundary (`workspace_register` human-only); spec decision |
| F-12 `doctor` hard-codes `executionVerified: false` | Yes | Diagnostics (`src/harness.ts`) |
| F-13 >500 kB JS bundle warning | Mostly build hygiene | Vite/web build (`web/`), low priority |
| F-14 asymmetric title rules / no reparenting | Yes | Service/spec design (AC60 asymmetry, single-level hierarchy) |
| F-05 no automation Web/Desktop panel | No — **UI-only** | `web/` routes/App/Settings; backend already exposes `automation_*` |
| Navigation still 4 destinations including technical `运行记录`; IDs/technical titles in default list; deferred `通知` tab; raw local paths in Settings | No — **UI-only** | `web/App.tsx`, `web/routes.ts`, `web/WorkspaceViews.tsx`, `web/IssuePanel.tsx`, locales/styles; see §3.5 and reference prototype |

**Non-UI secondary items** (also listed in §4 Minor / positive notes): the UI-facing symptom of F-05 does not change the fact that the missing pieces are permission semantics, missing service commands, stale machine verification and test defects. Message-board rules (messages never carry workflow authority; worker/QA isolation) and fresh-run behavior were verified as designed, not defects.

### 8.2 Blocked, unverified or inconclusive items

1. **Live multi-harness automatic flow (AC64 / B35)**: no real model run (`verify-harness`, `verify-execution`, `verify-qa`, `verify-agy`, or real AC64) was started (would spend provider quota). All passing flow-driver evidence comes from `ControlledAdapter` fixtures; real three-harness automatic flow, real lead/PM seat behavior and real independent QA artifacts remain unverified.
2. **Real seat configuration could not be exercised**: on this machine existing `verification-*.json` records are stale/failed (DSH PASS at `0.2.2-rc.5` vs installed `0.3.0-rc.3`; `codex-worker` FAIL; `agy-lead` FAIL; none for Claude Code). `automation_update` with a seat on unverified `dsh/lead` returns `HARNESS_NOT_VERIFIED`. Only the owner can run `verify-harness <harness> <role> --record` with real models.
3. **Antigravity/DSH current runtime capabilities**: `doctor` reports `DISPATCH UNAVAILABLE`, `WRITE_CONFINEMENT UNAVAILABLE`, `COMMAND_EXECUTION UNAVAILABLE`, `CONSULT_READ_ONLY UNKNOWN` for agy, and `MCP_ISOLATION NOT_GUARANTEED (sdk: manager row present)` / `PIPED_CHILD_PROCESSES UNKNOWN` for DSH. These are static/probe diagnostics; no live run was performed to identify whether/how they fail in practice.
4. **`owner-credential.test.ts` in the in-repo full suite**: result inconclusive because the run stalled on junction traversal and was cancelled; in isolation under one `node_modules` layer it failed with the 35 s timeout at 39.7 s elapsed; with `node_modules` one level above the project root it passed in 14.8 s.
5. **Session recovery / context reuse**: D30 explicitly defers resume; not implemented, so resume/queue wake modes and cache reuse could not be tested.
6. **Performance budgets (AC37 / NF01)**: no independent benchmark re-run; only existing focused tests (e.g. bounded inbox read) and logs exist.
7. **UI coverage**: only 1280×800, Chinese, light theme, headless Chrome; keyboard-only traversal, screen-reader semantics, dark theme, English locale, 50–200% zoom, mobile widths and OS notifications were not re-tested. `通知` in portable/browser is unavailable by design.
8. **Remote branches**: only `origin/main` (== HEAD `8a8da68`) and local refs were inspected for the two new deliverables; roughly dozens of historical remote branches were not individually fetched/tree-scanned for local paths. The local-path scan result below is for `origin/main`.

### 8.3 Problems that affected or limited testing

1. **F-10 junction traversal (largest impact)**: `npm test` started 19:46:37; first 31 files gave **292 pass / 1 fail** (`git.test.ts`), then `tests/owner-credential.test.ts` ran **>6.5 min** at ~100% CPU / ~500 MB with no output and was cancelled. Remaining 22 files run separately: **222 pass / 0 fail / 1 skipped** (223 tests, 248.5 s). Net observed: **515 passing cases (514 in-repo + 1 isolated pass), 1 real failure, 1 skipped**, plus in-place full `npm test` not completing. Root cause: test data dir contains `current-service` junction to repo root; `readdirSync({recursive:true})` follows junctions on Windows; repo has ~52,157 files / 3.28 GB including 27 worktree `node_modules` junctions (53 worktree dirs).
2. **F-01 red baseline**: `tests/git.test.ts:101` fails deterministically both in full run and isolated run (`Missing expected exception`); stale test versus real policy regression must be decided.
3. **Harness version drift & stale verification**: upgrades (Codex CLI `0.167.0`, Claude Code `2.1.335`, DSH `0.3.0-rc.3`, agy `1.5.16`) invalidated old records by launcher+version binding; DSH/agy doctor diagnostics above blocked real automation-seat configuration.
4. **Documentation drift**: `implementation-status.md` still dated 2026-12-07 / old release `0.1.0-ffd0f8f`; `README.md` dated 2026-11-09 / 105 tests; `local-development.md` describes old `check_profile_create` path. Agents could wrongly assume PR #57–#65 features are not implemented.
5. **Platform skip**: `tests/window-watch.test.ts` `window watch reports unsupported platforms without spawning a child` is skipped on Windows (expected platform-specific skip; that branch remains unexercised).
6. **Fragile test cleanup**: cancelled tests left `%TEMP%\agiledev-owner-rotation-UTFLNV` and 8 `agiledev-service-*` directories with junctions; cleaned by unlinking junctions first then removing dirs. Shared `node_modules` remained intact (`tsx`, `.pnpm`, `better-sqlite3` verified present).
7. **Audit-script assertion fixes (not product defects)**: the initial ad-hoc dynamic script mis-asserted `guide_get` return shape (object `{subject, sections}`, not string) and human-created child display title (includes `parent——` prefix, suffix in `titleSuffix`); both fixed before the final 45/45 run. The report's numbers reflect the final run.
8. **No paid model runs** were started by this audit, which caps all live-harness conclusions.

### 8.4 Remote repository, local paths, project records and test sets

- **Current commits:** `HEAD` = `origin/main` = `8a8da68da6f483ad9bd092dc877e715cab7b82d2`; `git ls-remote origin refs/heads/main` also reported `8a8da68…` at check time.
- **Audit deliverables are local-only:** `git status --short --branch` shows only two untracked files — [`docs/test-report-dsh-deepseek-flash-2026-12-17-0.1.0-8a8da68.md`](test-report-dsh-deepseek-flash-2026-12-17-0.1.0-8a8da68.md) and [`prototype/audit-2026-12-17-minimal-automation.html`](../prototype/audit-2026-12-17-minimal-automation.html). Neither is staged, committed or pushed; a `git for-each-ref` + `git ls-tree` scan of all local refs found neither path in any branch/tag/remote-tracking ref. No tracked file was modified by this audit.
- **Report content warning before publishing:** this report is intentionally stored locally with machine-specific evidence (e.g. `D:\Git\agiledev-hub\data`, `D:\QA\agileDev\audit-2026-12-17`, harness versions, verification-record summaries, username-bearing paths quoted in §8.4). If the owner wants it pushed to the remote, sanitize those local paths/machine state first. The prototype contains only fictional demo data and generic placeholders (`D:\Projects\old-audit`, `D:\Git\my-project`), no real credentials.
- **Tracked files at `origin/main`:**
  - No tracked `.sqlite`, `.sqlite-*`, `.db`, `.jsonl`, `.log`, transcript or credential JSON files; the only filename matching `credential` is `tests/owner-credential.test.ts` (test source, not real credentials).
  - Pattern scan for token-like strings (`ghp_…`, `sk-…`, `mcp.*`, `AGILEDEV_TOKEN=…` literal assignments) found **0** matching tracked files (pattern scan only, not absolute proof). This audit wrote no tokens to report/prototype.
  - **Pre-existing owner-local absolute paths already on `origin/main`:** [`docs/implementation-status.md`](implementation-status.md) lines **202, 204, 385, 387** reference local temporary paths with the Windows username:
    - L202 `C:/Users/canana/AppData/Local/Temp/agiledev-w2a-flow-fix-4f9ac44b00544c6bb1b7fb333838c05f`
    - L204 `C:/Users/canana/AppData/Local/Temp/agiledev-w2a-api-9c1e6b80b05f42949e9f17303c9e7886`
    - L385 `C:/Users/canana/AppData/Local/Temp/agiledev-w5-desktop-6c4020c2`
    - L387 `C:/Users/canana/AppData/Local/Temp/agiledev-w2b-api-77a8fc7c23714bf889c72075d6ed6cf4`
    These are references to retained private logs; the log contents themselves are not tracked. If username/local-path exposure is unwanted, sanitize these 4 references in a follow-up commit (WP-11).
  - [`AGENTS.md:12`](../AGENTS.md#L12) contains the policy path `D:\QA\agileDev\<issue or task>\` (team convention, not private data); [`prototype/round6.html:2405`](../prototype/round6.html#L2405) has a generic input placeholder `D:\Git\my-project` (not a real project path).
- **Ad-hoc test scripts and temp data:** every non-standard audit script, log, screenshot, scratch workspace and temporary fixture was under `D:\QA\agileDev\audit-2026-12-17\` or `%TEMP%\agiledev-*` created during the run and has been removed (QA scratch dir absent; junction links unlinked before removal; no audit node processes left). No ad-hoc test scripts were added to the repository; the only retained new files are the report and the reference prototype. Official repo test files were not changed.

### 8.5 Work packages for follow-up agents

Suggested order respects dependencies: service/test fixes first, spec decision before permission changes, real verification last (owner-run). Do not fabricate verification records, approvals, or QA evidence.

| WP | Finding(s) | Scope / files | Steps and verification |
| --- | --- | --- | --- |
| **WP-01** | F-01 | `src/workflow.ts` (`workspace_git_bind` guard around line 977), `tests/git.test.ts:89-113`, docs if policy changes | Decide policy: may an approved artifact-mode design survive first GitHub binding? If no, include approved artifact-mode issues in the reset guard; if yes, update test + document. Verify `node --import tsx --test --test-concurrency=1 tests/git.test.ts` passes. |
| **WP-02** | F-10 | `tests/owner-credential.test.ts` (secret-scan loop lines ~60-90) | Skip `current-service` junction and every symlink/junction in the scan (`lstatSync`/`Dirent.isSymbolicLink()`), or scan only files the test created. Verify `npm test` completes in-repo; clean temp fixtures reliably. |
| **WP-03** | F-02, F-03, F-07, F-11, F-04 policy | `docs/proposals/` new R3 minimal-mode proposal, `docs/product-spec.md`, `docs/acceptance.md` | Write and get accepted minimal-mode spec before code: exactly 3 human-only actions (confirm acceptance, delete parent requirement, delete workspace), what main agent may do (design approval, scope, triage, check runners, workspace creation?), acceptance digest/audit, grant/delegation rule, deletion semantics, whether resume is in scope. Record AC impact. |
| **WP-04** | F-03 | `src/contracts.ts` schema, `src/workflow.ts`, `src/agent-profiles.ts`, HTTP/MCP gate, UI cards + tests | Implement human-only `issue_delete` (top-level parent only, cascade preview, block live/uncertain runs, audit tombstone) and `workspace_delete` (owner-only, no live runs, explicit impact list). Keep absent from agent MCP catalog and denied in HTTP role gate. Revisit `grant_create` action `complete` if "confirm acceptance only user" must be absolute. |
| **WP-05** | F-05, §3.5 | `web/routes.ts`, `web/App.tsx`, `web/WorkspaceViews.tsx`, new automation component, locales/styles, web tests | Add Settings → Automation panel (master switch, seats limited to currently PASS pairs, model/effort, limits, pause reasons, `automation_resume`), plain-language per-requirement progress view, and three-destination shell per [`prototype/audit-2026-12-17-minimal-automation.html`](../prototype/audit-2026-12-17-minimal-automation.html). Hide keys/diagnostic paths behind audit details. Run `npm run check` + web tests. |
| **WP-06** | F-04 | `src/workflow.ts` (`issue_create` ~L1054-1078, `issue_update` ~L1302-1325), `src/planning.ts` if needed, tests | Validate child task criteria subset against current approved parent design and non-empty description at write time for agents (or immediately flag stale/incomplete scope), with clear domain errors; tests covering out-of-parent criterion, empty description, human vs agent rules. |
| **WP-07** | F-09 | `src/automation.ts`, `src/flow-driver.ts`, `src/inbox.ts`, tests | Either require at least worker+QA seats before `enabled:true` or consolidate missing-seat problems into one workspace pause/card; test pause card count. |
| **WP-08** | F-08 | `docs/implementation-status.md`, `README.md`, `docs/local-development.md`, `docs/product-spec.md` line ~156 | Sync status with HEAD PR #57–#65; distinguish implemented / controlled-test-verified / live-unverified (B35/AC64); refresh test counts/commands. |
| **WP-09** | F-06 | Owner machine (not code): hub data verification records; `src/harness.ts`, `src/verify-agy.ts`, DSH isolation docs | Owner runs `node dist/cli.js verify-harness <harness> <role> --record` for intended seats on current versions, restarts service, then confirms in Settings/Automation; investigate DSH `sdk: manager row present` MCP isolation and agy `DISPATCH UNAVAILABLE`/write-confinement diagnostics. Then run one real AC64 cross-harness scenario. Never hand-edit verification JSON to fake PASS. |
| **WP-10** | F-07 | Later spike (after R3/P5): `src/adapters.ts`, `src/runner.ts`, `src/seat-runs.ts`, verification | If session continuity/cache reuse is desired, verify resume flags for codex/claude/dsh/agy under isolation and define safe resume semantics; until then document fresh-run limitation. |
| **WP-11** | §8.4 remote hygiene | `docs/implementation-status.md` lines 202,204,385,387; report before any push | Sanitize the 4 `C:/Users/canana/...` local log references (replace with repo-relative/private-reference-free wording or remove). Before pushing this report, sanitize its local paths/machine-state evidence too. Optional cleanup of empty `%USERPROFILE%\.gemini\config\plugins\agiledev-*` directories. |
| **WP-12** | F-12, F-13, F-14 (+ minor notes) | `src/harness.ts:58`/`src/diagnostics.ts`, web bundle config/components, docs | Remove/derive `doctor` `executionVerified` from `HarnessVerifications`; add web code-splitting to address >500 kB chunk warning; document or revise title-rule asymmetry/no-reparenting if owner wants change. |

---

*End of report (last updated 2026-12-17 with §8 follow-up handoff).*
