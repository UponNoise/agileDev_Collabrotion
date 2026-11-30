# Round 4 Prototype Notes: Workspace Tree and Visible Actions (ADC-0017)

## 1. Structure

- **Full-width top bar (`44 px`):** Product mark (`AgileDev`), `Ctrl+K` search trigger, **待我决策 / Needs you** badge with the live `attention` count, **+ 新建需求 / New requirement**, language toggle (`中文 / EN`), and keyboard shortcuts (`?`).
- **Single left-rail tree (`284–300 px`):** `全部工作区 / All workspaces` → each workspace (status ring + open requirement count) → open requirements → child tasks, plus a collapsed **已完成 / Done** group per workspace containing `DONE` and `ABANDONED` requirements. Nodes expand/collapse via chevron or `←` / `→` and move via `↑` / `↓`. Any node waiting for the owner shows **你 / You** (bubbling to collapsed ancestors so nothing waiting is hidden). Pinned rail footer: **设置 / Settings** gear and live service connection line.
- **Pages:** **All workspaces** (per-workspace open/waiting/running summary + combined cross-workspace waiting table); **Workspace** (breadcrumb, repository pill, single text filter, List & 6-column Board, scoped `+ 新建需求`); **Requirement & Task** (breadcrumb `All workspaces / workspace / [requirement /] key`, title, visible action toolbar, plain-language status bar, step track, `Overview / History / Discussion` tabs with a 3-column Tasks table in Requirement Overview, and narrow property rail); **Needs you** (Round 3 one-card decisions unchanged, paired with a compact inbox list); **Settings** (horizontal section tabs).

## 2. State-to-Actions Table

Disallowed actions are omitted rather than shown disabled. `More` itself is hidden when no rare action applies.

| Issue & State | Primary button (opens card) | Visible toolbar buttons | `More` menu (rare actions) |
| --- | --- | --- | --- |
| **Requirement · `NOT_STARTED`** (no design / `DRAFT` / `CHANGES_REQUESTED`) | `Answer` *(if owner question)* | `Edit`, `New task`, `Hold`, `Abandon` | `Write design`, `Grant an agent`, `Edit schedule` |
| **Requirement · `NOT_STARTED`** (design `IN_REVIEW`) | **`Review the design`** | `Edit`, `New task`, `Hold`, `Abandon` | `Write design`, `Grant an agent`, `Edit schedule` |
| **Requirement · `NOT_STARTED`** (design `APPROVED`, 0 tasks) | — | `Edit`, `New task`, `Assign`, `Dispatch` *(if assigned & ready)*, `Hold`, `Abandon` | `Write design`, `Plan tasks`, `Grant an agent`, `Edit schedule` |
| **Requirement · `IN_PROGRESS`** (tasks running / incomplete) | `Answer` / `Confirm stopped` *(if applicable)* | `Edit`, `New task`, `Configure QA`, `Hold`, `Abandon` | `Write design`, `Plan tasks`, `Grant an agent`, `Edit schedule` |
| **Requirement · `IN_PROGRESS`** (all in-scope tasks `DONE`, awaiting integration) | — | `Edit`, `New task`, `Assign`, `Dispatch` *(if assigned)*, `Configure QA`, `Hold`, `Abandon` | `Write design`, `Plan tasks`, `Grant an agent`, `Edit schedule` |
| **Task · `NOT_STARTED`** or **`*_REJECTED`** (no live run) | `Answer` *(if owner question)* | `Edit`, `Assign`, `Dispatch` *(when assigned, parent approved & unheld, no scope blocker)*, `Configure QA`, `Hold`, `Abandon` | `Grant an agent`, `Edit schedule` |
| **Task · `IN_PROGRESS`** (run live or stopped; or `UNCERTAIN`) | **`Confirm stopped`** *(when run `UNCERTAIN`)* | `Edit`, `Configure QA`, `Hold`, `Abandon` | `Grant an agent`, `Edit schedule` |
| **Requirement or Task · `LEAD_REVIEW` (`PRE_QA`)** | — | `Edit`, `[New task]`, `Configure QA`, `Hold`, `Abandon` | `[Write design, Plan tasks]`, `Attach commit` *(Git)*, `Grant an agent`, `Edit schedule` |
| **Requirement or Task · `QA_TEST`** | — | `Edit`, `[New task]`, `Configure QA` *(only when no QA run is live)*, `Hold`, `Abandon` | `[Write design, Plan tasks]`, `Attach commit` *(Git)*, `Grant an agent`, `Edit schedule` |
| **Requirement or Task · `LEAD_REVIEW` (`FINAL`)** | — | `Edit`, `[New task]`, `Hold`, `Abandon` | `[Write design, Plan tasks]`, `Attach commit` *(Git)*, `Grant an agent`, `Edit schedule` |
| **Requirement or Task · `USER_ACCEPTANCE`** (unaccepted) | **`Accept`** *(or `Review report`)* | `Edit`, `[New task]`, `Hold`, `Abandon` | `[Write design, Plan tasks]`, `Attach commit` *(Git)*, `Grant an agent`, `Edit schedule` |
| **Requirement or Task · `USER_ACCEPTANCE`** (accepted, closure blocked / ready) | **`Complete`** *(ready)* or **`Check blocker`** *(blocked)* | `Edit`, `[New task]`, `Hold`, `Abandon` | `[Write design, Plan tasks]`, `Attach commit` *(Git)*, `Grant an agent`, `Edit schedule` |
| **Requirement or Task · `ON_HOLD`** | — | `Edit`, `[New task]`, `Resume`, `Abandon` | `[Write design, Plan tasks]`, `Grant an agent`, `Edit schedule` |
| **Task · `ABANDONED`** (`scope = PENDING`) | **`Decide scope`** | `Reopen` | *(hidden — empty)* |
| **Task · `ABANDONED`** (`scope = EXCLUDED` or `REPLACED`) | — | *(none — restore scope before reopen)* | `Restore to scope` |
| **Requirement · `ABANDONED`** or **Any · `DONE`** | `Review report` *(if confirmable defect)* | `Reopen` | *(hidden — empty)* |

