// Smoke coverage for scripts/ci/check-crypto-cipher-policy.mjs — the Route-A cipher-policy guard
// (ADR 20270101-auth-rebuild-quantum-safe-posture). It fails CI if the auth crypto paths use
// AES-128, a non-AEAD AES mode, or an asymmetric key-wrap for data at rest. These tests run the
// REAL guard against throwaway fixtures and assert exit codes: a clean crypto path passes, each
// forbidden pattern fails, the written-justification escape hatch passes, and a missing scan root
// fails CLOSED. The guard scans the relative roots supabase/functions + src/features/auth-rebuild,
// so fixtures steer it purely by running the real guard with cwd = the fixture root.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-crypto-cipher-policy.mjs");

afterAll(cleanupGuardFixtures);

function runGuard(root: string): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe" });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

// Both scan roots must exist or the shared harness fails closed — every fixture seeds a benign
// file in each, then adds the case under test.
const base = {
  "supabase/functions/_ok/index.ts": "export const ok = true;\n",
  "src/features/auth-rebuild/_ok.ts": "export const ok = true;\n",
};

describe("check-crypto-cipher-policy guard (smoke)", () => {
  it("CIPHER-001: passes a clean crypto path using AES-256-GCM", () => {
    const r = guardFixture({
      ...base,
      "src/features/auth-rebuild/seal.ts":
        "const algo = 'aes-256-gcm';\nexport function seal() { return algo; }\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("CIPHER-002: FLAGS AES-128 for auth data", () => {
    const r = guardFixture({
      ...base,
      "src/features/auth-rebuild/seal.ts": "const algo = 'aes-128-gcm';\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("CIPHER-003: FLAGS a non-AEAD AES mode (CBC)", () => {
    const r = guardFixture({
      ...base,
      "supabase/functions/seal/index.ts": "const c = createCipheriv('aes-256-cbc', key, iv);\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("CIPHER-003b: FLAGS a non-AEAD mode in a template-literal cipher name", () => {
    const r = guardFixture({
      ...base,
      "src/features/auth-rebuild/seal.ts": "const algo = `aes-${bits}-cbc`;\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("CIPHER-004: FLAGS an asymmetric key-wrap (publicEncrypt) for auth data", () => {
    const r = guardFixture({
      ...base,
      "src/features/auth-rebuild/wrap.ts": "const wrapped = publicEncrypt(pub, dataKey);\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("CIPHER-005: the written-justification escape hatch (@safe-crypto-policy) passes", () => {
    const r = guardFixture({
      ...base,
      "src/features/auth-rebuild/legacy.ts":
        "// @safe-crypto-policy — migration read-path for legacy aes-128 records, decrypt-only\nconst algo = 'aes-128-gcm';\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("CIPHER-006: fails CLOSED when a scan root is missing", () => {
    const r = guardFixture({ "supabase/functions/_ok/index.ts": "export const ok = true;\n" });
    expect(runGuard(r)).not.toBe(0);
  });

  it("CIPHER-007: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
