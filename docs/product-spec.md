# Product specification 0.1

Status: **proposed; awaiting user design acceptance**. Owner: product lead. Baseline date: 2026-11-04. Scope: P1–P5 local MVP, with a P6 extension direction.

## 1. Product outcome

Let one person or a small team coordinate multiple coding agents with the discipline of a mature development organization: clear requirements, explicit ownership, controlled handoffs, independent checks, durable decisions, and evidence-backed completion.

The product is a workflow control plane attached to existing harnesses. Humans use a visual web workspace. Agents use compact tools that supply the next valid action and the missing evidence. Both operate on the same records and policies.

Initial operating envelope: one local service, one human owner, multiple logical workspaces, and up to four active worker/QA runs on one machine. Small teams can use the same reviewed records and exports; separate remote human accounts and shared hosting are P6. Runtime subscriptions/model calls remain those of the chosen harness.

## 2. Actors and responsibility

| Actor | Accountability | Boundary |
| --- | --- | --- |
| Human user/owner | Approve design, accept delivery, authorize exceptional lifecycle actions | The final source of human decisions |
| Product lead / main agent | Discuss requirements, own design, perform initial and final product review, coordinate user acceptance | Cannot manufacture user approval or its own independent QA result |
| PM agent | Decompose, maintain scope coverage, prioritize, assign, schedule, and dispatch work | Cannot change approved scope or force-close work without the relevant human authority |
| Worker/subagent | Implement an assigned, approved work packet and provide evidence | Cannot accept its own work or another role's gate |
| QA agent | Independently derive/execute checks and report defects at a specific artifact snapshot | Must use a different run/session and scoped role from the implementing worker |
| Workflow service | Enforce rules, serialize mutations, retain audit history, compute gaps | Does not infer a pass from reassuring prose or process exit alone |

Roles are assignments in the product, not model names. The same model may serve different roles in separate sessions. Product lead and PM may share a human-operated host session if explicitly configured; worker and QA runs for an issue cannot share an execution identity.

## 3. Information hierarchy

```text
Local installation
  Workspace (logical project; a validated local project folder, with optional GitHub binding)
    Requirement (top-level parent; accountable product lead)
      Sub-requirement (optional module; 子需求)
        Sub-requirement (optional feature; 子需求)
          Sub-requirement (leaf task; 子需求)
      Defect record (linked to the affected issue; FR28)
```

Workspace is a container, not an artificial requirement that must close every time the project ships. Each workspace is registered from an existing local project folder (a Git repository root or a plain directory). In the desktop UI, a GitHub `origin` is bound automatically for commit verification when present; other Git repositories (such as UGit or local repositories) and plain folders are accepted and use local snapshot delivery. Each real requirement is a top-level parent inside its workspace partition. Requirements support up to four hierarchy levels (root plus three sub-requirement levels); deeper nesting is rejected. An issue without children can execute as a leaf, and an intermediate requirement such as a module can be dispatched directly, covering its in-scope descendants. An intermediate requirement rolls up once all its in-scope children are DONE; a root requirement completes automatically after all its in-scope children are DONE only when its auto-rollup option is set and it has no integration criteria. In the Chinese interface child issues are called 子需求 and their parents 父需求. Defects (FR28) and iterations (FR15) are separate records that reference issues; neither adds a hierarchy level.

Each item has an immutable ID, workspace-local display key, stable URL, title, Markdown description, requirement/design revision references, acceptance criteria, state, product owner, optional assignee, priority, optional dates and iteration membership, dependencies, evidence, and an append-only activity history.

## 4. Requirements

Priority `M` means mandatory for the P5 MVP; `L` means later. Acceptance IDs refer to [the catalogue](acceptance.md).

