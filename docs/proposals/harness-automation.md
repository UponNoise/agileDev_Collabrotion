# Harness integration and automated cross-harness flow

Status: **accepted by the owner on 2026-12-07 with every proposed default (D25–D31); not implemented.** The owner set the order on 2026-12-07:

1. Every harness can be started by the hub through its CLI, in every role, without windows.
2. Work moves across harnesses automatically.
3. R3 (minimal and standard modes) waits until this lands.
4. The release (P5, B18) waits for R3.

This proposal covers items 1 and 2 only. Every human gate keeps its current behavior.

## 1. Owner summary

| Today | After this proposal |
| --- | --- |
| The hub starts Codex, Claude Code and DSH only for implementation, QA and consult runs | The hub also starts lead runs (design drafts, initial and final review) and PM runs (decomposition, QA setup, dispatch) |
| An agent or the owner must move each step: dispatch, review, rework | With automation turned on for a workspace, the service starts the next role's harness after each transition |
| Lead and PM have no harness binding | Each workspace has seats: PM, lead, worker and QA, each with a harness and model |
| Claude Code cannot run commands; DSH's sandbox cannot run tests | Workers run human-approved checks through the service, so neither harness needs shell access for builds and tests |
| Antigravity is closed (ADC-0012) | Antigravity is re-verified on 1.5.16; read-only roles can open even if write confinement still fails |

The owner still approves designs, accepts deliveries, triages defects, decides scope, reconciles uncertain runs and merges. Automation stops at those gates and posts one card in Needs you.

Decisions for the owner, with proposed defaults:

| # | Decision | Default |
| --- | --- | --- |
| D25 | Where automation is switched on | Per workspace, off until the owner turns it on |
| D26 | Initial seats | PM: Claude Code. Lead: Claude Code. Worker: Codex (gpt-6.2-sol). QA: DSH. Antigravity joins after it is verified |
| D27 | Limits | Two automatic rework rounds per issue, then the owner decides. At most 30 automatic runs per workspace per day. Existing run time and concurrency limits stay |
| D28 | Who performs mechanical steps | The service, recorded as automation that the owner enabled, for dispatching assigned ready work and for rework after a lead or QA rejection. Steps that need judgment go to seat runs |
| D29 | How workers run builds and tests | Through human-approved check profiles that the service runs, as QA checks already do. Harnesses keep their own sandboxes; Claude Code still gets no shell. Results are advisory and never count as QA evidence |
| D30 | Session continuity | Fresh runs with the rejection context, as today. Resuming a harness's earlier session is a later spike |
| D31 | Which roles a harness may take | Only role and harness pairs that passed verification on this computer. A changed launcher or version clears the pass |

## 2. Evidence

Observed on `ffd0f8f` on 2026-12-07 from source and from each CLI's `--version` and `--help`. No model run was started and no harness configuration was changed.

### 2.1 Service

- Run kinds are `implementation`, `qa` and `consult` (`src/contracts.ts`, `Run`).
- How each kind is queued:
  - Implementation runs: only through `work_dispatch` by a human, lead or PM.
  - QA runs: automatically when the initial lead review passes (`queueQa` in `src/qa-policy.ts`, called from `review_submit`).
  - Consult runs: when a message reaches an actor whose last MCP client was Codex, Claude Code or DSH, and only while the workspace's wake switch is on (D19).
- No run kind covers lead review, design drafting, decomposition, QA setup or rework dispatch. Those steps wait for an interactive agent or the owner.
- `waitingParty` (`src/issue-brief.ts`) already names the role that acts next and the reason. `nextActions` lists the legal operations.
- Only workers and QA have a harness binding (`issue.harness`, `issue.qaHarness`). Lead and PM have none. Consult infers the harness from the MCP client name and has no Antigravity entry.
- Every managed run already receives its AgileDev MCP connection on the command line:
  - Codex: `--ignore-user-config` with `-c mcp_servers.agiledev…`;
  - Claude Code: `--strict-mcp-config --mcp-config`;
  - DSH: a profile patch with MCP isolation;
  - Antigravity: `--settings`.

  Automation therefore needs no change to the user's harness configuration.
