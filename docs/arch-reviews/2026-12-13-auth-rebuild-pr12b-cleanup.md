# Architecture review — PR 12b: unconfirmed-account cleanup + finish-joining reminders (Feature 2.5 Tasks 5 + 7)

- **Date:** 2026-12-13
- **Ref:** `feat/auth-rebuild-cleanup` (vs `origin/main` 08ba5c43f)
- **Verdict:** **PASS** — 0 blocking findings; 40 cells (10 files × 4 questions) observed clean with re-runnable evidence; 3 non-blocking nits cleared.
- **Review mode:** fresh-context subagent (general-purpose), relayed by `judge-arch`.
- **Mechanical gate:** `npm run check:architecture` → PASS (10 changed files, 0 violations, exit 0).

## Scope

The DESTRUCTIVE half of Feature 2.5, split from the PR 12 (#561) member-routing slice for isolated review of a
hard-delete on ~767 live users. Owner-decided 2026-12-13: **D-21-C** (hard-delete a never-confirmed,
never-signed-in account 30 days after the finish-joining email) and the **Task-7** reminder cadence (day
3/7/14, 14-day cap, stop on confirm/cleanup). Two pure deciders (`cleanup-decider.ts`,
`cleanup-accounts.ts`), cadence/window added to the settings single source with cross-field invariants, 3
cleanup/reminder D-65 events (closed 19-code list untouched). Un-pends the 7 cleanup/bot scenarios (0016,
0634–0637, 0639, 0640) executable via `auth-cleanup.steps.ts`. Contract-first + **INERT** (no production
importer; rides existing OFF cutover flags, no new flag).

## Four-questions matrix (10 files × 4 questions, all cleared)

| Question                 | Verdict + evidence                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Boundary placement**   | Cleared — pure deciders + view models; `delete/keep` + `send/skip` returned as values, orchestration/deletion deferred; `summarizeCleanupHealth` has no address field by construction; the step file is glue driving the production deciders.                                                                                                                                                                                       |
| **Data ownership**       | Cleared — `summarizeCleanupHealth` owns deletion outcomes, composes with (does not duplicate) `summarizeStuck`; 3 new events are D-65 activity events; the closed 19-code reason map is untouched; `totalRemoved` is computed from `removedPerDay`, not stored; cadence/window single-sourced in the registry.                                                                                                                      |
| **Dependency direction** | Cleared — grep battery clean: zero real transport/client symbols in the two domain files (hits are the `within_keep_window` identifier / prose), zero literal durations (all from the registry-derived `*_MS`), `now` injected via `CleanupContext`; only production importer is `cleanup-accounts → cleanup-decider` (itself inert).                                                                                               |
| **Error handling**       | Cleared — the destructive path **fails closed**: confirmed / signed-in / null-email / future-skew / within-window all return `keep`; in-flight returns `keep` + `cleanup_skipped`; only all-pass returns `delete` + `unconfirmed_removed`; `planCleanupBatch` normalizes a non-positive/NaN/Infinity cap to 0 (deletes nothing); no throw across a boundary, no swallow→null; `schema.parse` throws loudly at load on a bad config. |

## Grep battery (re-runnable)

- `rg -n "(request|response|session|cookie|window|document|localStorage|fetch\(|supabase|createClient)" cleanup-decider.ts cleanup-accounts.ts` → hits are all the `within_keep_window` identifier or doc-comment prose; **no** real transport/client symbol.
- `rg -n "(\* 24 \* 60|86400000|\* 60 \* 60|3600000|\* 1000|DAY_MS|HOUR_MS|MINUTE_MS)" cleanup-decider.ts cleanup-accounts.ts` → **no matches** (every duration from the registry-derived `*_MS`).
- Inertness: the only production import of `cleanup-decider` is `cleanup-accounts.ts:23`; `finish-joining-decider.ts` / `stuck-accounts.ts` reference the modules in doc-comments only; no cron/edge-fn/UI importer.
- `node scripts/ci/check-auth-rebuild-settings-single-source.mjs` → OK, 41 files, 0 violations, exit 0.

## Non-blocking nits (cleared, not gating)

1. **Q4 / low / `cleanup-decider.ts`** — a clock-skew _future_ `finishJoiningEmailSentAt` is bucketed as `within_keep_window`; behaviour is correct and fail-closed (keeps, no delete, no event), only the audit label conflates "legitimately recent" with "clock error." A distinct `clock_skew` disposition is an optional improvement; a decider test pins the current label as a deliberate choice.
2. **Q4 / low / `cleanup-decider.ts`** — `decideReminder` reports a skew-negative elapsed as `not_yet_due`; keep-safe, cosmetic label conflation only.
3. **Q1 / info** — `decideReminder` has no executable `@auth` BDD (unit-proven only); explicitly disclosed in the ADR scope table and consistent with "never invent scenarios/ids"; the reminder series awaits owner-assigned AUTH-BDD ids and is flagged to the owner.

## Other gates

typecheck (3 projects) exit 0 (785/2/1116 files, 0 errors); eslint changed `.ts` exit 0; vitest 25/25 new units;
cucumber 212/212; `check-bdd-runner` exit 0 (176 executable defs, auth surface live); traceability exit 0 (185
owner-decided across 8 tickets, snapshot matches); settings single-source exit 0; ADR-collision exit 0 (154
ADRs).

## Pending (flagged to owner, not invented)

The Task-7 reminder series and the extra deletion guards are unit-proven but have **no authored Notion
scenario id** → flagged for AUTH-BDD id assignment before executable `@auth` BDD. 0032 and 0641 remain absent
on the Use Cases page → ticket 2.5 stays in-progress. The destructive realization slice (scheduled edge
function performing the delete + propagation across stores/caches/indexes/backup-expiry) is deferred with the
policy recorded in the ADR.
