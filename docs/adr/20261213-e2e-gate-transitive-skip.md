# ADR 20261213 — e2e job silently skipped on front-end-only PRs (transitive implicit-success over an always() aggregator)

- Status: Accepted
- Date: 2026-12-13
- Deciders: TechFleet (owner), relayed via the auth-rebuild CI-hygiene session group
- Related: ADR 20261106 (`detect-changed-paths.mjs` fail-open change detection — the _previous_
  way the e2e layer silently stopped gating); the `gate` aggregator pattern in
  `.github/workflows/ci.yml`; `verify-guality-gates` / `verifiable-quality-gates` skill (a check
  must provably detect what it claims); PR #567 (the welcome-flow `/courses` bypass that reached
  `main` while this hole was open).

## Context

`ci.yml` has one required check, `gate` — a lightweight aggregator with `if: always()` over a
large `needs` list that includes jobs which are **conditionally skipped** on a front-end-only PR
(`migration-smoke`, `db-schema-gate`, `deno-check`). `always()` lets `gate` run and report
`success` even when those ancestors are `skipped`; its script treats `skipped` as acceptable for
the conditional jobs. That part is correct and intentional.

The `e2e` (Playwright) job depended on that aggregator:

```yaml
e2e:
  needs: [detect-changes, setup, gate]
  if: needs.detect-changes.outputs.e2e == 'true'   # ← no status-check function
```

**Observed defect (proven, not reasoned):** on run `49210464966` of PR #567
(`fix/regate-courses-welcome-flow`, a front-end-only change — `src/pages/CoursesRoute.tsx` — so
`detect-changes` output `e2e=true`), the job results were:

| job | result |
| --- | --- |
| `detect-changes` | success |
| `setup` | success |
| `gate` | **success** |
| `migration-smoke`, `db-schema-gate`, `deno-check`, `db-test` | skipped |
| **`e2e`** | **skipped** (the 6-shard matrix never expanded) |

So all three of `e2e`'s **direct** `needs` succeeded, yet `e2e` was skipped. Contrast PR #562
(the BFF PR; touches `supabase/functions/**` + migrations): there `migration-smoke` /
`db-schema-gate` / `deno-check` **run**, and `e2e (6)` **runs** (it fails on an unrelated
main-side bug, but it executes). `git diff` of `ci.yml` between a commit where e2e ran and these
commits is byte-identical in the e2e/gate/detect wiring — this is a `needs`/`if` interaction, not
a typo.

**Root cause (layer: CI / GitHub Actions evaluation semantics).** A job whose `if` contains **no
status-check function** (`success()`, `failure()`, `always()`, `cancelled()`) carries an
**implicit `success()`**. GitHub evaluates that implicit `success()` over the job's **transitive**
`needs` graph, not just its direct `needs`. `e2e`'s transitive graph reaches the skipped
`migration-smoke` / `db-schema-gate` / `deno-check` **through** `gate`. The `always()` on `gate`
breaks the implicit chain **for `gate` itself** (gate runs and succeeds) but does **not** launder
the `skipped` status of gate's ancestors for gate's _own dependents_. `e2e`, lacking a status
function, inherits the skip-propagation and is itself skipped — even though `gate` reported
success. When the same conditional ancestors actually **run** (a PR that touches migrations /
functions), the transitive graph has no skipped node, the implicit `success()` holds, and `e2e`
runs. That exactly reproduces the #567-vs-#562 contrast.