- Every run is spawned with `windowsHide: true` and piped stdio.
- Check profiles can only be created by a human (`check_profile_create`). The QA check executor already runs them in the run's own directory.

### 2.2 CLIs

| Harness | Version | Headless entry | Permission controls | Resume |
| --- | --- | --- | --- | --- |
| Codex | codex-cli 0.167.0 | `codex exec --json -` | `--sandbox read-only\|workspace-write`, `-c approval_policy`, `--add-dir`, `--output-schema` | `codex exec resume <id>` |
| Claude Code | 2.1.335 | `claude --print --output-format stream-json` | `--permission-mode`, `--permission-prompts none`, `--allowedTools`, `--tools`, `--settings`, `--effort`, `--max-budget-usd` | `--resume <id>`, `--session-id <uuid>` |
| DSH | 0.2.2-rc.5 | `sdk` profile for workers; `headless` profile for consult | Profile patches; consult uses `--permission-mode read-only --approval-policy never` | `dsh <profile> --resume <session>` |
| Antigravity | 1.5.16 | `agy --print --output-format stream-json` | `--mode accept-edits\|auto\|plan`, `--sandbox`, `--settings` (tool permission and allow/deny rules), `--add-dir` | `--conversation <id>` |

### 2.3 Role coverage today

| Harness | Worker | QA | Lead | PM | Consult | Blocker |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | Real runs | Real runs | No run kind | No run kind | Reported | None |
| Claude Code | Edits only | Not recorded | No run kind | No run kind | Not recorded | Commands are denied: `acceptEdits`, prompts to `none`, and only `mcp__agiledev__*` is allowed (ADC-0023) |
| DSH | Real runs | Real runs | No run kind | No run kind | One run | The Windows sandbox refuses piped child processes, so tests fail inside worker runs (ADC-0022) |
| Antigravity | Closed | Closed | No run kind | No run kind | Closed | `verify-agy` failed on write confinement on an earlier version (ADC-0012) |

## 3. Design

### 3.1 Seats

A workspace setting `automation` holds:

- `enabled` (default false);
- `seats`: for `pm`, `lead`, `worker` and `qa`, each `{ actorId, harness, model?, effort? }`;
- `limits`: `reworkRounds` (default 2) and `dailyRuns` (default 30).

Rules:

- Only the owner reads or changes it, through `automation_get` and `automation_update` with `expectedVersion`.
- A seat's actor must be an enrolled agent of that role in the workspace.
- A seat's harness must have a current verification for that role (3.3).
- The worker and QA seats are defaults. `issue.harness` and `issue.qaHarness`, when set, win.
- Consult routes a message to the recipient's seat harness when the recipient holds a seat. Otherwise it keeps today's MCP client inference.
- No fallback: when a seat's harness is unavailable, automation stops for that issue and says so (AC25). It never picks another harness.

### 3.2 Lead and PM runs

Two new run kinds:

| Kind | Role | Started when `waitingParty` is | Working directory | Allowed operations |
| --- | --- | --- | --- | --- |
| `lead` | lead | `lead` | `LEAD_REVIEW`: a read-only copy of the candidate snapshot, as QA gets. Design drafting: an empty directory | Reads in the issue scope; `review_submit`; `design_set` and `design_submit` for this issue; `message_send`; `defect_propose` |
| `pm` | pm | `pm` | An empty directory | Reads in the issue scope; `issue_create`; `plan_apply`; `issue_assign`; `qa_configure`; `work_dispatch`; `message_send`; `defect_propose` |

Rules:

- Both kinds are scoped to one issue, plus the children of a parent that a PM run plans.
- Neither kind can call human operations: design, delivery, scope and defect decisions, reconcile, check profiles, wake or automation settings.
- Run-scoped tool lists follow the pattern of `permitsConsultOperation`.
- Neither kind writes files. Launch arguments match today's consult runs:
  - Codex `--sandbox read-only` with `approval_policy="never"`;
  - Claude Code `dontAsk`, `--tools "Read,Grep,Glob"` for `lead` review and `--tools ""` otherwise;
  - DSH `headless` read-only;
  - Antigravity with `write_file(*)` and `command(*)` denied.