| ID | Priority | Requirement | Verification |
| --- | --- | --- | --- |
| FR01 | M | Discover the active harness workspace through supported context; partition issues by validated workspace and allow explicit selection when discovery is unavailable | AC01, AC02 |
| FR02 | M | Create requirements and tasks manually or through agent tools; creation always starts at `NOT_STARTED`, with nullable assignee and schedule | AC03 |
| FR03 | M | Store versioned requirements/designs with readable diffs, review requests, and human approval bound to an exact revision | AC04, AC05 |
| FR04 | M | Block execution until the approved parent design, task readiness, and valid assignment conditions are met | AC06 |
| FR05 | M | PM decomposes requirements, maps every approved criterion to one or more tasks or explicit integration checks, and manages dependencies | AC07, AC08 |
| FR06 | M | Enforce the `[Type] Area: action -> outcome` suffix convention for agent-created or agent-renamed sub-requirements, let the human owner name sub-requirements freely, and preserve parent-title lineage when titles change | AC09, AC60 |
| FR07 | M | Enforce the states, two lead-review stages, QA gate, rejection routes, hold/abandon rules, and user acceptance defined in the workflow | AC10–AC13 |
| FR08 | M | Human-authorized lead/PM lifecycle actions use scoped, revocable grants; a grant cannot bypass closure evidence. A lead/PM may request an abandon grant, which only the owner can approve | AC14, AC59 |
| FR09 | M | Claim work atomically, isolate concurrent workers, preserve ownership, and reject stale updates | AC15, AC16 |
| FR10 | M | Dispatch approved assignments through verified harness adapters, record real run IDs, and expose honest queued/running/uncertain outcomes | AC17, AC18 |
| FR11 | M | QA runs independently from the implementer and produces criterion-level results and reproducible defects | AC11, AC19 |
| FR12 | M | Bind implementation, test, lead, QA, and human acceptance evidence to the reviewed requirement/artifact revision | AC05, AC20 |
| FR13 | M | Require a final immutable, repository-verified commit link before Git-backed work reaches `DONE`; preserve non-Git evidence without fabricated commits | AC21–AC23 |
| FR14 | M | Give each item a stable direct URL, searchable key, parent links, documents, and complete transition/decision history | AC09, AC24 |
| FR15 | M | Support backlog/dependencies, optional estimates/dates, optional iteration records with versioned complete membership and atomic close/carry-over/adoption dispositions, and bounded concurrency. R2 defers iteration web views, charts, export and adoption UI until after P5 | AC08, AC25, AC40 |
| FR16 | M | Visual desktop/browser workspace with left sidebar navigation (待我决策 / 需求池 / 运行记录, with 设置 at the bottom), workspace tabs in the 需求池, list and six-cell board views, a right-side issue panel with collapsible overview sections and session transcripts, decision cards, and settings including automation | AC26, AC27, AC56–AC58 |
| FR17 | M | Compact agent tools return scoped work packets, legal next actions, and concrete blocker reasons without requiring UI automation | AC28 |
| FR18 | M | Codex, DSH, and Claude Code can all operate the same workspace data through documented installation/configuration paths | AC29, AC38 |
| FR19 | M | Provide an embedded plugin review/overview surface where verified, plus a browser fallback on every target; disclose the actual supported surface | AC30 |
| FR20 | M | Parent completion requires successful in-scope children and the selected integration rule; abandoned work cannot masquerade as delivered scope | AC31, AC32 |
| FR21 | M | Retain audit actors, reasons, timestamps, approvals, runs, and changed fields; export records and restore consistent backups | AC24, AC33 |
| FR22 | M | Find missing criteria, unassigned/unscheduled work, blocked dependencies, expired ownership, stale approvals, missing commits, repeated rework, aging human decisions, overdue iterations, untriaged or escaped defects, and stale waivers | AC34 |
| FR23 | M | Handle restart, transport retry, duplicate callbacks, interrupted runs, and external Git outages without false completion or duplicate dispatch | AC18, AC35 |
| FR24 | M | Keep issue data/evidence local and workspace-scoped by default; protect human approval channels and exclude private records from public repository sync | AC14, AC36 |
| FR25 | L | Optional GitHub/Jira/Linear issue projection with explicit field ownership and synchronization policy | Separate P6 spec |
| FR26 | L | Shared server, multiple human accounts, workspace membership, remote runners, and remote notification channels such as chat, email, or webhooks; local desktop signals belong to FR27 | Separate P6 spec |
| FR27 | M | Derive the human inbox from exact authoritative targets with first-unresolved ages and accepted-ready completion actions; provide complete readable evidence for each decision; local signals never decide unseen/changed items. R2 withdraws batch acceptance and operating-system notifications | AC14, AC22, AC39 |
| FR28 | M | Track QA/user/escaped defects with human triage of agent proposals on a Decisions card; let a QA pass carry MINOR findings that a person acknowledges by accepting the delivery digest; carry rejection reasons and findings into rework and re-test. R2 defers versioned QA/decision defect sets, explicit per-defect verification and separate MINOR waivers until after P5 | AC19, AC20, AC41 |
| FR29 | M | Present each human decision on one card with the content it needs, in plain language, with exact identifiers under audit details; require a reason only for negative decisions; bind exact revisions, digests and the visible risk set, and present any change again | AC42, AC14, AC39 |
| FR30 | M | Advertise tools by role, describe every operation and property, return briefs with remedies and exact next-action arguments, and make designs, decision reasons and prior rejections readable to the agents that need them | AC43, AC28 |
| FR31 | M | Let agents exchange issue-scoped messages and, where the owner allows it, start bounded consult sessions in another harness; messages carry no authority, are visible per message, and never cross the worker–QA independence wall | AC44, AC11, AC14 |
| FR32 | M | Start every agent role (PM, lead, worker, QA, consult) as a headless managed run, without windows, on each harness that passed verification for that role on this computer, and report every other pair as not verified | AC61, AC62, AC63, AC66 |
| FR33 | M | Let the owner enable per-workspace automation with seats and limits; the service then starts the next non-human step after each transition, stops at every human gate and limit, and never falls back to another harness | AC64, AC65, AC12, AC17, AC25, AC44 |
| FR34 | M | Keep each workspace's acceptance criteria and QA checks in an acceptance folder that Git ignores; agents prepare check commands, and the owner only approves or rejects a proposed runner | AC67, AC11, AC19, AC36 |
| FR35 | M | Connect each harness through one `agiledev` entry that carries no role and no model, serve every contract and usage instruction from the service, and start each role when its turn comes instead of having agents wait | AC68, AC69, AC29, AC64 |

