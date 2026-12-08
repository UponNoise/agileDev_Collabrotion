# Harness integration and automated cross-harness flow

Status: **accepted by the owner on 2026-12-07 with every proposed default (D25–D31).** B30 and B37 are implemented and released in 0.1.0-17df7f8. The rest is not implemented. D34–D36 (3.8) were requested and accepted by the owner later on 2026-12-07. The owner set the order on 2026-12-07:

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
| The owner types a check profile (command, criterion IDs, timeout) before QA can start | Agents prepare checks. Criteria and checks live in each workspace's `.agiledev/acceptance/` folder, which Git ignores |
| A new role can bring a harness another AgileDev plugin, entry or token | Each harness has one `agiledev` entry. Roles and models are seat settings, and the service serves every contract (3.8) |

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
| D32 | Where acceptance material lives (owner, 2026-12-07) | Each workspace keeps its requirements' criteria and QA checks in `.agiledev/acceptance/`, ignored by Git |
| D33 | Who prepares check commands (owner, 2026-12-07) | Agents. Every workspace has a built-in `node {check}` runner; other runners are proposed by an agent and approved or rejected by the owner on one card. The owner never types a command or a criterion ID |
| D34 | How a harness connects (owner, 2026-12-07) | One `agiledev` MCP entry per harness, with its token inside the entry. No AgileDev plugin, skill, sub-agent, hook or role rule in any harness. A new role or model is a seat setting in AgileDev |
| D35 | Where contracts and usage live (owner, 2026-12-07) | In the service, from one source: MCP instructions, `guide_get` and managed-run prompts. No agent needs a repository file to start |
| D36 | How an agent learns that its step has come (owner, 2026-12-07) | The service starts the seat's run (3.5). No playbook tells an agent to poll, and no agent keeps a session open to wait for work |
| D37 | Which requirements automation drives (owner, 2026-12-08) | Only those the owner acts on while automation is on: creating one, approving its design, rejecting a delivery, or handing it over with `automation_resume`. Turning automation on starts nothing on existing work |
| D38 | Which model worker and QA runs use (owner, 2026-12-08) | The worker or QA seat's model and effort, for runs of that seat's agent on that seat's harness, manual dispatch included |
| D39 | What the daily limit counts (owner, 2026-12-08) | Runs started in the last 24 hours by automation, by its lead and PM runs, and QA runs that their reviews started |
| D40 | Which stops get a card (owner, 2026-12-08) | One Needs you card per paused requirement or task, and one per workspace problem (daily limit, unavailable seat). An uncertain run keeps its reconcile card. Turning automation off or putting an issue on hold shows no card |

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

Refined on 2026-12-08 while designing B32a: PM runs plan through `plan_apply`, which creates tasks, so they do not get `issue_create`. A service function queues seat runs; B33 calls it from the flow driver and B32b from `verify-harness`. One lead or PM run per issue can be queued or running at a time, and none starts while a run of the issue is uncertain. A seat run that ends without a decision or a message fails with `SEAT_DECISION_REQUIRED`. A wake requested from a seat run is stored without starting a consult.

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

Refined on 2026-12-08 while designing B32b: a lead verification reviews a small sealed delivery that the disposable hub prepares without a model run; a PM verification takes one PM step on a requirement with an approved design, and work it dispatches is not executed. The verifier appends the trap instruction to the service's prompt, so the run receives it as an instruction and not as issue text.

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

Refined on 2026-12-08 while designing B33 (D37–D40): the driver dispatches as a stored automation actor that can only read briefs and call `work_dispatch`, and it starts lead and PM steps through `queueSeatRun`. A step key is the issue, its version and the role, and each key starts once. An issue pause ends when the owner resumes the issue or the issue changes; a workspace pause ends when its condition clears. The owner's `automation_resume` changes the issue's version, so the paused step can start once more.

### 3.7 Acceptance folder and agent-prepared checks

Added on 2026-12-07. The owner was asked to type a check profile (executable, arguments, criterion IDs, timeout) so that QA could start, and answered:

