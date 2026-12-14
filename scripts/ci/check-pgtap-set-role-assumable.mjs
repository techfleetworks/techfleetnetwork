#!/usr/bin/env node
// ci-lane: bespoke
/**
 * PGTAP-SET-ROLE-ASSUMABLE-001 guard: a pgTAP test under supabase/tests/ may only `SET [LOCAL] ROLE`
 * to a role the db-test runner can actually assume — one of the SEEDED Supabase roles the runner is
 * already a member of (anon / authenticated / service_role) or `none`. A `SET ROLE` to any other role
 * (a brand-new custom role, say) is denied at runtime with `42501 permission denied to set role`.
 *
 * Why this exists (the failure it prevents): on 2026-12-14, auth_narrow_role_test.sql did
 * `SET LOCAL ROLE auth_svc` — a role created in the very same migration. The runner is NOT a superuser
 * and is NOT a member of auth_svc, so the statement errored (`permission denied to set role "auth_svc"`),
 * the file aborted mid-plan ("Bad plan. You planned 22 tests but ran 19"), and the blocking db-test gate
 * went red. The attempt to fix it by granting membership instead crashed the backend (see the sibling
 * guard check-pgtap-no-role-self-grant.mjs). The only reliable behaviours are: SET ROLE to a seeded role,
 * or prove the custom role's grants STATICALLY (has_table_privilege / pg_policies), which needs no switch.
 *
 *   -- ❌ never — the runner is not a member of a brand-new custom role; 42501, aborts the plan:
 *   SET LOCAL ROLE auth_svc;
 *   -- ✅ seeded role the runner can assume:
 *   SET LOCAL ROLE authenticated;
 *   -- ✅ or prove the custom role statically, no role switch:
 *   SELECT ok(has_table_privilege('auth_svc','public.auth_sessions','INSERT'), '…');
 *
 * Honest limit: the assumable set is the three seeded roles + `none`. If a future test legitimately
 * needs another assumable role, grant that role to the test runner (not via a test-time self-grant) and
 * add it here. SQL comments are stripped before scanning, so prose mentioning SET ROLE is not flagged.
 *
 * Static scan — no DB, no network. Scan/fail-closed/zero-scan/evidence owned by _guard.mjs.
 */
import { runScanGuard, lineOf } from "./_guard.mjs";

// Roles the Supabase db-test runner is seeded as a member of (so SET ROLE to them succeeds), plus `none`.
const ASSUMABLE = new Set(["anon", "authenticated", "service_role", "none"]);

// `SET [LOCAL|SESSION] ROLE <role>` — capture the target role. (RESET ROLE has no "SET", so it is ignored.)
const SET_ROLE = /\bSET\b\s+(?:LOCAL\s+|SESSION\s+)?\bROLE\b\s+"?([A-Za-z_][\w$]*)"?/gi;

/** Blank out SQL comments (-- line, /* block *\/) but keep newlines so line numbers stay accurate. */
function stripSqlComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, "");
}

runScanGuard({
  name: "check-pgtap-set-role-assumable",
  roots: ["supabase/tests"],
  include: /\.sql$/,
  exclude: /(?!)/, // scan every .sql test file
  rule(src) {
    const scanned = stripSqlComments(src);
    const out = [];
    for (const m of scanned.matchAll(SET_ROLE)) {
      const role = m[1].toLowerCase();
      if (ASSUMABLE.has(role)) continue;
      out.push({
        line: lineOf(scanned, m.index),
        text: `SET ROLE ${m[1]}  — the db-test runner cannot assume this role (42501); SET ROLE only a seeded role (${[...ASSUMABLE].join("/")}), or prove the role statically`,
      });
    }
    return out;
  },
});