## 5. User journeys

### Discuss, design, and approve

The user describes a need in an existing harness. The lead binds the workspace, creates one or more unstarted parent issues, and writes a design containing problem, users, goals, non-goals, solution, risks, and measurable acceptance criteria. The user sees the exact revision and approves or requests changes. A changed scope cannot inherit an old approval.

### Plan now, execute later

Before design approval, lead/PM may prepare draft tasks. PM can leave all tasks unassigned and unstarted, assign priorities and dates later, and submit a decomposition for review. Approval enables only ready tasks whose dependency and resource conditions pass. It does not start all work immediately or imply unlimited model spending.

### Deliver with handoffs

PM dispatches separate work packets. Workers claim tasks and implement in isolated execution directories. Each submission goes through initial lead review, QA, final lead review, and human acceptance. The right-side issue panel explains who owns the next action and why a transition is blocked. Failed reviews return to the responsible worker with actionable evidence.

### Inspect gaps

The owner sees blockers and waiting parties in each issue's status, the decision inbox, and the gap listing. Gaps cover specification, ownership, schedule, dependencies, evidence, and review capacity; each links to the exact issue/criterion and a recommended next action. A missing schedule is advisory; a missing approved design is execution-blocking.

### Close and preserve provenance

The user reviews the delivery snapshot and acceptance report. The service validates closure conditions, including Git evidence when applicable. The parent shows separate delivered, excluded, and unresolved child counts and completes only under the documented parent rule. History remains readable after reopening or abandonment.

## 6. Naming and document format

Canonical rendered title for a sub-requirement written by a lead or PM agent:

```text
<current parent title>——[<type>] <area>: <action> -> <observable outcome>
```

The agent supplies only the suffix `[<type>] <area>: <action> -> <observable outcome>`. The delimiter is exactly two U+2014 em dashes. Example: `Agent workflow——[Feature] Workspace: bind active project -> prevent cross-project writes`.

Allowed task types: `Feature`, `Fix`, `Refactor`, `Test`, `Docs`, `Research`. The strict suffix format applies only to lead and PM agents. The human owner may name sub-requirements freely in plain words (for example `导出按钮`); an agent's attempt to create or rename a sub-requirement with a malformed suffix fails with `TITLE_FORMAT`, and a PM plan may keep an existing owner-written title unchanged. Parent titles are meaningful product outcomes without an embedded ID. Keys such as `ADC-0012` display separately. PM must supply a short outcome, an acceptance mapping, and an area; vague titles such as `misc`, `finish feature`, and `task 1` do not satisfy readiness.

