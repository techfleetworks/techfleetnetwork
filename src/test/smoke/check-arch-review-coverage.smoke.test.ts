// Smoke coverage for scripts/ci/check-arch-review-coverage.mjs — the ARCH-REVIEW-COVERAGE-001 gate
// that requires a change's review entry (under docs/arch-reviews/entries/) to list every changed
// code file. Advisory by default (ADR-0025 observe-then-block); blocking under --enforce/ENFORCE=1.
// These run the REAL guard against cwd-steered fixtures and assert exit codes, INCLUDING the
// discriminating red case (an unreviewed file under --enforce exits 1), so the test fails if the
// guard is neutralized.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-arch-review-coverage.mjs");

afterAll(cleanupGuardFixtures);

/** Run the real guard with args + cwd=root; return exit code. */
function runGuard(root: string, args: string[], env: Record<string, string> = {}): number {
  try {
    execFileSync("node", [GUARD, ...args], {
      cwd: root,
      stdio: "pipe",
      env: { ...process.env, ...env },
    });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

const NAME = "20261213T000000Z-a-review.json";
const fixtureWith = (files: string[]) =>
  guardFixture({
    [`docs/arch-reviews/entries/${NAME}`]:
      JSON.stringify({
        date: "2026-12-13",
        ref: "feat/my-change (vs origin/main)",
        scope: "a change",
        files,
        matrix: {},
        findings: [],
        verdict: "PASS",
      }) + "\n",
  });

describe("check-arch-review-coverage guard (smoke)", () => {
  it("COV-001: --enforce passes when every changed file is in the entry's files", () => {
    const r = fixtureWith(["src/a.ts", "src/b.ts"]);
    expect(
      runGuard(r, [
        "--change",
        "feat/my-change",
        "--changed-list",
        "src/a.ts,src/b.ts",
        "--enforce",
      ])
    ).toBe(0);
  });

  it("COV-002: --enforce FLAGS an unreviewed changed file (the discriminating red case)", () => {
    const r = fixtureWith(["src/a.ts"]);
    expect(
      runGuard(r, [
        "--change",
        "feat/my-change",
        "--changed-list",
        "src/a.ts,src/c.ts",
        "--enforce",
      ])
    ).toBe(1);
  });

  it("COV-003: --enforce FLAGS when no entry is keyed to the change", () => {
    const r = fixtureWith(["src/a.ts"]);
    expect(
      runGuard(r, ["--change", "feat/unknown", "--changed-list", "src/a.ts", "--enforce"])
    ).toBe(1);
  });

  it("COV-004: advisory (no --enforce) does NOT block even with a gap (exit 0)", () => {
    const r = fixtureWith(["src/a.ts"]);
    expect(runGuard(r, ["--change", "feat/my-change", "--changed-list", "src/a.ts,src/c.ts"])).toBe(
      0
    );
  });

  it("COV-005: fails CLOSED (exit 2) with no --change", () => {
    const r = fixtureWith(["src/a.ts"]);
    expect(runGuard(r, ["--changed-list", "src/a.ts", "--enforce"])).toBe(2);
  });

  it("COV-006: --selftest proves the gate discriminates (exit 0)", () => {
    const r = fixtureWith(["src/a.ts"]);
    expect(runGuard(r, ["--selftest"])).toBe(0);
  });

  it("COV-007: rejects a commit SHA as --change (fail closed, exit 2)", () => {
    const r = fixtureWith(["src/a.ts"]);
    expect(
      runGuard(r, ["--change", "a".repeat(40), "--changed-list", "src/a.ts", "--enforce"])
    ).toBe(2);
  });

  it("COV-008: ENFORCE=1 env promotes a gap to blocking (exit 1)", () => {
    const r = fixtureWith(["src/a.ts"]);
    expect(
      runGuard(r, ["--change", "feat/my-change", "--changed-list", "src/a.ts,src/c.ts"], {
        ENFORCE: "1",
      })
    ).toBe(1);
  });
});
