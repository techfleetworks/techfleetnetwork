// Smoke coverage for scripts/ci/check-db-grants-source.mjs — DB-GRANTS-SOURCE-001 (ADR 20261209).
// The gate reconciles the EXPLICIT GRANT/REVOKE statements in the migrations against prod ACLs,
// two-directional: every repo GRANT (net) must be PRESENT in prod (under-grant / 42501 outage class),
// every anon/PUBLIC REVOKE (net) must be ABSENT in prod (over-grant / leak class). These scenarios
// drive the REAL guard against throwaway migration dirs + a prod-ACL fixture via the DB_GRANTS_ROOT /
// DB_GRANTS_PROD_FIXTURE seams, asserting exit codes for the happy path AND every fail-closed path:
// under-grant, over-grant, PUBLIC-expansion leak, no-token, an unregistered dynamic tripwire, and the
// zero-derived vacuous-green class. This is the discrimination proof required by verifiable-quality-gates:
// a planted violation of each kind MUST turn the gate red, or it is not catching anything.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-db-grants-source.mjs");

afterAll(cleanupGuardFixtures);

type ProdRow = { kind: string; role: string; priv: string; objid: string };
type RunOpts = { sidecar?: Record<string, unknown>; env?: Record<string, string> };

// Run the guard against a throwaway migrations dir + a prod-ACL fixture. `prod === null` omits the
// fixture so the no-token fail-closed path is exercised. Seams are opted-in (the smoke test legitimately
// holds the DB_GRANTS_ALLOW_SEAMS flag the blocking CI job never sets).
function run(
  migrations: Record<string, string>,
  prod: ProdRow[] | null,
  opts: RunOpts = {}
): number {
  const fixtureFiles: Record<string, string> = { "readme.md": "x", ...migrations };
  if (opts.sidecar)
    fixtureFiles["scripts/ci/db-grant-dynamic.json"] = JSON.stringify(opts.sidecar);
  const root = guardFixture(fixtureFiles);
  const env: Record<string, string> = { ...process.env, DB_GRANTS_ROOT: root, DB_GRANTS_ALLOW_SEAMS: "1" };
  delete env.SUPABASE_ACCESS_TOKEN; // ensure the no-token path is genuinely tokenless
  if (prod !== null) {
    const p = resolve(root, "prod.json");
    writeFileSync(p, JSON.stringify(prod));
    env.DB_GRANTS_PROD_FIXTURE = p;
  }
  Object.assign(env, opts.env ?? {});
  try {
    execFileSync("node", [GUARD], { stdio: "pipe", env });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

// A canonical lockdown migration: anon/PUBLIC lose EXECUTE on f(); service_role keeps it.
const MIG_LOCKDOWN = {
  "supabase/migrations/20260101000000_lock_f.sql":
    "REVOKE ALL ON FUNCTION public.f() FROM PUBLIC, anon;\nGRANT EXECUTE ON FUNCTION public.f() TO service_role;",
};
const F = "public.f()";

describe("check-db-grants-source guard (smoke)", () => {
  it("DGS-001: passes when prod matches — service_role has EXECUTE, anon/PUBLIC do not", () => {
    const prod: ProdRow[] = [{ kind: "function", role: "service_role", priv: "EXECUTE", objid: F }];
    expect(run(MIG_LOCKDOWN, prod)).toBe(0);
  });

  it("DGS-002: FLAGS (exit 1) an UNDER-grant — repo GRANTs service_role EXECUTE, prod lacks it (unapplied migration)", () => {
    expect(run(MIG_LOCKDOWN, [])).toBe(1);
  });

  it("DGS-003: FLAGS (exit 1) an OVER-grant — repo REVOKEs anon EXECUTE, prod still has it (unapplied lockdown)", () => {
    const prod: ProdRow[] = [
      { kind: "function", role: "service_role", priv: "EXECUTE", objid: F },
      { kind: "function", role: "anon", priv: "EXECUTE", objid: F },
    ];
    expect(run(MIG_LOCKDOWN, prod)).toBe(1);
  });

  it("DGS-004: FLAGS (exit 1) a PUBLIC-held leak — anon inherits EXECUTE via a PUBLIC grant the repo revoked", () => {
    // prod has the privilege granted to PUBLIC (grantee 0) → expands to anon → the revoke is a no-op in prod.
    const prod: ProdRow[] = [
      { kind: "function", role: "service_role", priv: "EXECUTE", objid: F },
      { kind: "function", role: "public", priv: "EXECUTE", objid: F },
    ];
    expect(run(MIG_LOCKDOWN, prod)).toBe(1);
  });

  it("DGS-005: fails CLOSED (exit 2) with no token and no fixture — a guard that can't verify must fail", () => {
    expect(run(MIG_LOCKDOWN, null)).toBe(2);
  });

  it("DGS-006: fails CLOSED (exit 2) on an UNREGISTERED dynamic grant tripwire (no sidecar entry)", () => {
    const mig = {
      "supabase/migrations/20260101000000_dyn.sql":
        "do $$ begin execute format('GRANT EXECUTE ON FUNCTION public.%I() TO anon', 'f'); end $$;",
    };
    expect(run(mig, [])).toBe(2);
  });

  it("DGS-007: a registered dynamic tripwire (waived) does not itself red; its static grants still reconcile", () => {
    const mig = {
      "supabase/migrations/20260101000000_dyn.sql":
        "GRANT USAGE ON SCHEMA private TO authenticated;\ndo $$ begin execute format('GRANT EXECUTE ON FUNCTION public.%I() TO anon', 'f'); end $$;",
    };
    const sidecar = { entries: {}, waived: { "20260101000000_dyn.sql": "reviewed: runtime %I fan-out" } };
    // static `GRANT USAGE ON SCHEMA private TO authenticated` must be PRESENT in prod → provide it.
    const prod: ProdRow[] = [{ kind: "schema", role: "authenticated", priv: "USAGE", objid: "private" }];
    expect(run(mig, prod, { sidecar })).toBe(0);
  });

  it("DGS-008: fails CLOSED (exit 2) when 0 grant expectations are derived (vacuous-green class)", () => {
    expect(
      run({ "supabase/migrations/20260101000000_x.sql": "create table public.x (id uuid);" }, [])
    ).toBe(2);
  });

  it("DGS-009: FLAGS (exit 1) a schema USAGE under-grant — repo GRANTs private USAGE, prod lacks it (the 2026-06-25 outage class)", () => {
    const mig = {
      "supabase/migrations/20260101000000_priv.sql": "GRANT USAGE ON SCHEMA private TO authenticated;",
    };
    expect(run(mig, [])).toBe(1);
  });

  it("DGS-010: the REAL repo migrations derive a non-empty grant surface (extract-only sanity)", () => {
    // No fixture, no root override: extract-only over the real corpus must pass (0) and derive grants.
    try {
      execFileSync("node", [GUARD], {
        stdio: "pipe",
        env: { ...process.env, DB_GRANTS_EXTRACT_ONLY: "1", DB_GRANTS_ALLOW_SEAMS: "1" },
      });
      expect(true).toBe(true);
    } catch {
      expect.unreachable("extract-only over the real repo should exit 0");
    }
  });
});