Store `parentId` and the child's title suffix separately; render the current parent prefix instead of making hierarchy depend on text. A parent rename updates the rendered title and emits one lineage event; immutable IDs and URLs stay unchanged. Preserve historical titles in audit records. Reject reparenting across workspaces. Closed items require an explicit reopen/scope amendment before reparenting.

Requirement/design sections: problem and audience; goals; non-goals; current behavior; proposed behavior; constraints and dependencies; risks; rollout/recovery; numbered acceptance criteria; open questions and decisions.

Task sections: parent/spec revision; owned scope; exclusions; criterion IDs; dependencies; expected outputs; validation plan; assignment/execution binding; handoff evidence. Drafts may be incomplete; the readiness validator states what is missing.

## 7. Nonfunctional acceptance targets

These are proposed release budgets, not measured results. Reference environment: a Windows 11/10 machine with Node 24, local SSD, 4 CPU cores and 8 GB RAM available; record the actual machine in P5. Linux smoke coverage is desirable, with no support claim until tested.

| ID | Target | Verification |
| --- | --- | --- |
| NF01 | 1,000 issues and 10,000 audit events for the MVP, with 10,000 and 100,000 as the post-MVP target (R2); list/summary reads p95 <500 ms and local mutations p95 <1 s, excluding provider/network time | AC37 |
| NF02 | Four concurrent active runs, atomic ownership, no lost accepted mutation, deterministic stale-version rejection | AC15, AC37 |
| NF03 | Web reflects a committed update within 2 s on a healthy local connection; resync after reconnect produces current state | AC26, AC35 |
| NF04 | Healthy-service retry/restart scenarios preserve committed records; backup/restore reproduces record counts and blob hashes | AC33, AC35 |
| NF05 | Default agent brief <=2,000 tokens under a recorded tokenizer; default list page <=20 compact rows, with expandable evidence | AC28 |
| NF06 | Keyboard-operable critical flows, visible focus, labeled status/errors, no color-only meaning, usable at 1280×720 and from 50% to 200% zoom; R2 removes the separate 390×844 check | AC27 |
| NF07 | No secrets in logs/exports by default, no workspace access outside authorized bindings, and no public listening interface in local mode | AC36 |

## 8. Scope boundaries

### Approved delivery direction, 2026-11-09

The user selected a desktop application as the primary human entry, with Codex, DSH, and Claude accessing one local workflow authority through MCP. Native harness plugins become optional shortcuts/context integration rather than three mandatory release packages. This replaces the earlier plugin-first packaging requirement without relaxing the shared data, scoped execution, independent QA, human approval, or three-harness MCP acceptance requirements. Desktop installation, service lifecycle, browser fallback, and removal without data loss remain release gates. This product-direction decision does not approve any requirement or delivery managed inside the application.

The user also requested Chinese/English interface selection in Settings, modifier-wheel page zoom, and layouts that adapt to the application/window size. Language and zoom are local presentation preferences, restored on reload and shared by same-origin tabs. Requirement content, evidence, IDs, commands, and stored workflow state retain their original values. Ctrl/Command plus wheel changes application zoom within 50-200%; an unmodified wheel keeps normal scrolling, with accessible settings controls and a reset available. Layouts use the effective viewport after application zoom so critical controls and dialogs remain reachable in narrow or short windows.

Service ownership correction, 2026-11-09: persistent startup belongs to the desktop or an explicit local-owner launcher. MCP, ordinary commands, and connection generation attach to an already verified owner-running authority; an offline client reports `SERVICE_OWNER_START_REQUIRED`. Native Codex testing showed that a daemon born inside its MCP host can disappear with a graceful host exit, while an independently owner-prestarted daemon survives the same lifecycle. No process-isolation escape is part of the design. AC29/35/38 must exercise host disconnect, offline non-start, explicit owner recovery, and reconnect to retained data. This correction preserves the desktop-first product scope and does not waive any release gate or approve product-managed work. Update 2026-12-08 (B38b, D34): connection generation no longer attaches. `connection` builds the entry from `<data dir>/current-service` without a token, returns `CURRENT_SERVICE_UNAVAILABLE` when that link is missing, and still never starts a service. MCP and ordinary commands are unchanged.

