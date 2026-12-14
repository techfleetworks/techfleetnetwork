# Arch review — Auth rebuild: narrow Postgres role `auth_svc` (D-4, spike 13.1 / blocker B3)

- **Date:** 2026-12-14
- **Ref:** `feat/auth-rebuild-narrow-pg-role` (vs `origin/main`)
- **Canonical record:** [`entries/20261214T190000Z-auth-rebuild-narrow-postgres-role-d4-review.json`](entries/20261214T190000Z-auth-rebuild-narrow-postgres-role-d4-review.json) (this file is its human view).
- **Verdict:** 5 findings across **two fresh-context passes** (1 HIGH, 1 MED, 3 LOW) — **all resolved in-change.** The HIGH was a real pre-commit bug caught before any commit; the confirm pass verified the fix is mechanically correct and opens no client path. Post-fix: arch gate PASS, migration guards 51/51.

## Scope

Provision the narrow Postgres role (D-4) that the auth/BFF rebuild's live data-reach (05b-ii) needs, so the server stops using full-access `service_role`. Migration creates `auth_svc` (NOLOGIN, NOINHERIT) with least-privilege grants on exactly the auth service's own objects, plus an RLS policy scoped `TO auth_svc` so those grants are effective. A pgTAP suite proves the scoped write works and every out-of-scope object is denied. No password/LOGIN set (owner, out of band); nothing uses the role until 05b-ii.

## Files

| File | Change |
|---|---|
| `supabase/migrations/20261214140000_auth_narrow_role.sql` | new — role + grants + RLS policies |
| `supabase/tests/auth_narrow_role_test.sql` | new — pgTAP (22 assertions) |
| `supabase/tests/auth_sessions_test.sql` | modified — zero-policy assertion refined to no-client-policy (HIGH fix consequence) |
| `docs/adr/20261214-auth-rebuild-narrow-postgres-role.md` | new — ADR + evidence ledger + owner runbook |

## Matrix (3 files × 4 questions)

| | Boundary | Ownership | Dependency | Error-handling |
|---|---|---|---|---|
| migration | cleared (grants at DB owning layer, ADR-0024) | **F3 (low)**: record_event multi-sink wording | cleared (depends on earlier migrations; signatures match) | **F1 (HIGH)**: grants inert under RLS; idempotent/expand-only otherwise cleared |
| pgTAP test | cleared (proof at DB layer) | cleared (plan 22 exact; assertions match) | cleared | cleared |
| ADR | cleared | **F2 (med)**: ledger overstated | cleared (cross-refs consistent) | cleared |

## Findings & resolutions

1. **HIGH — grants inert under RLS.** `auth_sessions`/`auth_dpop_jti` have RLS on with no policy for `auth_svc`, and the role lacks `BYPASSRLS` — so every session write would be denied 42501 at go-live. **Fixed:** added a permissive RLS policy scoped `TO auth_svc` on each table (`BYPASSRLS` is superuser-only and ungrantable by the migration role; the policy is also the more auditable least-privilege choice). The session-store test's zero-policy assertion was refined to "no client-role policy," preserving its real guarantee.
2. **MED — ledger overstated.** The ADR claimed the scoped write was `observed/proven` when it could not pass. **Fixed:** ledger downgraded to `inferred-locally → observed-in-CI` with the no-Docker limitation named; the RLS-policy requirement is now documented in the Decision Outcome.
3. **LOW — `record_event` reach understated.** EXECUTE reaches the event-writer seam, not "the single audit-log path." **Fixed (wording):** migration/test/ADR now name the sinks and bound the reach; grant retained (the auth service's own telemetry seam).

**Confirm pass (second fresh-context review)** verified the HIGH fix is mechanically correct and opens no client path, and raised two more LOW items:

4. **LOW — sink list still incomplete (3 of 4).** `record_event`'s guard allows `audit_log` too. **Fixed:** all three spots now list all four sinks (security claim was already intact; `audit_log` is the hash-chained sink with its own service-role gate).
5. **LOW — CI robustness.** `SET ROLE auth_svc` needs the pgTAP runner to be superuser or an `auth_svc` member (none granted); a non-superuser runner would false-red assertions 20–22, and the "observed in CI" ledger rests on this suite. **Fixed:** added `GRANT auth_svc TO current_user;` (inside the suite's BEGIN/ROLLBACK) so the behavioural assertions run regardless of the runner's privilege.

## Gates

- `npm run check:architecture` → **PASS — no architecture violations** (re-run after fixes).
- Migration smoke guards (expand/contract, order, version-collision) → **51/51**.
- `check-adr-number-collision` → exit 0 (163 ADRs, no collision).
- pgTAP (`auth_narrow_role_test.sql`, 22 assertions) → runs in CI's blocking `db-test` job; **not run locally** (no Docker/Supabase), so the behavioural rows upgrade from `inferred` to `observed` when that job is green.

## Honest limit

The end-to-end pooler-connect exit criterion (#1 of spike 13.1) is `not-assessed` and correctly deferred to the owner's deploy-time probe (runbook in the ADR). The DB-side criteria are `observed-in-CI`.