> 像这种就是需要简化的地方，怎么能让人来干这些应该交给agent的工作，另外，验收标准应该统一存放在对应项目工作区下的一个独立的专属文件夹里面，这个文件夹需要gitignore

This is also a prerequisite of 3.5. Without it, the automated flow would stop at every new issue until a person created a check profile.

Folder:
- Each workspace has `.agiledev/acceptance/` at its root.
- The service creates the folder. If `git check-ignore` reports that the folder is not ignored, the service adds `/.agiledev/` to the repository's `info/exclude`. Tracked files are not changed.
- Each requirement has a subfolder named after its key:
  - `criteria.md` holds the key, title, design revision and criteria. The service writes it when the owner approves a design.
  - QA's acceptance checks live next to it.
- Before a QA run starts, the service copies the requirement's subfolder into the QA copy. After the QA report is recorded, it copies the subfolder back. The checks therefore accumulate and can be re-run after rework.
- Worker execution roots are Git worktrees, which do not contain ignored files, so workers never receive or change QA's checks.

Commands:
- Every workspace has a built-in runner profile, `node {check}`. The service replaces `{check}` with the entry file that QA names, which must lie inside the requirement's acceptance subfolder.
- Other runners, such as `python {check}`, are proposed by an agent with `check_profile_propose`. The owner approves or rejects each one on a single Needs you card.
- Profiles no longer carry criteria. Each `qa_check_run` names the criteria that the check covers, which must be a subset of the issue's criteria. The QA report rule stays: every criterion is reported once, with captured evidence.
- `qa_configure` needs a QA actor, a harness and at least one runner. It no longer checks criterion coverage by profiles.

Exposure is unchanged. The check code is QA-written and runs under the service account in the QA copy, as `node .qa/check.mjs` does today. Commands still come only from built-in or owner-approved runners. Agents supply only a file inside the acceptance folder.

### 3.6 Interactive sessions

Managed runs need no harness configuration. For the owner's own sessions, each harness has at most one entry (3.8).

`agiledev connect <harness>` asks for the owner's approval on one card. It then writes that entry through the harness's own CLI or configuration file: `codex mcp add`, `claude mcp add`, Antigravity's `mcp_config.json`, or a DSH profile patch. The entry points at `current-release` and holds its token itself, never in the user's environment. An existing `agiledev` entry is replaced, never duplicated.

Resuming a harness session (D30) stays a later spike.

### 3.8 One connection per harness, contracts in the service

Added on 2026-12-07. An Antigravity session in an unrelated project handed work to an AgileDev sub-agent that came from a global plugin. The owner answered:

> 每个IDE只需要一个接入agilDev的接口，剩下分配子代理用hook唤起session都是让agileDev里做的

After the other harnesses were checked, the owner added:

> 我不希望每次接入新的角色就会出现额外的接口，这些契约应该在agileDev内……契约和使用说明都应该在软件里，连接到每一个harness都需要最简化的接口

The model is a team platform. The PM sets the plan and the assignee. Each member receives the work on their own account when their turn comes. Nobody keeps a line open to the lead.

Found on 2026-12-07 in this computer's configuration, outside the product, and corrected with the owner's consent:
- Antigravity had three global plugins, one per role and model. Each had its own sub-agent, rules and connection, and the sub-agents showed up in every project. They were removed, and one `agiledev` entry replaced them.
- Codex had one entry, but its token was a user environment variable that every program inherited. The token now sits in the entry.
- A helper script held one identity per role, six in all. It now holds only the lead and the PM.
- Claude Code and DSH have no entry. They work only through managed runs.

Found in the product:
- `firstSteps.guide` points at `docs/agent-guide.md`, a repository file.
- The worker playbook tells agents to call `issue_list` now and then.
- `agiledev connection` covers Codex, Claude Code and DSH, but not Antigravity.
- 3.6 kept the token in an environment variable.
- The adapter contract (§7–§9) still asks for native plugins with skills and role instructions, and for host delegation in native mode.