**Impact.** The Playwright e2e layer gated **nothing** on front-end-only PRs — the majority of
app PRs. This is almost certainly why the welcome-flow `/courses` bypass (fixed separately in
PR #567) reached `main` un-caught: a pure front-end change could never trigger the e2e suite that
would have exercised the route guard.

## Decision

1. **Give `e2e` an explicit status-check function so its `if` no longer carries the transitive
   implicit `success()`, then gate on the real preconditions explicitly:**

   ```yaml
   e2e:
     needs: [detect-changes, setup, gate]
     if: >-
       always()
       && needs.detect-changes.outputs.e2e == 'true'
       && needs.setup.result == 'success'
       && needs.gate.result == 'success'
   ```

   `always()` removes the implicit `success()` (breaking the poisoned transitive chain); the
   explicit `needs.setup.result == 'success'` and `needs.gate.result == 'success'` preserve the
   safety invariant — **a genuinely failed `setup` or `gate` (a broken build, a real gate failure)
   still skips e2e**, so e2e never runs on a build that did not pass the gate.

2. **Forbid the pattern from silently returning** with a committed, blocking fitness function,
   `scripts/ci/verify-workflow-aggregator-skip.mjs` (+ its red-on-revert test), run in
   `gate-verify`. The invariant it enforces: *any job whose `needs` includes an `if: always()`
   aggregator MUST (a) use a status-check function in its own `if` — breaking the implicit
   transitive `success()` — AND (b) explicitly gate on each such aggregator's `.result`, so
   `always()` alone cannot run the job when that aggregator FAILED.* Part (b) makes the
   "broken build must not run e2e" invariant mechanically enforced, not merely documented: a
   future refactor that keeps `always()` but drops `needs.gate.result == 'success'` reddens the
   gate. The parser fails closed (throws) if it reads zero jobs, so it can never pass vacuously.
   Today the guard flags exactly one job (`e2e`) before the fix and zero after; it is modelled on
   `detect-changed-paths.mjs` (a `verify-*`/non-`check-*` guard pinned by a sibling `.test.mjs` in
   `gate-verify`), so it is not pulled into the lint-arch guard matrix.

## Considered options

- **(chosen) `always()` + explicit `setup`/`gate` result checks on `e2e.if`, plus a forbidding
  guard.** Minimal (one `if`), preserves the "broken build must not run e2e" invariant, and is
  enforced mechanically so it cannot silently regress across the ~20-job workflow.
- **Drop `gate` from `e2e.needs`.** `e2e` would no longer wait for the gate and could burn 6
  Supabase-backed shards (~25 min) on a PR whose cheap gate is already red. Rejected — `gate`
  ordering is desirable; the defect is the implicit-success semantics, not the dependency.
- **Change `gate` to not use `always()`.** Rejected — `gate` _must_ be `always()` to run and
  report when a dependency fails; that is correct aggregator design. Removing it would break the
  required check, not fix e2e.
- **Add `always()` but no explicit result checks** (`if: always() && ...e2e == 'true'`).
  Rejected — that would make e2e run even when `setup`/`gate` **failed**, running Playwright on a
  build that never passed the gate. The explicit result checks are load-bearing, and the
  regression guard mechanically rejects this form (not just this ADR's prose).
- **Fix only `e2e`, add no guard.** Rejected — `verifiable-quality-gates`: a gate hole that was
  invisible for weeks must be made impossible to reintroduce, not just patched once.

## Scope limit (honest)

This fixes the `e2e` gate and forbids the specific transitive-skip pattern (a job needing an
`always()` aggregator without its own status function). It does **not** audit every other
`needs`/`if` interaction class in Actions, and it does not change what the e2e suite _covers_ —
only whether it runs. Whether the e2e suite would actually have caught the #567 bypass is a
separate coverage question owned by the e2e/BDD layer, not this ADR.

## Consequences

- **Positive:** the Playwright e2e layer now runs on front-end-only PRs (proven by a real run —
  see Confirmation); the transitive-skip pattern cannot silently return for `e2e` or any future
  job, because `gate-verify` fails closed if a job needs an `always()` aggregator without a status
  function.
- **Negative / trade-offs:** front-end-only PRs now pay the e2e cost (~25 min, 6 Supabase-backed
  shards) they previously (wrongly) skipped — that is the intended cost of the layer actually
  gating. The guard adds one small `verify-*` script + test to `gate-verify`.

## Confirmation

- **Real-run proof of the bug:** run `49210464966` (above) — `gate=success`, direct needs
  success, `e2e=skipped`.
- **Real-run proof of the fix:** a front-end-only change (a `src/**` touch → `e2e=true`,
  migrations/functions/db-schema/db-tests **false** = the exact condition that used to skip e2e)
  now **executes `e2e (6)`** instead of skipping — recorded on the PR for this ADR.
- **Red-on-revert (mechanical):** `verify-workflow-aggregator-skip.mjs` exits `0` on the shipped
  `ci.yml` and exits `1` when `e2e.if` is reverted to the status-function-free form (proven
  locally against a reverted copy). It also flags the inverse unsafe form
  (`always() && ...e2e == 'true'` with no `needs.gate.result` check), and its parser throws rather
  than passing vacuously on a zero-job parse. `verify-workflow-aggregator-skip.test.mjs` asserts
  the pure core flags both unsafe forms and passes the fixed wiring, that the real `ci.yml` gates
  on `needs.gate.result`/`needs.setup.result`, and that the real `ci.yml` has no
  transitively-skippable job — so a revert of the real file reddens `gate-verify`.