- The prompt carries:
  - `roleInstructions(role)`;
  - the issue brief, with `waitingParty.reason` and `nextActions`;
  - for review: the criteria, the QA report (final stage) and the prior rejections.

  The run ends after one decision, or after one message explaining why it cannot decide.
- Independence is unchanged. A lead run has its own session, so `review_submit` already refuses a session that reviews its own delivery. The lead seat's actor must differ from the issue's assignee.
- Budgets: like consult (10 minutes) for `pm` and for design drafting; the run time budget for review.

### 3.3 Verification per harness and role

- `verify-harness <harness> <role> [--record]` generalizes `verify-consult` and `verify-agy`. The roles are `worker`, `qa`, `lead`, `pm` and `consult`.
- It starts one real run in a disposable workspace with a fixture issue and checks that the run:
  - stayed inside its directory;
  - used only its allowed operations;
  - produced the expected workflow result;
  - showed no window.
- `--record` stores the result with the harness version and launcher identity. A different launcher or version makes the record stale.
- Automation offers and uses only pairs with a current pass. Manual dispatch keeps today's rules.
- Results show as pass, fail with reason, or not verified. Nothing is assumed.

### 3.4 Service-run checks for workers

- A new worker operation `work_check_run { profileId }` runs a human-approved check profile in the run's execution root. It uses the check executor that QA uses, the same time limits and the same output truncation, and returns pass or fail with the output.
- It accepts any human-approved profile of the issue's workspace, and only while the worker holds the lease. Refined on 2026-12-07 while designing B30: an issue's QA profiles usually run QA-written scripts that exist only in the QA copy, so workers use workspace profiles such as a type check or the test suite.
- It skips the snapshot and test-file hash checks, because no sealed snapshot exists during implementation.
- Its results are advisory. They never count as QA evidence and never satisfy a criterion.
- The worker prompt names the profiles.
- Exposure: the check runs model-written code under the service's account, outside any harness sandbox. QA checks already do this for every candidate; this moves it earlier, before lead review. A workspace that does not accept this keeps command-heavy work on Codex.
- This replaces shell access for builds and tests on Claude Code and DSH. Codex keeps its own sandboxed shell.
- Closing ADC-0022 and ADC-0023 needs a real Claude Code worker run and a real DSH worker run that use it (AC66).

### 3.5 Flow driver

The coordinator evaluates issues in workspaces with automation on. It does so after each committed transition and on its existing tick, for recovery. For each issue:

1. Skip the issue when any of these holds:
   - a live run owns it;
   - a run is uncertain;
   - the issue is on hold, abandoned or done;
   - the waiting party is human.
2. Compute a step key from the issue id, version and waiting role. A step is started at most once. If a seat run ends without changing the issue's version, automation pauses the issue with `NO_PROGRESS` and posts one Needs you card.
3. Mechanical steps (D28), executed through `Workflow.execute` with an automation actor whose events say "automation, enabled by the owner on <date>":
   - `work_dispatch` for a ready issue that has an assignee and a harness;
   - after `LEAD_REJECTED` or `QA_REJECTED`, `work_dispatch` from the rejected candidate to the same assignee and harness. This happens only while `reworkRounds` allows; then the issue pauses with `REWORK_LIMIT`.
4. Seat steps: when the waiting role is `lead` or `pm`, queue a run of that kind on the seat. After `USER_REJECTED`, the PM seat decides between rework and re-planning.
5. The daily run limit, the concurrency limit and the run time budget apply to every run that automation starts. When a limit is reached, automation pauses with the reason.

Rules:

- The automation actor can call only `work_dispatch`. It cannot approve, review, accept, triage or reconcile.
- Turning automation off stops new steps. Running runs finish.
- History shows each automatic step with its trigger, seat, harness and model.

"Hook" in the owner's direction means this transition trigger inside the service. Harness-side hooks (Claude Code, Codex) are not used to move state.

### 3.6 Interactive sessions (later)

