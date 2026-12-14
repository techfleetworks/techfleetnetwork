// Smoke coverage for scripts/ci/check-pgtap-set-role-assumable.mjs — the PGTAP-SET-ROLE-ASSUMABLE-001
// guard that fails CI when a pgTAP test under supabase/tests/ does `SET [LOCAL] ROLE <role>` to a role the
// db-test runner cannot assume (anything but the seeded anon/authenticated/service_role, or none). That is
// exactly what broke auth_narrow_role_test.sql on 2026-12-14: `SET LOCAL ROLE auth_svc` on a brand-new role
// the runner is not a member of → "permission denied to set role" → the plan aborted (19 of 22 ran) → the
// blocking db-test gate went red. These tests run the REAL guard against fixtures and assert exit codes:
// seeded roles and static tests pass, a custom role fails, SET ROLE in a COMMENT is not flagged (comments
// are stripped), and a missing supabase/tests dir fails CLOSED.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-pgtap-set-role-assumable.mjs");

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

describe("check-pgtap-set-role-assumable guard (smoke)", () => {
  it("SRA-001: passes SET ROLE to the seeded roles the runner can assume", () => {
    const r = guardFixture({
      "supabase/tests/seeded.sql":
        "BEGIN;\nSET LOCAL ROLE authenticated;\nRESET ROLE;\nSET LOCAL role service_role;\nRESET role;\nSET LOCAL ROLE anon;\nROLLBACK;\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("SRA-002: passes a static test with no SET ROLE at all", () => {
    const r = guardFixture({
      "supabase/tests/static.sql":
        "BEGIN;\nSELECT plan(1);\nSELECT ok(has_table_privilege('auth_svc','public.t','INSERT'), 'ok');\nSELECT finish();\nROLLBACK;\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("SRA-003: FLAGS SET ROLE to a brand-new custom role (the 42501 abort)", () => {
    const r = guardFixture({
      "supabase/tests/custom.sql": "BEGIN;\nSET LOCAL ROLE auth_svc;\nROLLBACK;\n",
    });
    expect(runGuard(r)).toBe(1);
    const r2 = guardFixture({
      "supabase/tests/custom2.sql": "SET ROLE some_other_role;\n",
    });
    expect(runGuard(r2)).toBe(1);
  });

  it("SRA-004: does NOT flag SET ROLE written inside a SQL comment (comments are stripped)", () => {
    const r = guardFixture({
      "supabase/tests/comment.sql":
        "BEGIN;\nSELECT plan(1);\n-- we do NOT SET ROLE auth_svc here; prove it statically instead\n/* SET ROLE some_role would be denied */\nSELECT ok(true, 'ok');\nSELECT finish();\nROLLBACK;\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("SRA-005: fails CLOSED (non-zero) when supabase/tests is missing", () => {
    const r = guardFixture({ "README.md": "no supabase/tests dir here" });
    expect(runGuard(r)).not.toBe(0);
  });

  it("SRA-006: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
