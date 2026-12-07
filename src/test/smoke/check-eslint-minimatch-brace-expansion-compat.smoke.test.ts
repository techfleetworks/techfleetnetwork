// Smoke coverage for scripts/ci/check-eslint-minimatch-brace-expansion-compat.mjs — the
// ESLINT-BE-COMPAT-001 guard that fails CI if any minimatch@3 is paired with brace-expansion@>=3,
// the exact combination that throws "expand is not a function" and crashes every eslint run
// (the required ci/gate lint step + the git hooks). See ADR 20261206-dependency-advisory-freeze-structural.
//
// The guard reads package-lock.json relative to process.cwd(), so these tests steer it purely by
// running the REAL guard with cwd = a fixture root (mirrors check-adr-number-collision.smoke).
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-eslint-minimatch-brace-expansion-compat.mjs");

afterAll(cleanupGuardFixtures);

/** Run the real guard with cwd=root; return the exit code (0 safe, 1 violation, 2 fail-closed). */
function runGuard(root: string): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe" });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

const lock = (packages: Record<string, unknown>) =>
  JSON.stringify({ name: "fixture", lockfileVersion: 3, packages });

describe("check-eslint-minimatch-brace-expansion-compat guard (smoke)", () => {
  it("BEC-001: PASSES when a minimatch@3 pairs with a patched brace-expansion@1.x (nested)", () => {
    const r = guardFixture({
      "package-lock.json": lock({
        "": {},
        "node_modules/minimatch": { version: "10.2.5" },
        "node_modules/brace-expansion": { version: "5.0.12" },
        "node_modules/eslint-plugin-jsx-a11y": { version: "6.10.2" },
        "node_modules/eslint-plugin-jsx-a11y/node_modules/minimatch": { version: "3.1.5" },
        "node_modules/eslint-plugin-jsx-a11y/node_modules/brace-expansion": { version: "1.1.12" },
      }),
    });
    expect(runGuard(r)).toBe(0);
  });

  it("BEC-002: FLAGS a minimatch@3 that resolves up to brace-expansion@5 (the real crash combo)", () => {
    const r = guardFixture({
      "package-lock.json": lock({
        "": {},
        "node_modules/minimatch": { version: "10.2.5" },
        "node_modules/brace-expansion": { version: "5.0.12" },
        "node_modules/@eslint/config-array": { version: "0.21.0" },
        // no nested brace-expansion → walks up to the top-level 5.0.12 (the object export)
        "node_modules/@eslint/config-array/node_modules/minimatch": { version: "3.1.5" },
      }),
    });
    expect(runGuard(r)).toBe(1);
  });

  it("BEC-003: FLAGS a minimatch@3 paired with brace-expansion@3 (boundary: 3 already breaks CJS)", () => {
    const r = guardFixture({
      "package-lock.json": lock({
        "": {},
        "node_modules/minimatch": { version: "3.1.5" },
        "node_modules/brace-expansion": { version: "3.0.1" },
      }),
    });
    expect(runGuard(r)).toBe(1);
  });

  it("BEC-004: PASSES when there is no minimatch@3 at all (eslint stack on minimatch@10)", () => {
    const r = guardFixture({
      "package-lock.json": lock({
        "": {},
        "node_modules/minimatch": { version: "10.2.5" },
        "node_modules/brace-expansion": { version: "5.0.12" },
      }),
    });
    expect(runGuard(r)).toBe(0);
  });

  it("BEC-005: fails CLOSED (exit 2) when package-lock.json is missing", () => {
    const r = guardFixture({ "README.md": "no lockfile here" });
    expect(runGuard(r)).toBe(2);
  });

  it("BEC-006: fails CLOSED (exit 2) when the lockfile is unparseable", () => {
    const r = guardFixture({ "package-lock.json": "{ this is not json" });
    expect(runGuard(r)).toBe(2);
  });

  it("BEC-007: fails CLOSED (exit 2) when the lockfile has no packages map", () => {
    const r = guardFixture({
      "package-lock.json": JSON.stringify({ name: "x", lockfileVersion: 1 }),
    });
    expect(runGuard(r)).toBe(2);
  });

  it("BEC-008: fails CLOSED (exit 2) when the lockfile contains zero minimatch (not what we verify)", () => {
    const r = guardFixture({
      "package-lock.json": lock({ "": {}, "node_modules/brace-expansion": { version: "5.0.12" } }),
    });
    expect(runGuard(r)).toBe(2);
  });

  it("BEC-009: the REAL committed lockfile passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