## 3. What Moved Compared with Round 3

- **Navigation hierarchy:** Removed the three equal rail tabs (`Decisions`, `Work`, `Settings`) and the workspace dropdown switcher. Workspaces now sit as branches under `All workspaces` in one persistent tree; `Needs you` moved to the top bar; `Settings` moved to the rail footer gear (with horizontal tabs inside Settings).
- **Issue actions:** Moved daily lifecycle and coordination actions (`Edit`, `New task`, `Assign`, `Dispatch`, `Configure QA`, `Hold`/`Resume`, `Abandon`/`Reopen`) out of the top-right `More` popover into a toolbar directly under the issue title alongside the primary owner decision button. `More` keeps only the six rare commands.
- **Requirement Overview & New Requirement:** Replaced the flat child list in Requirement Overview with a 3-column table (`Task`, `Status`, `Who acts`). Added a workspace selector to the global `+ New requirement` dialog (pre-filled when opened from a workspace). Moved the floating `Demo` pill to bottom-right so it never covers the rail footer.

## 4. Decisions Least Sure About

1. **Keeping a compact queue column inside `Needs you`:** Because the left rail now stays locked to the workspace tree, opening `Needs you` cannot swap the rail into an inbox list as Round 3 did. Embedding a `256 px` queue (`Needs you / Accepted / Later`) inside the right pane preserves one-click triage across entries without losing tree context, but introduces three columns at `1280×800` when `Needs you` is open.
2. **Finished child tasks under an open requirement:** Workspace-level `Done` groups collapse `DONE` and `ABANDONED` requirements, while `DONE`/`ABANDONED` child tasks of an *open* requirement remain under their parent requirement (sorted after active siblings) rather than detaching into the workspace `Done` folder.
3. **Hiding `Assign` / `Dispatch` on decomposed requirements until integration:** Requirements with active or planned child tasks omit `Assign` and `Dispatch` until all in-scope tasks are `DONE` (parent integration), keeping early requirement toolbars focused on `Edit` and `New task` at the cost of hiding pre-assignment of the integration worker.