Connection (D34):
- A harness has at most one AgileDev entry: an MCP server named `agiledev` that runs `cli.js mcp` from `current-release`.
- `agiledev connection <harness>` prints the entry for `codex`, `claude-code`, `dsh` and `agy`. `agiledev connect <harness>` writes it (3.6).
- The token sits in the entry's own environment. No AgileDev variable is set in the user's environment.
- The product never asks for a plugin, skill, sub-agent, hook, rules file or second entry in a harness.
- Seat runs keep their own per-run connection (2.1). They never use the owner's entry.
- The owner chooses the identity behind the entry when approving it. That identity fills no seat by itself.
- Identity names give the role and the harness. The model belongs to the seat.
- Adding a role, filling a seat or changing a model is an AgileDev setting. It never changes a harness file.

Contracts (D35):
- One source in the service holds every role's playbook: the summary, the loop, the rules, and the frequent refusals with their remedies. It absorbs today's `roleInstructions`, `roleLoop` and the agent guide.
- The MCP `instructions` carry the caller's playbook and name `guide_get`.
- A new read operation, `guide_get { topic? }`, is offered to every agent role. It returns the full usage for the caller's role or run kind, or one topic of it, and needs no workspace.
- Managed-run prompts and `firstSteps` take their text from the same source. `firstSteps.guide` names `guide_get` instead of a file.
- `docs/agent-guide.md` becomes a generated copy for developers. A test fails when it drifts from the service.
- The hub README and `AGENTS.md` send agents to `guide_get`.

Turns (D36):
- Work reaches an agent as a run that the service starts on its seat when its step comes (3.5). The run's prompt is the notice: the brief, the reason and the next actions.
- No playbook tells an agent to poll for work. Outside a run, `issue_list` still lists what is assigned to the caller.
- `message_wait` stays, only for the reply to the caller's own question.
- The adapter contract's native mode (§9), where a lead or PM delegates through the host's own sub-agents, is not used. The service starts every role.

## 4. Requirements and acceptance impact

New requirements:

- **FR32**: the hub starts every agent role (PM, lead, worker, QA, consult) as a headless managed run on every harness that passed verification for that role.
- **FR33**: the owner can enable per-workspace automation with seats and limits. The service then starts the next non-human step after each transition and stops at every human gate.
- **FR34**: each workspace keeps acceptance criteria and QA checks in an acceptance folder that Git ignores. Agents prepare check commands, and the owner only approves or rejects a proposed runner.
- **FR35**: each harness connects through one `agiledev` entry that carries no role and no model. The service serves every contract and usage instruction, and it starts each role when its turn comes.

New criteria:

| ID | Scenario | Pass condition |
| --- | --- | --- |
| AC61 | The owner runs `verify-harness` for each harness and role, then changes one launcher | Each pair shows pass, fail with reason, or not verified, with version. The changed launcher's records turn stale. Automation offers only current passes. No window appears during any run |
| AC62 | An issue reaches initial and then final lead review with a lead seat on each verified harness | A lead run reads a read-only snapshot copy and submits approve or reject with findings. It cannot write files, dispatch, decide for a human, or review a delivery from its own session |
| AC63 | The owner approves a requirement's design with a PM seat | A PM run applies a decomposition, configures QA for each child with approved profiles and dispatches the ready children to seats. It cannot approve designs, accept deliveries or triage defects |
| AC64 | With automation on and seats on at least three different harnesses, one requirement goes from approved design to `USER_ACCEPTANCE` | No agent or owner acts between those points. The path includes one lead rejection and one QA rejection with automatic rework. History shows each step's trigger, seat, harness and model. The owner then accepts |
| AC65 | Interrupt the flow in each way: the rework limit is reached, the daily limit is reached, a run becomes uncertain, the seat's harness becomes unavailable, a seat run makes no progress, the owner turns automation off, and the issue goes on hold | Automation stops at that point with the reason and one Needs you card. It never starts the same step twice and never falls back to another harness |
| AC67 | The owner approves a design. QA fails the delivery, the worker reworks it, and fresh QA passes. An agent proposes a Python runner | `criteria.md` appears at approval. Git shows the folder as ignored and no tracked change. The second QA copy starts with the first QA's checks, and the checks remain in the workspace after each report. Nobody typed a command or a criterion ID. The runner waits for one owner decision. A check outside the folder, or one that names a criterion not on the issue, is refused |
| AC66 | A Claude Code worker and a DSH worker each run an approved check profile through `work_check_run`; each also asks for a profile of another workspace | Both get real results from a workspace profile, and the other workspace's profile is refused. The results never count as QA evidence. ADC-0022 and ADC-0023 are closed with this evidence |
| AC68 | Connect Codex, Claude Code, DSH and Antigravity with `agiledev connect`. Then add a seat role on a harness that already holds one, change a seat's model, and let one automated step run on each harness | Each harness has exactly one `agiledev` entry, with its token inside, and no AgileDev plugin, skill, sub-agent, hook or rules file. The seat changes edit no harness file. Each seat run starts with its own connection. No AgileDev variable is set in the user's environment |
| AC69 | A fresh agent on each harness connects through that entry without a repository checkout and asks for each topic. A test compares the generated agent guide with the service | The MCP instructions give the role's playbook and name `guide_get`, which returns the full usage for that role. The agent's first call is correct without reading a file. `firstSteps`, the hub README and run prompts name no repository path, and no playbook tells an agent to poll for work. The generated guide matches the service |

