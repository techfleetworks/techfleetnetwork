// Smoke + discrimination coverage for scripts/ci/check-generated-bdd-index-uncommitted.mjs —
// GEN-UNCOMMITTED-001. The generated BDD datastore features/bdd-index.json is DERIVED, not committed
// (ADR 20261213-generated-bdd-index-not-committed): committing it re-conflicts every parallel PR on
// merge. This guard fails closed if that artifact is ever tracked again.
//
// The guard enumerates `git ls-files`, so each scenario builds a REAL throwaway git repo (init +
// stage) under the GEN_UNCOMMITTED_ROOT seam and asserts exit codes: the artifact untracked → 0, the
// artifact tracked → 1 (for the RIGHT reason: exit 1 + the "COMMITTED" message, not merely non-zero),
// and fail-closed (nothing tracked / wrong root) → 2. A neutralized guard (always exit 0) would make
// the tracked-artifact case pass → this test reds, which is the discrimination the mutation gate needs.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { guardFixture, cleanupGuardFixtures } from "./support/guard-fixture";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-generated-bdd-index-uncommitted.mjs");

afterAll(cleanupGuardFixtures);

/**
 * Populate a throwaway git repo with the given files, `git add` them so `git ls-files` sees them (no
 * commit needed — the guard reads the index), then run the guard against it via the GEN_UNCOMMITTED_ROOT
 * seam. Returns the guard's exit code and captured output.
 */
function run(files: Record<string, string>): { code: number; out: string } {
  const root = guardFixture({}); // registered temp root (cleaned in afterAll), no files yet
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(root, rel);
    mkdirSync(resolve(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git(["init", "-q"]);
  git(["add", "-A"]); // stages everything written; `git ls-files` reads the index
  try {
    const stdout = execFileSync("node", [GUARD], {
      stdio: "pipe",
      env: { ...process.env, GEN_UNCOMMITTED_ROOT: root },
    });
    return { code: 0, out: stdout.toString() };
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

describe("check-generated-bdd-index-uncommitted guard (smoke)", () => {
  it("GEN-UNCOMMITTED-001: PASSES when the generated datastore is not tracked", () => {
    // A repo with real source but NO features/bdd-index.json in the index — the intended steady state.
    expect(
      run({ "features/INDEX.md": "# human view", "src/x.ts": "export const x = 1;" }).code
    ).toBe(0);
  });

  it("GEN-UNCOMMITTED-002: FLAGS (exit 1, for the right reason) when features/bdd-index.json is tracked", () => {
    const { code, out } = run({
      "features/bdd-index.json": '{"features":[]}\n',
      "features/INDEX.md": "# human view",
    });
    expect(code).toBe(1); // a rule violation, not a die (exit 2) or a git error
    expect(out).toMatch(/COMMITTED/); // reds because the forbidden path is tracked, not for some other reason
    expect(out).toMatch(/features\/bdd-index\.json/);
  });

  it("GEN-UNCOMMITTED-003: fails CLOSED (exit 2) when nothing is tracked (wrong root / empty index)", () => {
    // git init with no staged files → `git ls-files` is empty → the guard must not pass vacuously.
    expect(run({}).code).toBe(2);
  });
});
