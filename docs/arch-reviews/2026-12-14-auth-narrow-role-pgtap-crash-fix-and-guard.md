# Arch review — pgTAP crash fix + role-self-grant guard (PR #573 follow-up)

- **Date:** 2026-12-14
- **Ref:** `feat/auth-rebuild-narrow-pg-role` (vs `origin/main`)
- **Canonical record:** [`entries/20261214T210000Z-auth-narrow-role-pgtap-crash-fix-and-guard-review.json`](entries/20261214T210000Z-auth-narrow-role-pgtap-crash-fix-and-guard-review.json)
- **Verdict:** **PASS** — the crash fix is correct and the new guard is sound. 3 LOW residuals (2 closed in-change, 1 documented as an honest limit). None block merge.

## What happened

PR #573's first CI `db-test` run **failed globally**: `supabase/tests/auth_narrow_role_test.sql` contained `GRANT auth_svc TO current_user;` (added as the confirm-review's "Finding B" fix, to force a later `SET LOCAL ROLE`). Granting a role to the session **login role terminated the Postgres backend** — the db-test cluster dropped into recovery mode and **all 54 pgTAP suites** then failed with "No plan found" / "database system is in recovery mode." One line in one test, never runnable locally (no Docker), reddened the entire blocking gate.

## The fix (two layers)

1. **Correctness** — removed the self-grant. The test now does `SET LOCAL ROLE auth_svc;` alone, matching the sibling `auth_sessions_test.sql` (which does the same for `service_role` and is green), because the Supabase pgTAP runner connects as the superuser `postgres` and can `SET ROLE` to any role without membership. `plan(22)` still matches 22 assertions.
2. **Structural (arch-encode ratchet)** — a new blocking guard [`scripts/ci/check-pgtap-no-role-self-grant.mjs`](../../scripts/ci/check-pgtap-no-role-self-grant.mjs) fails any `supabase/tests/*.sql` that grants a role `TO current_user / session_user / current_role / postgres / supabase_admin`. Built on the shared `runScanGuard` harness (fail-closed), pinned by a discriminating smoke test, wired into the static-guards CI lane **before** db-test. So the exact pattern that took down the suite is now statically unmergeable.

## Residuals (from the fresh-context review)

| # | Severity | Residual | Resolution |
|---|---|---|---|
| 1 | low | guard misses a role granted to an *arbitrary* login role by literal name | closed the realistic miss (`postgres`/`supabase_admin` + quote-tolerance); the rest is a stated honest limit in the guard header |
| 2 | low | the fix's own comment held the verbatim `GRANT … TO current_user` (self-FP on reflow) | reworded; guard re-run on real repo = 0 violations |
| 3 | low | smoke test didn't pin `WITH ADMIN OPTION` / multi-line / the `ON`-exclusion | added PSG-003b + strengthened PSG-004; 7/7 pass |

## Gates

- `npm run check:architecture` → **PASS**; migration smoke guards **51/51**; `check-guard-has-test` + `check-ci-guard-integrity` clean.
- New guard: **0 violations** on the real repo; discriminating smoke test **7/7** (a no-opped regex reddens PSG-002/003/003b).
- **pgTAP `db-test`**: the proof the crash is gone — pending this PR's re-run.
- **`db-schema-gate`**: still failing **by design** (ADR-0036 apply-before-merge) until the owner applies the migration to prod — not a code defect.

## Honest limit

The guard closes this role-self-grant class; it does not prove every future pgTAP test is otherwise correct. The behavioural pgTAP rows reach `observed` only on the green `db-test` re-run, and the end-to-end role only works after the owner's prod-apply + pooler steps (ADR runbook).
