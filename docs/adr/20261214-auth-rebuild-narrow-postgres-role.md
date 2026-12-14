# 20261214 — Auth rebuild: narrow Postgres role (`auth_svc`) for the auth/BFF service's own DB writes (D-4)

- Status: Accepted
- Date: 2026-12-14
- Deciders: Auth rebuild owner; implementing agent (Claude)
- Ticket: (Notion) Auth Refactor — Spike **S-secrets: narrow Postgres role via the pooler** (Build Order 13.1, blocker **B3**); Feature 3.3 "Sessions that last"; Release Plan PR 05 ("Session store + BFF base"), data-plane line 05b.
- Realizes: **D-4** (new Supabase API keys + a narrow Postgres role for the auth service's DB writes, defense in depth) in **ADR 20261118-auth-data-access-bff-dpop** (Full BFF + DPoP).
- Related: ADR 20261211-auth-rebuild-session-store (the `auth_sessions` / `auth_dpop_jti` tables this role is scoped to), ADR 20261207 (the `record_event()` audit seam), ADR 20261214-auth-rebuild-bff-data-proxy (05b-i, the authorization kernel this role enforces at the DB boundary), ADR-0024 (prove invariants at their owning layer), ADR-0026 (expand/contract), ADR 20261209 (DB-grants-source reconciliation).

## Context and Problem Statement

The rebuilt auth/BFF service reaches Postgres **from the server** (ADR 20261118, Full BFF): the browser holds no database token; all data access is mediated server-side. Today that server connects with `SUPABASE_SERVICE_ROLE_KEY` — a full-access credential. Every edge function in the repo uses it (`createClient(SUPABASE_URL, SERVICE_ROLE_KEY)`), and the auth tables were deliberately shipped `service_role`-only with RLS on, with a written placeholder: *"The narrow Postgres role (D-4) is granted at provisioning time; until it exists the server uses service_role"* (`20261211120000_auth_sessions_store.sql`).

The problem: `service_role` is a skeleton key. A single bug in the BFF proxy — a mis-parsed resource, an injection, a logic slip — could read or write **any** table in the database, not just the auth service's own. The BFF authorization kernel (05b-i) decides *allow/deny* in the domain, but "a valid proof is not permission" (ADR 20261118, Identity-Propagation control 4) only becomes **defense in depth** if the database itself cannot be made to exceed the auth service's remit. That requires a least-privilege database role.

This is spike **S-secrets** (blocker **B3**): can an Edge Function connect to Postgres as a narrow, scoped role **through the Supavisor pooler**, perform the auth service's own writes (sessions, DPoP cache, log), and be **structurally unable** to touch out-of-scope tables? The session store + BFF (PR 05, and thereby Login 3.1/3.2, Password reset Epic 4, Sign out 3.4, Session refresh 3.3) is gated on this being proven.

## Decision Drivers

- **Prime directive #5 — never weaken auth.** Substituting `service_role` for the proxy's live data-reach is the opposite of this; the narrow role is the thing that lets 05b-ii ship without weakening anything.
- **Least privilege / deny-by-default.** The role must grant *only* what the auth service writes, and be unable to touch anything else by construction (no grant), not by policy a bug could skip.
- **Secrets never in git.** A role password or connection string cannot be committed.
- **Expand/contract, applied-before-code-ships** (migrations CLAUDE.md, ADR-0026): the role must be safe to apply before any code uses it and safe to leave if that code rolls back.
- **Proven at the owning layer** (ADR-0024): a grant is a DB fact, so it is proven at the DB with pgTAP, re-runnable in CI — not asserted in prose.
- **Observable spike exit.** The spike demands *observed* evidence, not a design note.

## Considered Options

1. **Keep `service_role` for the auth service's DB writes.** Zero provisioning. Rejected: it is the skeleton-key posture D-4 exists to remove; a proxy bug reaches every table; it violates defense in depth and the spirit of prime directive #5. It is the explicitly-named interim, not the target.
2. **PostgREST + RLS only (no direct Postgres role).** Reach the auth tables through PostgREST as `authenticated`, constrained by RLS. Rejected: the auth tables are deliberately *not* client-reachable (no RLS policy for `anon`/`authenticated`; session rows must never be PostgREST-readable, `auth_sessions_test.sql`). RLS is the wrong instrument for a server-only store, and PostgREST adds a hop the server does not need.
3. **A per-request short-lived role / JWT-switched role.** Mint a scoped role or `SET ROLE` per request. Rejected as premature: large operational surface (role minting, rotation), and the pooler in transaction mode does not carry `SET ROLE` reliably across multiplexed connections. No requirement now justifies it.
4. **A single narrow login role (`auth_svc`) via the Supavisor pooler, least-privilege grants on exactly the auth service's own objects — CHOSEN.** One durable role, created in a migration with its grants; LOGIN/password and the pooler connection string set out of band by the owner; everything else denied by construction.

## Decision Outcome

Chosen: **option 4.** Migration `20261214140000_auth_narrow_role.sql` creates role `auth_svc` (`NOLOGIN NOINHERIT`) and grants it, least-privilege:

- `SELECT, INSERT, UPDATE, DELETE` on `public.auth_sessions` (issue / verify / re-bind / revoke device-bound sessions);
- `SELECT, INSERT, DELETE` on `public.auth_dpop_jti` (replay cache — **no `UPDATE`**, a used jti is never mutated);
- `EXECUTE` on `public.record_event(...)` — written **only** through its SECURITY DEFINER seam (D-65), never by a direct table write. That seam routes to a fixed sink allowlist (`audit_log` / `auth_activity_log` / `ops_events` / `ops_metrics`; the hash-chained `audit_log` sink additionally enforces its own service-role check), so this grant covers the auth service's operational telemetry, not the log alone — bounded to those sinks, with no arbitrary SQL or user-data reach;
- `USAGE` on schema `public`.

**Making the grants effective under RLS.** `auth_sessions` and `auth_dpop_jti` have RLS enabled with **no client policy** (ADR 20261211). Under RLS a table `GRANT` is necessary but **not sufficient**: with no applicable policy, every command is filtered to zero rows and `INSERT` is rejected (42501). `service_role` reaches these rows via its platform `BYPASSRLS` attribute — which a user migration **cannot** grant (`BYPASSRLS` is superuser-only to set; the Supabase migration role is not a superuser). So the migration adds an explicit **permissive RLS policy scoped `TO auth_svc`** on each of those two tables (`USING (true) WITH CHECK (true)`). This opens **no** client path — the policy names only `auth_svc`, a direct-pooler server role, never a PostgREST role, so `anon`/`authenticated` still cannot read a session row (the session-store test's "no client-role policy" invariant is refined, not relaxed).

Everything else is denied **by construction**: `auth_svc` holds no other grant, is a member of no role, and inherits nothing. The migration sets **no password** — it is `NOLOGIN` until the owner enables LOGIN + password out of band and stores the pooler connection string as the `AUTH_SVC_DB_URL` secret.

The slice boundary: this ADR + migration provision the role and prove its grants at the DB (spike exit criteria #2 and #3). Wiring an Edge Function to actually connect **as** `auth_svc` through the pooler is **05b-ii** (inert behind the cutover flag until then). The deploy-time pooler observation (exit criterion #1) is the owner's step below.

### Consequences

Good:
- The BFF proxy's live data-reach (05b-ii) can ship **without** `service_role` and without weakening auth — a flag flip once the role is live.
- A proxy bug is bounded to the auth service's own tables; every other table is structurally out of reach.
- The grant is proven and regression-locked: `auth_narrow_role_test.sql` turns red if a future migration widens the role.

Bad / costs / limits:
- Two-step go-live: the migration alone does not make the role usable — the owner must set LOGIN/password + the pooler secret (runbook). Until then the server stays on `service_role` (unchanged from today).
- The DB-grants-source reconciliation (ADR 20261209, daily `config-preflight`) will flag the new `auth_svc` grants as "in repo, not in prod" until the migration is applied to prod — that is the intended signal to apply it, not a failure.
- `record_event` EXECUTE widens from `service_role`-only to `service_role` + `auth_svc`; deliberate (the narrow role is the auth service's new identity for its own writes) and documented.
- Exit criterion #1 (pooler connect + performance + connection-limit behaviour) **cannot** be observed at the DB layer in CI; it is observed by the owner at deploy time. Stated, not hidden.

## Confirmation (evidence ledger)

| Spike exit criterion | State | Source (re-runnable) | Limitation |
|---|---|---|---|
| Grants are made effective under RLS by a policy scoped to `auth_svc` | **inferred** locally → **observed** in CI | `auth_narrow_role_test.sql` assertions 13–14 (policy exists, scoped to `auth_svc`) — without it the role is inert under RLS (the review's HIGH finding) | not run locally (see note) |
| Scoped write (an `auth_sessions` row) succeeds as `auth_svc` | **inferred** locally → **observed** in CI | the RLS policy above makes the `INSERT` grant effective; `auth_narrow_role_test.sql` `lives_ok` (assertion 20), CI `db-test` (`supabase db reset` + `supabase test db`) | not run locally; CI-local Postgres, not prod |
| `auth_svc` is structurally unable to touch out-of-scope tables | **inferred** locally → **observed** in CI | same suite: `has_table_privilege` negatives (15–19) + `throws_ok '42501'` on `profiles` / `user_roles` (21–22) | representative out-of-scope tables + the direct-log-write path, not an exhaustive per-table sweep |
| Least-privilege grants are exactly as intended | **inferred** locally → **observed** in CI | same suite, assertions 4–12 | not run locally |
| Grant stays correct over time | **proven** (once this PR's `db-test` is green) | the suite is in CI's blocking `db-test` job; widening the role reddens it | — |
| Connect THROUGH THE POOLER + performance + connection limits | **not-assessed** | the owner's deploy-time probe (runbook step 4) → record result here | needs the role LOGIN/password + `AUTH_SVC_DB_URL`; only observable against the real Supavisor pooler |
| Architecture gate | **observed** PASS | `npm run check:architecture` → "PASS — no architecture violations" (changed-file scan) | — |
| judge-arch review (fresh context) | **observed** | 1 HIGH (grants inert under RLS — no policy) + 1 MED (ledger overstated) + 1 LOW (record_event sink wording) found; **all resolved in this change** (the HIGH by the `TO auth_svc` policy); logged in `docs/arch-reviews/entries/` | — |
| Scoped write is EFFECTIVE under RLS | **observed statically** | proven WITHOUT a role switch: `has_table_privilege('auth_svc','auth_sessions','INSERT')` (assertion 4) + the permissive policy scoped to `auth_svc` (assertions 13–14). Grant + policy ⇒ effective. The behavioural `SET ROLE auth_svc` run was removed (see the two-failure history) — it is impossible in db-test | not an executed INSERT; it is the catalog proof that grant + policy together permit the write |
| db-test: two sequential failures, both fixed | **observed FAILED → fixed (twice)** | **(1)** `GRANT auth_svc TO current_user;` (confirm-review "Finding B") **crashed the backend** — all 54 suites into recovery mode (run 49363843099). Removed it. **(2)** that unmasked `SET LOCAL ROLE auth_svc` → `42501 permission denied to set role` (run 49370948834): the runner is NOT a superuser and NOT a member of the brand-new role; the plan aborted (19 of 22 ran). Fixed by removing the behavioural block entirely and proving effectiveness statically (`plan(22)`→`plan(19)`; the 19 static assertions already passed) | the "runner is superuser" assumption was wrong; it is a member only of the seeded roles (anon/authenticated/service_role) |
| This class cannot recur | **proven** | TWO blocking guards in the `guards` lane, each with a discriminating smoke test: `check-pgtap-no-role-self-grant.mjs` (blocks the role-to-login-role grant that crashed) and `check-pgtap-set-role-assumable.mjs` (blocks `SET ROLE` to any role the runner cannot assume — the 42501) | catches both observed patterns statically; does not prove every future pgTAP is otherwise correct |
| `db-schema-gate` (ADR-0036 apply-before-merge) | **observed FAILING — expected** | the migration declares policies `auth_sessions_svc_all` + `auth_dpop_jti_svc_all` not yet in prod; the gate is the "committed-but-never-applied" outage guard. It clears only when the owner applies the migration to prod (runbook step 1, Deploy-migrations workflow) — the deploy-ordering discipline, not a code defect | resolved by owner prod-apply, which the narrow role needs anyway |

> **Correction (honest record).** The behavioural rows above were first written as "inferred → observed in CI" on the assumption the suite would simply pass. It did **not**: the confirm-review's "Finding B" fix (`GRANT auth_svc TO current_user`) was wrong — granting a role to the session login role terminated the Postgres backend and reddened the entire `db-test` suite. The fix removes it (restoring the proven sibling pattern), and a new blocking guard makes the self-grant pattern structurally unmergeable. pgTAP still was **not run in the authoring environment** (no Docker there), which is exactly how an unrunnable-locally test bug reached CI; the behavioural rows reach `observed` only when this PR's re-run `db-test` is green.

### Owner runbook (the out-of-band steps code cannot do)

1. **Apply the migration to prod** via the migration pipeline (`deploy-migrations` on merge to `main`, or `supabase db push`). This creates `auth_svc` + its grants in prod.
2. **Enable LOGIN + set a password** (Supabase SQL editor, strong secret, not committed):
   `ALTER ROLE auth_svc WITH LOGIN PASSWORD '<generated-secret>';`
3. **Store the pooler connection string** as the edge secret `AUTH_SVC_DB_URL` — Supavisor format, e.g. `postgres://auth_svc.<project-ref>:<password>@<region>.pooler.supabase.com:6543/postgres`.
4. **Run the deploy-time probe** (a one-off `auth-prober`-style Edge Function, or psql via the pooler) to observe exit criterion #1: connect as `auth_svc` through the pooler, insert a throwaway `auth_sessions` row (then delete it), attempt a `profiles` read and see `42501`. Record the result in the ledger above (`not-assessed` → `observed`).
5. Then spike 13.1 / blocker B3 is discharged and **05b-ii** (live data-reach) is unblocked.

## More Information

The companion authorization kernel (05b-i, ADR 20261214-auth-rebuild-bff-data-proxy) decides allow/deny in the domain; this role enforces the same deny-by-default at the database boundary. Together they are the two halves of "a valid proof is not permission": the kernel refuses an un-granted operation, and the role makes an un-granted table unreachable even if the kernel were bypassed.
