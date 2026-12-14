// Smoke coverage for scripts/ci/check-arch-review-log.mjs — the ARCH-REVIEW-LOG-001 guard that
// keeps the architecture-review ledger one-file-per-entry and forbids the retired shared
// docs/arch-reviews/log.jsonl from coming back (the merge-conflict class that blocked PR #562).
// These run the REAL guard against fixtures and assert exit codes: a clean entries dir passes, a
// reappearing log.jsonl fails (the structural forbid), a malformed/misnamed entry fails, and a
// missing entries dir fails CLOSED.
//
// The guard reads its paths RELATIVE to process.cwd(), so fixtures steer it purely by cwd.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-arch-review-log.mjs");

afterAll(cleanupGuardFixtures);

/** Run the real guard with cwd=root; return exit code (0 clean, 1 violation, 2 fail-closed). */
function runGuard(root: string): number {
  try {
    execFileSync("node", [GUARD], { cwd: root, stdio: "pipe" });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

// A minimal well-formed ledger entry (the fields the reader requires).
const entry = (scope: string, files: string[]) =>
  JSON.stringify({
    date: "2026-12-13",
    ref: "test-branch",
    scope,
    files,
    matrix: { cells: files.length, cleared: files.length },
    findings: [],
    verdict: "PASS",
  }) + "\n";

const NAME = "20261213T000000Z-a-review.json";

describe("check-arch-review-log guard (smoke)", () => {
  it("LOG-001: passes an entries/ dir of well-formed entries and NO log.jsonl", () => {
    const r = guardFixture({
      [`docs/arch-reviews/entries/${NAME}`]: entry("a change", ["src/a.ts"]),
      "docs/arch-reviews/README.md": "ledger index\n",
    });
    expect(runGuard(r)).toBe(0);
  });

  it("LOG-002: FLAGS a reappearing shared log.jsonl (the forbidden conflict class)", () => {
    const r = guardFixture({
      [`docs/arch-reviews/entries/${NAME}`]: entry("a change", ["src/a.ts"]),
      "docs/arch-reviews/log.jsonl": entry("sneaky", ["src/a.ts"]),
    });
    expect(runGuard(r)).toBe(1);
  });

  it("LOG-002b: FLAGS a trivially-renamed shared append file (forbid is by SHAPE, not one path)", () => {
    // A re-created log.ndjson / reviews.jsonl re-opens the SAME class — the guard must catch it.
    const r = guardFixture({
      [`docs/arch-reviews/entries/${NAME}`]: entry("a change", ["src/a.ts"]),
      "docs/arch-reviews/reviews.ndjson": entry("sneaky", ["src/a.ts"]),
    });
    expect(runGuard(r)).toBe(1);
  });

  it("LOG-003: FLAGS an entry missing a required field (malformed)", () => {
    const bad =
      JSON.stringify({ date: "2026-12-13", ref: "b", scope: "x", files: ["src/a.ts"] }) + "\n"; // no matrix/findings/verdict
    const r = guardFixture({ [`docs/arch-reviews/entries/${NAME}`]: bad });
    expect(runGuard(r)).toBe(1);
  });

  it("LOG-004: fails CLOSED (exit 2) on a misnamed entry file (not <YYYYMMDDTHHMMSSZ>-<slug>.json)", () => {
    // A bad name means the ledger cannot be read as entries — fail closed, not a soft pass.
    const r = guardFixture({
      "docs/arch-reviews/entries/not-a-stamp.json": entry("x", ["src/a.ts"]),
    });
    expect(runGuard(r)).toBe(2);
  });

  it("LOG-004b: fails CLOSED (exit 2) on an entry whose stamp is not a real UTC instant", () => {
    const r = guardFixture({
      "docs/arch-reviews/entries/99999999T999999Z-fake.json": entry("x", ["src/a.ts"]),
    });
    expect(runGuard(r)).toBe(2);
  });

  it("LOG-005: fails CLOSED (exit 2) when the entries dir is missing", () => {
    const r = guardFixture({ "README.md": "no ledger here" });
    expect(runGuard(r)).toBe(2);
  });

  it("LOG-006: the real repo passes the guard", () => {
    expect(runGuard(REPO)).toBe(0);
  });
});
