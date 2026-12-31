// Smoke coverage for scripts/ci/check-migration-order.mjs — the MIGRATION-ORDER-001 guard that
// fails CI when a NEW migration is BACK-DATED (its `<version>` prefix is <= the highest migration
// version already on the base branch). A back-dated migration makes `supabase db push` refuse it
// ("Found local migration files to be inserted before the last migration on remote database"), so
// the applier (apply-migrations-prod.yml, ADR 20261126) fails and the migration stalls unapplied —
// exactly the PR #534 cohort-migrations failure. See docs/adr/20261211-close-migration-apply-gaps.md.
//
// The base version set is injected via MIGRATION_ORDER_BASE_FIXTURE (a JSON array of version
// strings), mirroring check-db-schema-present's DB_SCHEMA_PROD_FIXTURE, so these run the REAL guard
// against throwaway fixtures with NO git tree. The guard reads head migrations from `supabase/
// migrations` relative to cwd, so fixtures steer it by cwd = the fixture root. Assertions:
// a newer version passes, a back-dated version FAILS (exit 1 — the discrimination case), no new
// migrations passes, and a missing dir / unreadable base fixture fail CLOSED (exit 2).
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-migration-order.mjs");

afterAll(cleanupGuardFixtures);

/** Run the real guard with cwd=root and the given env; return exit code (0 clean, 1 violation, 2 fail-closed). */
function runGuard(root: string, env: Record<string, string> = {}): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe", env: { ...process.env, ...env } });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

/** Write a base-version fixture JSON inside `root` and return its absolute path. */
function baseFixture(root: string, versions: string[]): string {
  const p = resolve(root, "base-versions.json");
  writeFileSync(p, JSON.stringify(versions));
  return p;
}

describe("check-migration-order guard (smoke)", () => {
  it("ORD-001: PASSES a new migration whose version is greater than base max", () => {
    const r = guardFixture({
      "supabase/migrations/20261101120000_init.sql": "select 1;\n",
      "supabase/migrations/20261207120000_auth.sql": "select 2;\n",
      "supabase/migrations/20261208120000_new.sql": "select 3;\n",
    });
    const base = baseFixture(r, ["20261101120000", "20261207120000"]);
    expect(runGuard(r, { MIGRATION_ORDER_BASE_FIXTURE: base })).toBe(0);
  });

  it("ORD-002: FLAGS a back-dated new migration (version <= base max — the db-push refusal)", () => {
    const r = guardFixture({
      "supabase/migrations/20261207120000_auth.sql": "select 1;\n",
      "supabase/migrations/20261126090000_backdated.sql": "select 2;\n",
    });
    const base = baseFixture(r, ["20261207120000"]);
    expect(runGuard(r, { MIGRATION_ORDER_BASE_FIXTURE: base })).toBe(1);
  });

  it("ORD-003: PASSES when there are no new migrations vs base", () => {
    const r = guardFixture({
      "supabase/migrations/20261207120000_auth.sql": "select 1;\n",
    });
    const base = baseFixture(r, ["20261207120000"]);
    expect(runGuard(r, { MIGRATION_ORDER_BASE_FIXTURE: base })).toBe(0);
  });

  it("ORD-004: PASSES when base has no migrations (first migrations, nothing to order against)", () => {
    const r = guardFixture({
      "supabase/migrations/20261208120000_first.sql": "select 1;\n",
    });
    const base = baseFixture(r, []);
    expect(runGuard(r, { MIGRATION_ORDER_BASE_FIXTURE: base })).toBe(0);
  });

  it("ORD-005: fails CLOSED (exit 2) when supabase/migrations is missing", () => {
    const r = guardFixture({ "README.md": "no migrations dir here" });
    const base = baseFixture(r, ["20261207120000"]);
    expect(runGuard(r, { MIGRATION_ORDER_BASE_FIXTURE: base })).toBe(2);
  });

  it("ORD-006: fails CLOSED (exit 2) when the base fixture is unreadable/malformed", () => {
    const r = guardFixture({
      "supabase/migrations/20261208120000_new.sql": "select 1;\n",
    });
    const bad = resolve(r, "base-versions.json");
    writeFileSync(bad, "{ not valid json");
    expect(runGuard(r, { MIGRATION_ORDER_BASE_FIXTURE: bad })).toBe(2);
  });
});
