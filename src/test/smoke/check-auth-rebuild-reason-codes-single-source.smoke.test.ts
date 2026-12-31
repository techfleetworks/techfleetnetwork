// Discrimination coverage for scripts/ci/check-auth-rebuild-reason-codes-single-source.mjs
// (Feature 1.9 / TR-1 / D-41). Proves the guard CATCHES a redeclared closed list, a redeclared
// derived map, and a second z.enum of reason codes; PASSES a clean tree (owners declare, consumers
// import); and fails CLOSED. If the guard's rule is neutralized, one of these assertions goes red —
// so a green here is real evidence (verifiable-quality-gates).
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-auth-rebuild-reason-codes-single-source.mjs");
const DIR = "src/features/auth-rebuild";
const RDIR = `${DIR}/domain/reason-codes`;
const SCHEMA = `${RDIR}/reason-codes.schema.ts`;
const REGISTRY = `${RDIR}/reason-codes.registry.ts`;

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

// A clean tree: the schema owner declares REASON_CODES + the one z.enum; the registry owner declares
// the derived maps; a consumer imports. Guard text-scans, so these need not be runnable TS.
const CLEAN = {
  [SCHEMA]:
    'export const REASON_CODES = ["invalid_credentials"] as const;\n' +
    'export const reasonCodeSchema = z.enum(["invalid_credentials"]);\n',
  [REGISTRY]:
    "export const REASON_CODES_REGISTRY = [];\n" +
    "export const REASON_CODE_MESSAGES = {};\n" +
    "export const REASON_CODE_CAUSES = {};\n",
  [`${DIR}/flows/sign-in.flow.ts`]:
    'import { REASON_CODE_MESSAGES } from "../domain/reason-codes/reason-codes.registry";\n' +
    "export const msg = REASON_CODE_MESSAGES;\n",
};

describe("check-auth-rebuild-reason-codes-single-source guard (discrimination)", () => {
  it("RCG1: PASSES a clean tree — owners declare, consumers import", () => {
    expect(runGuard(guardFixture(CLEAN))).toBe(0);
  });

  it("RCG2: FLAGS a redeclared REASON_CODES in a consumer (Rule A)", () => {
    const r = guardFixture({ ...CLEAN, [`${DIR}/flows/bad.ts`]: 'const REASON_CODES = ["x"];\n' });
    expect(runGuard(r)).toBe(1);
  });

  it("RCG3: FLAGS a redeclared REASON_CODE_MESSAGES in a consumer (Rule B)", () => {
    const r = guardFixture({
      ...CLEAN,
      [`${DIR}/flows/bad.ts`]: "const REASON_CODE_MESSAGES = {};\n",
    });
    expect(runGuard(r)).toBe(1);
  });

  it("RCG4: FLAGS a second z.enum of reason codes in a consumer (Rule C)", () => {
    const r = guardFixture({
      ...CLEAN,
      [`${DIR}/flows/bad.ts`]: 'const E = z.enum(["invalid_credentials", "account_locked"]);\n',
    });
    expect(runGuard(r)).toBe(1);
  });

  it("RCG5: fails CLOSED (exit 2) when the module root is missing", () => {
    expect(runGuard(guardFixture({ "README.md": "no module here" }))).toBe(2);
  });

  it("RCG6: fails CLOSED (exit 1) when the module has zero .ts files to scan", () => {
    expect(runGuard(guardFixture({ [`${DIR}/notes.md`]: "no ts here" }))).toBe(1);
  });

  it("RCG7: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