Accepted scope revision R1, 2026-11-09: the user accepted [revision R1](proposals/r1-inbox-iterations-defects.md) with every proposed default. FR27 and FR28 become mandatory, and FR15, FR22, and FR26 are refined as shown above. Local desktop attention signals are in MVP scope; operating-system notifications are capability-reported, and remote notification channels remain FR26. Git or CI events and automation may record facts, trigger verification, or send reminders, but never advance a gate. This revision does not approve any requirement or delivery managed inside the application.

Accepted scope revision R2, 2026-11-14: the user accepted [revision R2](proposals/r2-surfaces-coordination-scope.md) with every proposed default. FR29–FR31 become mandatory, FR15, FR27 and FR28 are narrowed as shown above, and NF01 and NF06 are amended. Human decisions are presented on one card in plain language, agent tools are scoped and described by role, and agents may exchange issue-scoped messages and start bounded consult sessions in another harness where the owner allows it. An independent specification review asked for five clarifications, answered in R2 §13 without changing the accepted defaults. R2 relaxes no gate: human decisions stay human-only and exactly bound, independent QA is unchanged, and agent messages carry no authority. This revision approves no requirement or delivery managed by the product.

Accepted scope revision HA, 2026-12-07: the owner accepted [the harness automation revision](proposals/harness-automation.md) with every proposed default (D25–D31). FR32 and FR33 become mandatory, AC61–AC66 are added, and AC12, AC17, AC25 and AC44 are amended. Lead and PM work become managed runs on any verified harness, workers run human-approved checks through the service, and per-workspace automation starts the next non-human step. Automation itself only dispatches. Every gate is still decided by the role that owns it or by the owner, so the R1 rule that automation never advances a gate holds. The owner ordered this revision before R3 (two operating modes) and before the release. Later the same day the owner added D32 and D33 (FR34, AC67): acceptance criteria and checks live in an acceptance folder in each workspace that Git ignores, and agents prepare check commands. The owner then asked for and accepted D34–D36 (FR35, AC68 and AC69; AC29 and AC64 amended):
- each harness connects through one `agiledev` entry with no role or model;
- the service serves every contract and usage instruction;
- the service starts each role when its turn comes.

B30 and B37 shipped in 0.1.0-17df7f8. Source at `8a8da68` also includes shared MCP access and service-provided guidance (B38), managed lead and PM runs and verification (B32), and the service flow driver (B33). Controlled flow tests cover B33. Live three-harness verification (B35/AC64) remains open. The revision approves no requirement or delivery managed by the product.

