# Dual-audience content and guidance (D44–D47)

Status: **implemented** (owner approved defaults D44–D47 on 2026-12-12).

## Summary

Separates human-facing decision content (concise, plain-language, one-screen summaries for approval and acceptance) from agent-facing technical specifications (exact file paths, boundaries, reproduction steps and criterion mappings) across the service schema, the unified agent guide (`src/guide.ts`), and the desktop UI cards.

## Decisions

| # | Decision | Rule |
| --- | --- | --- |
| D44 | Legacy compatibility | Existing issues, designs and deliveries remain valid read-only. Without `humanSummary`, the UI falls back to `content` / `summary`. |
| D45 | Dual-field design | `design_set` accepts `humanSummary` (owner-facing one-screen summary) and optional `agentSpec` (exact technical spec for agents), while keeping `content` for compatibility. `design.hash` binds both fields. |
| D46 | Acceptance summary ownership | `work_submit` and `review_submit` accept optional `humanSummary`. On FINAL PASS, the lead supplies a plain-language acceptance summary that `DeliveryCard` surfaces first while folding technical details. |
| D47 | Unified audience discipline | `src/guide.ts` (`audienceRule`, `runText`, `roleLoop`, `messages`) requires concise plain-language text for owner-facing fields/questions and exact technical details for agent-to-agent specs/messages. |

## Acceptance criteria

- **AC70**: `design_set`, `issue_create`/`issue_update`, `work_submit` and `review_submit` store separated human/agent fields; `design.hash` covers both `humanSummary` and `agentSpec`; legacy records remain compatible.
- **AC71**: `DesignCard` shows `humanSummary` by default with `agentSpec` folded; `DeliveryCard` surfaces the acceptance `humanSummary` and risk summary first with technical details folded; legacy deliveries keep their original display.
- **AC72**: `src/guide.ts` and `docs/agent-guide.md` carry the unified dual-audience rules for every harness and role.
