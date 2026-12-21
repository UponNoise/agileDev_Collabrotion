# agileDev_Collabrotion

A local collaboration application for one person or a small team developing with multiple agents across Codex, DeepSeek Harness (DSH), and Claude Code.

The product combines a visual workspace for people with a compact MCP interface for agents. The approved delivery direction is a desktop application with browser fallback. A Windows x64 portable test package and an owner-managed shared service now exist; desktop lifecycle and full release acceptance remain pending. Requirements, approved designs, delegated work, reviews, independent QA, user acceptance, and Git evidence form one traceable record.

**Shared MCP access (2026-12-12)**. Install one credential-free entry per harness with `node dist/cli.js connect <harness>`. Each enrolled agent pairs independently through `mcp-pair` and `session_open`. Upgrade the service and replace legacy role-bound entries before using this flow. See [setup and migration](docs/local-development.md#connect-the-same-store-from-different-harnesses).

**Source status, 2026-12-18 (8a8da68).** The service can run lead and PM seats, route their messages, verify seats in a disposable hub and dispatch the next eligible step when workspace automation is enabled. Human decisions remain with the owner. Local Git workspaces without a GitHub binding default to snapshot delivery.

The local development build also includes a workspace Automation panel for seat selection, verification status, run limits and pauses. Enabling automation can start paid runs. Turning it off stops new automatic steps while existing runs continue. Availability in an installed release has not been verified.

Run `npm test` to build and run the automated suite. Controlled harness tests exercise the flow driver. Live verification across three harnesses, including both rejection and rework paths (B35/AC64), and full release acceptance remain open. See [implementation evidence](docs/implementation-status.md) for the distinction between source changes, test results and releases.

## Historical milestones

The 2026-11-09 real Codex 0.167.0-alpha.3.2 to DSH 0.2.2-rc.1 worker/QA handoff passes the strict execution-binding rules: separate sessions/directories, a sealed two-file artifact, and 14 actual Node checks including negative controls. Its human/design/lead decisions are automated fixture setup. Native-model parent integration, Git publication/closure, and full three-harness execution are separate remaining release scenarios.

Revision R1, accepted on 2026-11-09 with D11–D16, adds the derived human inbox and full-evidence batch acceptance/local signals, versioned iteration membership, and explicit defect verification/MINOR waivers to the MVP. Safety clarifications require explicit authorized completion after facts/verification become ready, atomic complete-set preconditions, and preserved approval/history identities.

Revision R2, accepted on 2026-11-14 with D17–D24, separates the human and agent surfaces, adds direct agent-to-agent coordination across harnesses, and reduces MVP scope: batch acceptance, operating-system notifications, iteration views and versioned defect sets leave the MVP. The mandatory set becomes AC01–AC44 as amended. Later amendments and the current mandatory scenarios appear in the [acceptance catalogue](docs/acceptance.md).

## Local use

To use the web workspace locally, build, run `node dist/cli.js serve`, then run `node dist/cli.js ui` in another terminal. Open the printed loopback URL and enter its one-use pairing code. Do not place the code or owner credential in a URL. The service keeps human browser sessions separate from agent credentials.

`npm run desktop` builds and opens the desktop shell, starting or reusing the local service. For headless operation, the owner runs `node dist/cli.js service-start` first. Configured MCP clients silently attach to that service and require a separately paired session for each agent; they never start a persistent service from inside a harness. An offline bridge returns `SERVICE_OWNER_START_REQUIRED`. `npm run package:desktop` compiles current sources into fresh private staging and builds a portable Windows x64 directory, recording its path/checksum in ignored `release/latest.json`. The package includes Node, its license, the service, and production dependencies. Its executable carries `assets/agiledev.ico`, which `node scripts/brand-icon.mjs` regenerates from the brand mark. Use `node dist/cli.js stop` for owner-authorized shutdown. Desktop/window closing is distinct from stopping the shared service. Controlled native exit/reopen still needs revalidation; the test package is not a signed or accepted release.

Settings includes Chinese/English interface selection and 50–200% page zoom. Ctrl/Command + mouse wheel changes zoom; the wheel otherwise scrolls normally. Ctrl/Command + 0 or the reset button restores 100%. Preferences persist locally and sync across same-origin tabs. Requirement text, evidence, and workflow data retain their original values.

See [local setup and commands](docs/local-development.md) for the executable slice and [current implementation evidence](docs/implementation-status.md) for limitations and remaining gates. The older specification documents define the target; their proposed features must not be mistaken for implemented behavior.

## Read the plan

| Document | Purpose |
| --- | --- |
| [Product specification](docs/product-spec.md) | Scope, requirements, decisions needing review, and requirement traceability |
| [Workflow specification](docs/workflow.md) | States, permissions, rejection loops, approvals, parent completion, and closure rules |
| [Architecture](docs/architecture.md) | Components, storage, identity, concurrency, recovery, Git, and future sharing |
| [Agent contract](docs/agent-contract.md) | Proposed tools, compact work packets, role behavior, and harness adapters |
| [Agent guide](docs/agent-guide.md) | Generated copy of the guide the service serves. Agents call `guide_get` instead |
| [Research](docs/research.md) | Primary sources, compatibility evidence, alternatives, and unresolved feasibility questions |
| [Delivery plan](docs/delivery-plan.md) | Phase boundaries, seed backlog, dependencies, and release gates |
| [Acceptance catalogue](docs/acceptance.md) | Executable acceptance scenarios and the evidence each phase must produce |
| [Revision R1](docs/proposals/r1-inbox-iterations-defects.md) | Accepted 2026-11-09: decision inbox, iterations, and defect register; rationale, migration notes, and sources |
| [Revision R2](docs/proposals/r2-surfaces-coordination-scope.md) | Accepted 2026-11-14: separate human and agent surfaces, agent messages and cross-harness consult sessions, and a smaller MVP |

Start with the decisions in the product specification, then review the workflow and phase gates. State transitions are authoritative in `docs/workflow.md`; the other documents reference them.

## Intended experience

1. The product lead discusses a requirement with the user, writes a design, and requests approval of that exact revision.
2. PM prepares child issues, acceptance coverage, dependencies, and assignments; unapproved work can remain unstarted and unassigned.
3. Workers claim isolated assignments and submit implementation evidence.
4. The lead performs an initial review, an independent QA run tests the result, and the lead performs a final review.
5. The user accepts the reviewed result. Git-backed work requires its final immutable commit link before completion.
6. The parent completes after the child and integration conditions defined in the workflow are satisfied.

```mermaid
flowchart LR
    C[Codex] --> M[MCP / adapter]
    D[DSH] --> M
    L[Claude Code] --> M
    M --> S[Workflow service]
    U[User web workspace] --> S
    S --> DB[(Local SQLite + evidence)]
    S --> R[Runner adapters]
    R --> W[Isolated agent work]
    W --> G[Git / test evidence]
    G --> S
```

## Delivery boundaries

- P0: research and reviewable specifications — this repository snapshot.
- P1: feasibility spikes for all three harnesses and Windows packaging.
- P2: workflow engine, persistence, permissions, and audit history.
- P3: web workspace and MCP tools connected to the same engine.
- P4: dispatch, concurrent work, independent QA, and Git closure evidence.
- P5: packaged three-harness MVP and end-to-end acceptance.
- P6: shared hosting and additional team features, separately scoped later.

The MVP includes P1–P5. A connected MCP tool alone is not the complete multi-agent product.

## Repository policy

The repository name intentionally preserves the requested directory name. The proposed runtime/plugin identifier is `agiledev-collaboration`, subject to package-name availability checks in P1.

Only product source, documentation, and deliberately sanitized fixtures belong in this public repository. Workspace contents, issue databases, run logs, credentials, and private project evidence remain local by default. There is no automatic upload of tracked projects to this repository.

No software license has been selected yet. Public visibility does not itself grant a software license; choose one before distributing runtime packages.
