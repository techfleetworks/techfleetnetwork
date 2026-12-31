// Discrimination coverage for scripts/ci/check-auth-settings-source.mjs (Feature 1.1, D-4, TR-3).
// Proves the gate CATCHES a secret-shaped value in the settings file (Rule S / AUTH-BDD-0944) and a
// confirmation-code length that disagrees with the registry (Rule L / AUTH-BDD-0933/0934), ACCEPTS a
// length that agrees, PASSES a clean tree, and fails CLOSED when the registry (the single source of the
// expected length) is missing. If either rule is neutralized, one assertion goes red — so green is real.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-auth-settings-source.mjs");
const DIR = "src/features/auth-rebuild";
const REG = `${DIR}/domain/settings/auth-settings.registry.ts`;
const SCHEMA = `${DIR}/domain/settings/auth-settings.schema.ts`;

afterAll(cleanupGuardFixtures);

/** Run the real guard with cwd=root; return exit code (0 clean, 1 violation/zero-scan, 2 fail-closed). */
function runGuard(root: string): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe" });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

// A clean tree: the registry pins code.length=8 (the single source), the schema states the contract,
// and a consumer reads the length from AUTH_SETTINGS rather than hardcoding it.
const CLEAN = {
  [SCHEMA]: "export const codeLength = 'z.number().int().min(6).max(10)';\n",
  [REG]: "export const AUTH_SETTINGS = { code: { length: 8 }, mainAddress: 'https://www.techfleet.network' };\n",
  [`${DIR}/flows/confirm.flow.ts`]:
    'import { AUTH_SETTINGS } from "../domain/settings/auth-settings.registry";\n' +
    "export const slots = AUTH_SETTINGS.code.length;\n",
};

describe("check-auth-settings-source guard (discrimination)", () => {
  it("ACG-G1: PASSES a clean tree — no secret in the file, consumer reads code.length from the registry", () => {
    expect(runGuard(guardFixture(CLEAN))).toBe(0);
  });

  it("ACG-G2: FLAGS a 6-digit code regex in a consumer while the registry says 8 (Rule L / HB-3 / 0933)", () => {
    const r = guardFixture({ ...CLEAN, [`${DIR}/flows/bad.ts`]: "export const re = /^\\d{6}$/;\n" });
    expect(runGuard(r)).toBe(1);
  });

  it("ACG-G3: FLAGS a 6-slot OTP input in a consumer while the registry says 8 (Rule L / 0933)", () => {
    const r = guardFixture({ ...CLEAN, [`${DIR}/flows/bad.tsx`]: "export const box = <input maxLength={6} />;\n" });
    expect(runGuard(r)).toBe(1);
  });

  it("ACG-G4: ACCEPTS a code-length literal that AGREES with the registry (8) — only disagreement reds", () => {
    const r = guardFixture({ ...CLEAN, [`${DIR}/flows/ok.ts`]: "export const re = /^\\d{8}$/;\n" });
    expect(runGuard(r)).toBe(0);
  });

  it("ACG-G5: FLAGS a secret-shaped value stored in the settings file (Rule S / D-4 / 0944)", () => {
    const leaked =
      "export const AUTH_SETTINGS = { code: { length: 8 }, k: 'eyJhbGciOiJIUzI1NiJ9.payloadhere' };\n";
    expect(runGuard(guardFixture({ ...CLEAN, [REG]: leaked }))).toBe(1);
  });

  it("ACG-G6: fails CLOSED (exit 2) when the registry — the single source of the expected length — is absent", () => {
    const noReg = { [SCHEMA]: CLEAN[SCHEMA], [`${DIR}/flows/confirm.flow.ts`]: CLEAN[`${DIR}/flows/confirm.flow.ts`] };
    expect(runGuard(guardFixture(noReg))).toBe(2);
  });

  it("ACG-G7: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
