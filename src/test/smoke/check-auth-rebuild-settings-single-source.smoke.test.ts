// Discrimination coverage for scripts/ci/check-auth-rebuild-settings-single-source.mjs (D-72 / D-71).
// Proves the guard CATCHES a hardcoded duration, a raw ms literal, and a redeclared AUTH_SETTINGS,
// PASSES a clean tree (settings files own the values; consumers import), and fails CLOSED. If the
// guard's rule is neutralized, one of these assertions goes red — so a green here is real evidence.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-auth-rebuild-settings-single-source.mjs");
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

const CLEAN = {
  [SCHEMA]: "export const SESSION_WARNING_LEAD_FLOOR_MS = 20_000;\n",
  [REG]:
    "export const AUTH_SETTINGS = { session: { member: { idleMs: 8 * 60 * 60 * 1000 } } };\n",
  [`${DIR}/flows/sign-in.flow.ts`]:
    'import { AUTH_SETTINGS } from "../domain/settings/auth-settings.registry";\n' +
    "export const idle = AUTH_SETTINGS.session.member.idleMs;\n",
};

describe("check-auth-rebuild-settings-single-source guard (discrimination)", () => {
  it("ARS-G1: PASSES a clean tree — settings files own values, consumers import AUTH_SETTINGS", () => {
    expect(runGuard(guardFixture(CLEAN))).toBe(0);
  });

  it("ARS-G2: FLAGS a hardcoded ms-duration constant in a consumer (Rule A)", () => {
    const r = guardFixture({ ...CLEAN, [`${DIR}/flows/bad.ts`]: "const idleMs = 30 * 60000;\n" });
    expect(runGuard(r)).toBe(1);
  });

  it("ARS-G3: FLAGS a raw ms-conversion literal in a consumer (Rule B)", () => {
    const r = guardFixture({ ...CLEAN, [`${DIR}/flows/bad.ts`]: "export const t = 5 * 60 * 1000;\n" });
    expect(runGuard(r)).toBe(1);
  });

  it("ARS-G4: FLAGS a redeclared AUTH_SETTINGS outside the registry owner (Rule C)", () => {
    const r = guardFixture({ ...CLEAN, [`${DIR}/flows/bad.ts`]: "const AUTH_SETTINGS = {};\n" });
    expect(runGuard(r)).toBe(1);
  });

  it("ARS-G5: fails CLOSED (exit 2) when the module root is missing", () => {
    expect(runGuard(guardFixture({ "README.md": "no module here" }))).toBe(2);
  });

  it("ARS-G6: fails CLOSED (exit 1) when the module has zero .ts files to scan", () => {
    expect(runGuard(guardFixture({ [`${DIR}/notes.md`]: "no ts here" }))).toBe(1);
  });

  it("ARS-G7: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
