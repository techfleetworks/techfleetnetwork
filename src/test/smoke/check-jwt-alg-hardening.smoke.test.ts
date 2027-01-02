// Smoke coverage for scripts/ci/check-jwt-alg-hardening.mjs — the Route-C alg:none guard (ADR
// 20270101-auth-rebuild-quantum-safe-posture). It fails CI if an edge function accepts the JWT
// "none" algorithm, which would let an unsigned, forged token verify as valid. These tests run
// the REAL guard against throwaway fixtures and assert exit codes: a pinned-ES256 verify passes,
// each "none"-accepting form fails, the escape hatch passes, and a missing scan root fails CLOSED.
// The guard scans the relative root supabase/functions, so fixtures steer it by running the real
// guard with cwd = the fixture root.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-jwt-alg-hardening.mjs");

afterAll(cleanupGuardFixtures);

function runGuard(root: string): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe" });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

const base = { "supabase/functions/_ok/index.ts": "export const ok = true;\n" };

describe("check-jwt-alg-hardening guard (smoke)", () => {
  it("JWTALG-001: passes a verify that pins ES256", () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/auth-session/index.ts":
        "await jwtVerify(token, key, { algorithms: ['ES256'], issuer, audience });\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("JWTALG-002: FLAGS alg: 'none'", () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/auth-session/index.ts": "const header = { alg: 'none', typ: 'JWT' };\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("JWTALG-003: FLAGS algorithms: ['none'] in a verify", () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/auth-session/index.ts":
        "await jwtVerify(token, key, { algorithms: ['none'] });\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("JWTALG-004: FLAGS 'none' mixed into an algorithm allowlist", () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/auth-session/index.ts":
        "await jwtVerify(token, key, { algorithms: ['ES256', 'none'] });\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it('JWTALG-004b: FLAGS a quoted JSON header key "alg":"none"', () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/auth-session/config.ts": 'const header = { "alg": "none" };\n',
    });
    expect(runGuard(r)).toBe(1);
  });

  it("JWTALG-005: the written-justification escape hatch (@safe-jwt-alg) passes", () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/decode-only/index.ts":
        "// @safe-jwt-alg — decode-only diagnostics, never an authz decision\nconst h = { alg: 'none' };\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("JWTALG-006: fails CLOSED when the scan root is missing", () => {
    const r = guardFixture({ "README.md": "no functions dir here" });
    expect(runGuard(r)).not.toBe(0);
  });

  it("JWTALG-007: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