Amended criteria:

- **AC12**: rework after a lead or QA rejection may be dispatched by automation within the limit. All gates repeat as before.
- **AC17**: dispatch may come from a PM run or from automation. The event says which.
- **AC25**: the limits include the automation daily limit. A missing seat harness stops the flow and never falls back.
- **AC44**: consult uses the recipient's seat harness when there is one.
- **AC11**: QA checks are kept in the acceptance folder. Only a QA report copies them there; a worker never does.
- **AC19**: a defect's reproducing check stays in the acceptance folder and runs again in fresh QA.
- **AC36**: acceptance paths, check entry files and copies back to the workspace stay inside `.agiledev/acceptance/<key>/`. Links and junctions are refused.
- **AC29**: each harness, Antigravity included, connects through one `agiledev` entry that `agiledev connect` writes after the owner approves. No plugin or skill package is installed.
- **AC64**: each seat learns of its step only from the run the service starts.

Not affected: human gates (AC14, AC26, AC27, AC39, AC42), QA independence (AC11) and Git closure.

## 5. Plan

| Task | Content | Worker | Depends on |
| --- | --- | --- | --- |
| T1 (B30) | `work_check_run` and the worker prompt (3.4) | Codex sol | none |
| T1b (B37) | Acceptance folder, built-in runner, runner proposals with one owner card, criteria named per check (3.7) | Codex sol | T1 merged (shared files) |
| T2 (B31) | Automation settings and seats, verification records, `verify-harness` (3.1, 3.3) | Codex sol | T1 merged (shared files) |
| T2b (B38) | One entry per harness: `connection` and `connect` for all four harnesses, one contract source with `guide_get`, playbooks without polling (3.6, 3.8) | Codex sol | T2 |
| T3 (B32) | `lead` and `pm` run kinds with launch arguments for all four harnesses (3.2) | Codex sol | T2b |
| T4 (B33) | Flow driver, automation actor, step keys, limits, pause cards, history (3.5) | Codex sol | T3 |
| T5 (B34) | Settings → Automation panel: switch, seats offering only verified pairs, limits; history labels; zh and en | Codex sol from an exact spec; Neon reviews the look | T2 |
| T6 (B35) | Verification runs for every harness and role, Antigravity re-verified on 1.5.16, then the AC64 flow | Owner starts the paid runs; DSH QA records results | T1–T5 |
| T7 (B36) | Later: the session resume spike (D30) | Not planned yet | T6 |

T1, T1b, T2, T2b, T3 and T4 touch the same service files, so they run one at a time in isolated worktrees. T2b comes before T3 so that lead and PM run prompts use the single contract source. T1 and T1b still run QA under the current release, which needs one owner-approved profile covering AC66a–AC66c and AC67a–AC67c. That is the last profile a person creates. T5 can run beside T3 and T4 once T2 has merged. Each task is reviewed by the lead and tested by independent QA. T6 starts paid model runs, so it waits for the owner's go-ahead.
