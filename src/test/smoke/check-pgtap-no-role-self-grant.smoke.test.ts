// Smoke coverage for scripts/ci/check-pgtap-no-role-self-grant.mjs — the PGTAP-ROLE-SELF-GRANT-001
// guard that fails CI when a pgTAP test under supabase/tests/ grants a role TO the session login
// role (`GRANT <role> TO CURRENT_USER | SESSION_USER | CURRENT_ROLE`). That exact pattern crashed
// the Postgres backend on 2026-12-14 (auth_narrow_role_test.sql), dropping the db-test cluster into
// recovery mode so ALL 54 pgTAP suites failed — a global red from one file. These tests run the REAL
// guard against fixtures and assert exit codes: a clean test passes, each self-grant form fails, a
// legitimate privilege grant (`GRANT SELECT ... TO authenticated`) is NOT flagged, and a missing
// supabase/tests dir fails CLOSED.
//
// The guard reads supabase/tests via the RELATIVE path (process.cwd()), so fixtures steer it purely
// by running the real guard with cwd = the fixture root.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-pgtap-no-role-self-grant.mjs");

afterAll(cleanupGuardFixtures);

/** Run the real guard with cwd=root; return exit code (0 clean, non-0 violation/fail-closed). */
function runGuard(root: string): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe" });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

describe("check-pgtap-no-role-self-grant guard (smoke)", () => {
  it("PSG-001: passes a pgTAP test that uses SET LOCAL ROLE alone (no self-grant)", () => {
    const r = guardFixture({
      "supabase/tests/clean_test.sql":
        "BEGIN;\nSELECT plan(1);\nSET LOCAL ROLE auth_svc;\nSELECT ok(true, 'acts as role');\nSELECT finish();\nROLLBACK;\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("PSG-002: FLAGS `GRANT <role> TO current_user` (the backend-crash pattern)", () => {
    const r = guardFixture({
      "supabase/tests/bad_test.sql": "BEGIN;\nGRANT auth_svc TO current_user;\nSET LOCAL ROLE auth_svc;\nROLLBACK;\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("PSG-003: FLAGS the SESSION_USER and CURRENT_ROLE variants too", () => {
    const rSession = guardFixture({
      "supabase/tests/bad_session.sql": "GRANT auth_svc TO SESSION_USER;\n",
    });
    expect(runGuard(rSession)).toBe(1);
    const rRole = guardFixture({
      "supabase/tests/bad_role.sql": "grant auth_svc to current_role;\n",
    });
    expect(runGuard(rRole)).toBe(1);
  });

  it("PSG-003b: FLAGS a membership grant to the named superuser login role, WITH ADMIN OPTION, and across lines", () => {
    const rPostgres = guardFixture({
      "supabase/tests/bad_postgres.sql": "GRANT auth_svc TO postgres WITH ADMIN OPTION;\n",
    });
    expect(runGuard(rPostgres)).toBe(1);
    const rMultiline = guardFixture({
      "supabase/tests/bad_multiline.sql": "GRANT auth_svc\n  TO current_user;\n",
    });
    expect(runGuard(rMultiline)).toBe(1);
  });

  it("PSG-004: does NOT flag a legitimate privilege grant to a named role (no false positive)", () => {
    const r = guardFixture({
      "supabase/tests/privilege_grant.sql":
        "BEGIN;\nSELECT plan(1);\nGRANT SELECT ON public.t TO authenticated;\nGRANT SELECT ON public.t TO postgres;\nGRANT EXECUTE ON FUNCTION public.f() TO auth_svc;\nSELECT ok(true, 'ok');\nSELECT finish();\nROLLBACK;\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("PSG-005: fails CLOSED (non-zero) when supabase/tests is missing", () => {
    const r = guardFixture({ "README.md": "no supabase/tests dir here" });
    expect(runGuard(r)).not.toBe(0);
  });

  it("PSG-006: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
