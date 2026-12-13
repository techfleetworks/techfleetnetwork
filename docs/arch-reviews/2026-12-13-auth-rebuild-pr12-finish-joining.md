# Arch review — Auth rebuild PR 12 (Finish joining for stuck members, Feature 2.5 — member-routing slice)

- Date: 2026-12-13
- Ref: `feat/auth-rebuild-finish-joining` (vs `origin/main` `66d64a938`, which includes merged PR 11 #560)
- Review mode: fresh-context subagent (general-purpose), relayed by `judge-arch`
- Verdict: **PASS** — the four questions observed clean across every changed code file; **1 LOW** data-ownership finding (F1), **fixed before commit**; no architectural violation.
- ADR: `docs/adr/20261213-auth-rebuild-finish-joining.md`

## Scope

Contract-first build of the **member-routing** slice of Feature 2.5 (Tasks 1–4). The owned, owner-decided
scenarios authored as **executable** cucumber (**14 executable** in `finish-joining.feature`): stuck
sign-in / sign-up-again / forgot-password / one-time-email routing (each issues a fresh code and **keeps the
account + password** — D-21-B), admin resend (D-20, two-step-gated, code never shown, audited), the
stuck-account health-view count, and the one-time-email batch plan. Three **pure** modules back them;
additive and **inert** (no production importer; rides the existing OFF cutover flags, **no new flag**). The
edge orchestrator, batch worker, and any UI are deferred to a realization slice.

**Sequencing (owner-delegated, 2026-12-13):** D-21 part C (the destructive 30-day hard-delete rule) and
Task 7 (reminder emails) were **decided** mid-PR, so all of 2.5 is now owner-decided. The **destructive**
cleanup/deletion job + reminder series are **split to a tight follow-up PR 12b** for isolated
compliance/security review of a destructive job on a 767-user prod DB; their 7 scenarios (0016, 0634–0637,
0639, 0640) are committed `@pending` → the `auth-finish-joining` realization program. Notion-faithful scope
(ticket 2.5 owns 23: 14 executable + 9 deferred). Two ticket IDs are **absent on the Use Cases page** and
flagged to the owner: **0032** (listed pass-now, no body → program) and **0641** (cleanup-fail alert →
decision D-15, alerting out of scope). No reminder-series scenario body exists on the page — flagged.

Code files reviewed (4): `domain/signup/finish-joining-decider.ts`, `domain/signup/finish-joining-messages.ts`,
`domain/signup/stuck-accounts.ts`, `features/step_definitions/auth-finish-joining.steps.ts`. Non-code
artifacts (acceptance/traceability): `finish-joining.feature`, the two `__tests__` files, `INDEX.md`,
`bdd-index.json`, `requirement-map.json`, `requirements-snapshot.json`, `emit-bdd-index.mjs`, the ADR.

## The four questions (matrix verdicts, 4 files × 4 = 16 cells)

- **Boundary** — cleared. All three modules are pure, value-returning, with injected `now`. The decider
  **routes into the already-built confirm flow** (Feature 2.2) via value flags
  (`issueNewCode` / `issueResetLink` / `signsInOnConfirm`) and does **not** re-implement code
  issuance/verification (no `confirm-code` import, no code-gen/verify logic). `stuck-accounts` health view has
  **no address field by construction**; the batch budget reserves live headroom. No rule in a handler/UI.
- **Data ownership** — cleared (**1 LOW, F1, FIXED**). The message→reason mapping is now single-sourced in
  `FINISH_JOINING_MESSAGE_REASON` and **consumed** by the decider (reason read from the map keyed by the
  chosen message) — F1 was the dead-export/inline-duplication of that fact. The closed **19-code** reason
  list is **not grown** (`invalid_credentials` / `mfa_required` pre-exist); new signals are **D-65 activity
  events** validated through `authActivityRequestSchema`. Settings read as resolved inputs — no second
  source. `summarizeStuck` derives `totalStuck` from `byAge` (computed, not a stored total next to its rows).
- **Dependency direction** — cleared. Grep battery clean: **zero**
  `request/response/session/cookie/http/window/document/fetch/supabase/createClient` symbols in the three
  domain files (only doc-comment words). Imports are **type-only** (`CauseTag`/`ReasonCode` + event/message
  types) plus the one **value** import of `FINISH_JOINING_MESSAGE_REASON` (a pure `Object.freeze` constants
  module); `stuck-accounts` imports nothing. `now` injected; no `Date.now()`.
- **Error handling** — cleared. Every branch returns a typed value (no throw across a boundary, no
  swallow→`null/false`, no empty catch). The `passwordMatches === true` **strict** guard means a missing
  value **fails safe** to `login_refused` (no code, no sign-in); a reset never signs the member in (D-26);
  `decideAdminResend` **refuses** (`mfa_required` / null) rather than silently proceeding;
  `planFinishJoiningBatch` floors the budget with `Math.max(0, …)` and sends nothing on empty/none (no
  fail-open); `canonicalFinishJoiningEvent` throws loudly (reports) on an unknown name.

**Over-/under-engineering** — cleared. The **"no new port"** decision is correct per the signup-decider
precedent (ports are added only for genuinely external services — sanctions/marketing); the stuck-account
state is internal account data, so a port for one not-yet-existent caller would be speculative generality. No
duplication of the confirm leg; `decideStuckConfirmed` is a thin post-confirm result, not a re-implementation.
`FINISH_JOINING_MESSAGE_TEXT` is a contract-first dark-launch artifact with a clear forward use (matches the
confirm/signup message-table precedent).

## Finding F1 (LOW, data-ownership) — FIXED before commit

- **Where:** `finish-joining-decider.ts` (the `M-LOGIN-FAIL` branch) vs `finish-joining-messages.ts`
  (`FINISH_JOINING_MESSAGE_REASON`).
- **What breaks if ignored:** the fact "`M-LOGIN-FAIL` → `{invalid_credentials, person}`" was stored in **two**
  places — the map declared it, but the decider re-literalized the identical object inline, and the map was a
  **dead export** (no consumer). CLAUDE.md's exact data-ownership red flag: two copies drift.
- **Fix:** the decider now reads `reason` from `FINISH_JOINING_MESSAGE_REASON` keyed by the message it chose
  (all four message-bearing entry branches), making the map the single owner; a new **single-source guard
  test** asserts `decider.reason === map[message]` so they can never diverge. Re-ran units (30/30), eslint,
  and `arch-gate` (PASS) after the fix.

## Grep battery (re-runnable)

```
rg -i '(request|response|session|cookie|req\.|res\.|window|document|localStorage|fetch|supabase|createClient)' \
  src/features/auth-rebuild/domain/signup/finish-joining-decider.ts \
  src/features/auth-rebuild/domain/signup/finish-joining-messages.ts \
  src/features/auth-rebuild/domain/signup/stuck-accounts.ts
#  -> 5 hits, ALL in prose/doc-comments; zero real transport/client symbols

rg 'finish-joining-decider|stuck-accounts|finish-joining-messages' src supabase \
  --glob '!**/__tests__/**' --glob '!**/*.feature'
#  -> only the decider importing its own messages module + ADR/feature doc-comments;
#     supabase/ NO MATCHES; live importers only __tests__/*.test.ts + auth-finish-joining.steps.ts -> INERT

rg 'FINISH_JOINING_MESSAGE_REASON'   # -> now consumed by the decider (single owner) + the guard test
node scripts/ci/check-auth-rebuild-reason-codes-single-source.mjs   # -> OK 39 files 0 violations
node scripts/ci/check-auth-rebuild-settings-single-source.mjs       # -> OK 39 files 0 violations
```

## Gates

- **Mechanical:** `npm run check:architecture` (arch-gate --changed) → PASS, 4 changed code files, 0 violations (re-run after F1).
- **typecheck:** `scripts/ci/typecheck.mjs` → exit 0, 3 projects (783 / 2 / 1112 files), 0 errors.
- **eslint:** changed `.ts --max-warnings=0` → exit 0.
- **vitest:** `finish-joining-decider` + `stuck-accounts` → **30/30**.
- **cucumber:** full run **205 scenarios / 1063 steps** pass (incl. 14 executable finish-joining; `@pending`
  realization excluded).
- **check-bdd-runner** → exit 0 (33 features; auth surface live, 161 executable @auth).
- **check-auth-requirement-traceability** → exit 0 (185 owner-decided across 8 tickets, 138 exec / 47 deferred;
  snapshot matches; no rebuilt flow leaves a deferred scenario). Smoke tests for both gates I touched → 28/28.
- **check-adr-number-collision** → exit 0 (153 ADRs, no collision).
- **Note on CI:** CI is the source of truth. The 5 failing `src/test/smoke/*` tests in the local worktree run
  are **pre-existing gate-shelling timeouts** (the 15s per-test limit vs a >2min shelled typecheck in the slow
  bare-node_modules worktree — environment setup alone took ~2066s), **not** caused by PR 12; the two smoke
  tests covering the gates this PR touches pass with a proper timeout.
