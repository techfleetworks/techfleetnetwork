#!/usr/bin/env node
// ci-lane: bespoke
// ci-guard-integrity: bespoke-dir-reader — enumerates `git ls-files` to prove a generated path is
// NOT tracked; it reads no file contents and runs no scan harness, and fails closed on a git error.
/**
 * GEN-UNCOMMITTED-001 — the generated BDD datastore `features/bdd-index.json` must NOT be committed.
 *
 * WHY THIS EXISTS
 * ---------------
 * `features/bdd-index.json` is DERIVED from the `.feature` files by scripts/ci/emit-bdd-index.mjs.
 * While it was committed, every parallel PR that touched any feature regenerated it, so each PR that
 * merged left a different committed copy and mechanically re-conflicted every other open PR on that
 * one file — the "manufactured cascade" this repo is removing (ADR 20261213-generated-bdd-index-not-
 * committed; sibling: ADR 20261213-arch-review-log-per-file). The fix is to stop committing the
 * artifact: CI re-derives and validates it in-memory (check-bdd-runner.mjs), so there is nothing to
 * drift and nothing to conflict. gitignore stops it ENTERING for a clean checkout; this guard stops
 * it RE-ENTERING — e.g. a PR branched before the removal still tracks it, or someone `git add -f`s it.
 *
 * It asserts, FAIL-CLOSED:
 *   - none of the FORBIDDEN generated paths appears in `git ls-files` (the tracked set). A tracked
 *     match → exit 1 with the remediation. A git failure or an empty tracked set (wrong root) → exit 2.
 *
 * Bespoke reader: enumerates `git ls-files` (like check-no-bom.mjs) — not a content scan, so it does
 * not use the _guard.mjs harness; self-declares bespoke-dir-reader above (ADR-0046). The
 * GEN_UNCOMMITTED_ROOT seam overrides the root ONLY for this guard's smoke test (throwaway git repos).
 * Pinned by src/test/smoke/check-generated-bdd-index-uncommitted.smoke.test.ts.
 */
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.GEN_UNCOMMITTED_ROOT
  ? resolve(process.env.GEN_UNCOMMITTED_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Generated/derived artifacts that must never be tracked. Add a path here when a new generated
// bookkeeping file is de-committed under the same ADR — the guard then forbids it repo-wide.
const FORBIDDEN = ["features/bdd-index.json"];

const die = (msg) => {
  console.error(`✖ check-generated-bdd-index-uncommitted: ${msg}`);
  process.exit(2);
};

let tracked;
try {
  tracked = execFileSync("git", ["ls-files"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean);
} catch (e) {
  die(`cannot list tracked files (git ls-files) in ${ROOT}: ${e.message}. Failing closed.`);
}
if (tracked.length === 0)
  die(`git ls-files matched 0 tracked files under ${ROOT} — wrong root? Failing closed.`);

const trackedSet = new Set(tracked);
const committed = FORBIDDEN.filter((p) => trackedSet.has(p));

if (committed.length) {
  console.error(
    `✖ check-generated-bdd-index-uncommitted: ${committed.length} generated artifact(s) are COMMITTED ` +
      `but must not be (they re-conflict every parallel PR on merge):`
  );
  for (const p of committed) console.error(`  - ${p}`);
  console.error(
    `\nUntrack it (keep the local copy): \`git rm --cached ${committed.join(" ")}\`. It is already ` +
      `gitignored; regenerate on demand with \`npm run emit:bdd-index\`. CI derives and validates it ` +
      `in-memory (check-bdd-runner.mjs). See docs/adr/20261213-generated-bdd-index-not-committed.md.`
  );
  process.exit(1);
}

console.log(
  `✓ check-generated-bdd-index-uncommitted: OK — ${FORBIDDEN.length} generated path(s) confirmed ` +
    `untracked (${FORBIDDEN.join(", ")}); scanned ${tracked.length} tracked files.`
);