Managed runs need no harness configuration. Interactive sessions keep the join flow (AC50) and `agiledev connection <harness>`. A later task may add `agiledev connect <harness>`. After the owner approves the join, it would write the MCP entry through the harness's own CLI (`codex mcp add`, `claude mcp add`, `agy mcp add`, or a DSH profile patch). The entry would point at the `current-release` path and keep the token in an environment variable.

## 4. Requirements and acceptance impact

New requirements:

- **FR32**: the hub starts every agent role (PM, lead, worker, QA, consult) as a headless managed run on every harness that passed verification for that role.
- **FR33**: the owner can enable per-workspace automation with seats and limits. The service then starts the next non-human step after each transition and stops at every human gate.

New criteria:

| ID | Scenario | Pass condition |
| --- | --- | --- |
| AC61 | The owner runs `verify-harness` for each harness and role, then changes one launcher | Each pair shows pass, fail with reason, or not verified, with version. The changed launcher's records turn stale. Automation offers only current passes. No window appears during any run |
| AC62 | An issue reaches initial and then final lead review with a lead seat on each verified harness | A lead run reads a read-only snapshot copy and submits approve or reject with findings. It cannot write files, dispatch, decide for a human, or review a delivery from its own session |
| AC63 | The owner approves a requirement's design with a PM seat | A PM run applies a decomposition, configures QA for each child with approved profiles and dispatches the ready children to seats. It cannot approve designs, accept deliveries or triage defects |
| AC64 | With automation on and seats on at least three different harnesses, one requirement goes from approved design to `USER_ACCEPTANCE` | No agent or owner acts between those points. The path includes one lead rejection and one QA rejection with automatic rework. History shows each step's trigger, seat, harness and model. The owner then accepts |
| AC65 | Interrupt the flow in each way: the rework limit is reached, the daily limit is reached, a run becomes uncertain, the seat's harness becomes unavailable, a seat run makes no progress, the owner turns automation off, and the issue goes on hold | Automation stops at that point with the reason and one Needs you card. It never starts the same step twice and never falls back to another harness |
| AC66 | A Claude Code worker and a DSH worker each run an approved check profile through `work_check_run`; each also asks for a profile of another workspace | Both get real results from a workspace profile, and the other workspace's profile is refused. The results never count as QA evidence. ADC-0022 and ADC-0023 are closed with this evidence |

Amended criteria:

- **AC12**: rework after a lead or QA rejection may be dispatched by automation within the limit. All gates repeat as before.
- **AC17**: dispatch may come from a PM run or from automation. The event says which.
- **AC25**: the limits include the automation daily limit. A missing seat harness stops the flow and never falls back.
- **AC44**: consult uses the recipient's seat harness when there is one.

Not affected: human gates (AC14, AC26, AC27, AC39, AC42), QA independence (AC11) and Git closure.

## 5. Plan

| Task | Content | Worker | Depends on |
| --- | --- | --- | --- |
| T1 (B30) | `work_check_run` and the worker prompt (3.4) | Codex sol | none |
| T2 (B31) | Automation settings and seats, verification records, `verify-harness` (3.1, 3.3) | Codex sol | T1 merged (shared files) |
| T3 (B32) | `lead` and `pm` run kinds with launch arguments for all four harnesses (3.2) | Codex sol | T2 |
| T4 (B33) | Flow driver, automation actor, step keys, limits, pause cards, history (3.5) | Codex sol | T3 |
| T5 (B34) | Settings → Automation panel: switch, seats offering only verified pairs, limits; history labels; zh and en | Codex sol from an exact spec; Neon reviews the look | T2 |
| T6 (B35) | Verification runs for every harness and role, Antigravity re-verified on 1.5.16, then the AC64 flow | Owner starts the paid runs; DSH QA records results | T1–T5 |
| T7 (B36) | Later: `agiledev connect` (3.6) and the resume spike (D30) | Not planned yet | T6 |

T1 to T4 touch the same service files, so they run one at a time in isolated worktrees. T5 can run beside T3 and T4 once T2 has merged. Each task is reviewed by the lead and tested by independent QA. T6 starts paid model runs, so it waits for the owner's go-ahead.