Interface and documentation alignment, 2026-12-21 (ADC-0021): the [acceptance catalogue](acceptance.md) and this specification are aligned with the shipped Round 5/6 interface (PR #46–#48) and later desktop changes: left sidebar destinations 待我决策 / 需求池 / 运行记录 with 设置 at the bottom; workspace tabs and Add workspace in the 需求池; a right-side issue panel with collapsible overview sections and a session transcript drawer; a six-cell board; workspace registration from a local project folder that binds a GitHub origin automatically when present while accepting UGit/local Git repositories and plain folders for local snapshot delivery; Settings sections including Automation; and requirements nested up to four levels. The strict suffix naming rule applies only to agents; the owner names sub-requirements freely. These changes align the documentation with implemented behavior and approve no requirement or delivery managed by the product.

The MVP includes real dispatch and independent QA, not only a board. Desktop packaging, common MCP access, and browser fallback must be proven in P1/P5. Optional native harness packages and embedded surfaces require their own evidence before being claimed as supported.

The MVP does not include replacing coding harnesses, arbitrary shell execution from ticket text, cloud tenant operation, billing, SSO, organization management, full Scrum compliance, chat/email integrations, autonomous release deployment, or automatic Git merges. Git integration records and verifies evidence; merge/release authorization remains with the user's development workflow.

No promise of hostile-process isolation is made for agents running under the same unrestricted operating-system user. Scoped credentials prevent accidental role misuse through the product API; stronger isolation requires operating-system boundaries and belongs to a later deployment design.

## 9. Decisions for user review

These choices make specification 0.1 implementable. They are recommendations, not decisions already made by the user. They are the review agenda at the end of P0; no additional decision is needed merely to publish the planning repository.

| ID | Proposed default | Reason / effect |
| --- | --- | --- |
| D01 | Claude means Claude Code as the required coding harness; Desktop is an additional entry if feasible | Distinguishes coding execution from MCP/UI access |
| D02 | Local-first single owner, one daemon, multiple agent roles; shared multi-human hosting is P6 | Keeps the first release operable without a cloud service |
| D03 | Reuse one `LEAD_REVIEW` status with `PRE_QA` and `FINAL` stages; add an explicit user-rejection route | Preserves the requested labels while removing the ambiguity between the two lead checks |
| D04 | Children all done makes a parent completion-ready; parent integration/user acceptance is also required | Prevents a collection of passing isolated tasks from claiming the integrated requirement works; stricter than literal automatic closure after child closure |
| D05 | Abandoned children do not count as implemented; scope exclusion requires human approval | Prevents cancellation from hiding undelivered requirements |
| D06 | Human web approval is authoritative in MVP; chat approval is accepted only through a verified human-event adapter | Agents cannot turn their own text into a human decision |
| D07 | Git closure requires a pushed, resolvable full commit URL; task completion does not itself imply merge or deployment | Satisfies provenance while keeping release policy explicit |
| D08 | Four active runs maximum, default two; QA independence is separate session/run/credential, not necessarily a different model vendor | Controls resource use and defines a testable independence boundary |
| D09 | MVP has requirement + task hierarchy, with related defects and criterion-level coverage | Avoids recursive workflow complexity before the core is validated |
| D10 | Browser UI is mandatory for every entry; native embedded capability is tested and reported per surface | Avoids promising unsupported host UI behavior; an unavailable required embedded surface must trigger a scope decision |

Revision R1 decisions, accepted by the user on 2026-11-09 with every proposed default. Details are in [revision R1](proposals/r1-inbox-iterations-defects.md).

| ID | Accepted decision | Effect |
| --- | --- | --- |
| D11 | The decision inbox, iteration records, and defect register (FR27, FR28, refined FR15/FR22) are mandatory for P5; operating-system notifications stay capability-reported | AC39–AC41 join the MVP gate; a portable package without verified notifications can still release |
| D12 | At most one active iteration per workspace | Capacity and progress views stay single-track |
| D13 | No tray or background desktop mode; signals exist only while the desktop runs | The verified close and exit behavior is unchanged; the inbox catches up at the next open |
| D14 | Operating-system notifications are on where supported and show kind, workspace, and key; titles are opt-in | Notification history outside the app reveals no titles by default |
| D15 | QA verifies every listed defect explicitly | Replaces implicit resolution by a later QA pass |
| D16 | Any agent may propose a defect on an issue it can already read; a human triages | A proposal never becomes a confirmed defect without a human decision |

R1 safety clarifications preserve D11–D16: Git/CI/verifier observations change facts/readiness only, while existing explicit scoped commands retain their authorization. Accepted pending work needs explicit completion without a fabricated second approval. Complete membership/defect-set snapshots are concurrency preconditions, not new approval roles or rewritten artifact digests. Closed history and unchanged pre-R1 evidence keep their original identities; affected fresh rounds/current decisions use the clarified contract.

Revision R2 decisions, accepted by the user on 2026-11-14 with every proposed default. Details and the clarifications from the independent review are in [revision R2](proposals/r2-surfaces-coordination-scope.md).

| ID | Accepted decision | Effect |
| --- | --- | --- |
| D17 | One-card human decisions in plain language (H1–H9) are mandatory for P5; a reason is optional when approving a design or accepting a delivery; web changes follow prototype round 3 | Adds FR29; amends FR27 |
| D18 | Role-scoped, fully described agent tools and briefs with remedies (G1–G7) are mandatory for P5; the NF05 brief budget stays | Adds FR30 |
| D19 | Agent messages and `fresh` consult runs (C1–C9) are mandatory for P5; wake is off per workspace until the owner enables it; lead and PM may ask the owner through one inbox card; `resume` and `queue` follow a spike | Adds FR31 |
| D20 | Withdraw batch delivery acceptance and operating-system notifications; remove the aging threshold from the UI | Narrows FR27; supersedes D14 and the batch part of D11 |
| D21 | Freeze the merged iteration service; defer iteration web views, charts, export and adoption UI until after P5 | Narrows FR15 for the MVP; D12 stays |
| D22 | Keep the defect register slice if its review passes; a person rejects with one reason; defer versioned defect sets, explicit per-defect QA verification and MINOR waivers until after P5 | Narrows FR28; supersedes D15 for the MVP; D16 stays |
| D23 | Narrow P5 acceptance to 1280×720, 1,000 issues and 10,000 events, the portable package, and artifact or single-repository closure without reparenting | Amends NF01, NF06, AC27, AC37, AC38 |
| D24 | One status page, one generated agent reference, dated evidence archived unchanged | Documentation only |
| D25 | Automation is set per workspace and stays off until the owner turns it on | Adds FR33 |
| D26 | Initial seats: PM and lead on Claude Code, worker on Codex (gpt-6.2-sol), QA on DSH; Antigravity joins after it passes verification | Default for FR33 |
| D27 | At most two automatic rework rounds per issue and 30 automatic runs per workspace per day; the existing run time and concurrency limits stay | Amends AC12, AC25 |
| D28 | The service dispatches assigned ready work, and rework after a lead or QA rejection, recorded as automation the owner enabled; steps that need judgment go to seat runs | Amends AC17 |
| D29 | Workers run builds and tests through human-approved check profiles that the service runs; the results are advisory and never count as QA evidence | Adds AC66 |
| D30 | Automation starts fresh runs with the rejection context; resuming a harness session stays a later spike | Keeps the D19 spike |
| D31 | Only role and harness pairs with a current verification on this computer may fill a seat | Adds FR32, AC61 |
| D32 | Each workspace keeps its requirements' criteria and QA checks in `.agiledev/acceptance/`, ignored by Git through `info/exclude` | Adds FR34, AC67 |
| D33 | Every workspace has a built-in `node {check}` runner; agents propose other runners, which the owner approves or rejects on one card; profiles carry no criteria, and each check run names its criteria | Adds FR34, AC67; amends AC11, AC19, AC36 |
| D34 | One `agiledev` MCP entry per harness, credential-free since 2026-12-12, with explicit per-agent sessions over one shared transport; no AgileDev plugin, skill, sub-agent, hook or role rule in any harness; roles and models are seat settings | Adds FR35, AC68; amends AC29 |
| D35 | The service serves every contract and usage instruction from one source: MCP instructions, `guide_get` and managed-run prompts; no agent needs a repository file | Adds FR35, AC69 |
| D36 | An agent learns that its step has come from the run the service starts; no playbook tells an agent to poll | Adds FR35; amends AC64 |
| D37 | Automation drives a requirement only after the owner acts on it while automation is on: creating it, approving its design, rejecting a delivery or handing it over | Amends AC64 |
| D38 | Worker and QA runs of a seat's agent on that seat's harness use the seat's model and effort | Amends AC68 |
| D39 | The daily limit counts runs started in the last 24 hours by automation, its lead and PM runs, and the QA runs their reviews started | Amends AC25, AC65 |
| D40 | Each automatic stop shows one Needs you card; an uncertain run keeps its reconcile card, and the owner's own stops show none | Amends AC65 |

## 10. Definition of ready and done

**Ready to implement:** user-approved applicable design revision; concrete task scope and acceptance mapping; assigned accountable worker; cleared blocking dependencies; valid execution binding; available concurrency/cost policy; no effective hold; no unresolved readiness blockers. Dates and estimates remain optional.

**Task done:** current artifact/review/QA and applicable defect evidence; human acceptance of that snapshot or exact authorized delegation; non-INFO defects resolved, or open MINOR defects acknowledged by the current human acceptance (R2 §13.1); required Git/non-Git proof; an explicit authorized acceptance/completion transaction with its audit event. Fact callbacks cannot supply that transition.

**Parent done:** applicable design approved; nonempty in-scope delivery; every in-scope child done; exclusions approved; all parent criteria passed; current integration, lead/QA, defect-set and human evidence. The service derives readiness from these facts; an explicit authorized parent acceptance/completion command records DONE. Neither an empty child set nor ABANDONED nor a callback alone completes it.

**Phase done:** required scenarios pass with captured evidence, outstanding defects are disclosed, and the human accepts the phase under the delivery plan. This document itself is not an approval receipt.
