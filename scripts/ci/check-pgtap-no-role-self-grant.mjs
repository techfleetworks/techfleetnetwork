#!/usr/bin/env node
// ci-lane: bespoke
/**
 * PGTAP-ROLE-SELF-GRANT-001 guard: a pgTAP test under supabase/tests/ must NOT grant a role
 * TO the session login role — `GRANT <role> TO CURRENT_USER` (or SESSION_USER / CURRENT_ROLE).
 *
 * Why this exists (the outage it prevents): on 2026-12-14, auth_narrow_role_test.sql added
 * `GRANT auth_svc TO current_user;` just before a `SET LOCAL ROLE auth_svc`, to "guarantee" the
 * SET ROLE would work even if the test runner were not a superuser. Granting a role to the
 * session login role TERMINATED the Postgres backend in CI: the db-test cluster dropped into
 * recovery mode, and ALL 54 pgTAP suites then failed with "the database system is in recovery
 * mode" / "No plan found in TAP output". One line in one unrunnable-locally test reddened the
 * entire blocking db-test gate — a global failure from a single file.
 *
 * The right pattern — and the one every other behavioural suite already uses: the Supabase
 * pgTAP runner connects as the superuser `postgres`, which may `SET LOCAL ROLE <role>` to ANY
 * role with no membership. So reach the role with SET ROLE alone; never mutate the role graph.
 *
 *   -- ❌ never — crashes the backend, fails the whole db-test suite:
 *   GRANT auth_svc TO current_user;
 *   SET LOCAL ROLE auth_svc;
 *
 *   -- ✅ always — the runner is already superuser (cf. auth_sessions_test.sql + service_role):
 *   SET LOCAL ROLE auth_svc;
 *
 * Scope / honest limit: this flags a role-membership grant whose grantee is the session login
 * role named one of the forms below — the self-reference keywords (`CURRENT_USER` / `SESSION_USER`
 * / `CURRENT_ROLE`, never legitimate in a test) and the superuser login roles this environment
 * actually connects as (`postgres` / `supabase_admin`). It does NOT catch a role granted to some
 * *other* login role spelled out by literal name; that residual is left to review. The `(?!…ON…)`
 * span excludes privilege grants (`GRANT SELECT ON t TO postgres`), which are harmless.
 *
 * Static scan — no DB, no network. Scan/fail-closed/zero-scan/evidence owned by _guard.mjs.
 */
import { runScanGuard, lineOf } from "./_guard.mjs";

// A role-MEMBERSHIP grant (no `ON` → not a privilege grant) whose grantee is the session login
// role: `GRANT <role> TO {CURRENT_USER|SESSION_USER|CURRENT_ROLE|postgres|supabase_admin}`. The
// {0,240}? span (minus any `ON`) lets GRANT and TO sit on adjacent lines; `"?` catches quoting.
const SELF_GRANT =
  /\bGRANT\b(?:(?!\bON\b)[\s\S]){0,240}?\bTO\b\s+"?(CURRENT_USER|SESSION_USER|CURRENT_ROLE|postgres|supabase_admin)"?\b/gi;

runScanGuard({
  name: "check-pgtap-no-role-self-grant",
  roots: ["supabase/tests"],
  include: /\.sql$/,
  exclude: /(?!)/, // scan every .sql test file (none are excluded)
  rule(src) {
    const out = [];
    for (const m of src.matchAll(SELF_GRANT)) {
      out.push({
        line: lineOf(src, m.index),
        text: `${m[0].replace(/\s+/g, " ").trim()}  — use SET LOCAL ROLE alone (runner is superuser); role self-grant crashed the db-test cluster`,
      });
    }
    return out;
  },
});
