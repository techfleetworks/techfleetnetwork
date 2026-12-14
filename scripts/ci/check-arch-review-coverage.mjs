#!/usr/bin/env node
// ci-lane: bespoke
/**
 * ARCH-REVIEW-COVERAGE-001 — a change's architectural review must actually COVER the code it
 * changed. Reads the one-file-per-entry ledger under `docs/arch-reviews/entries/` and requires the
 * review entry keyed to this change to list every changed code file in its `files`.
 *
 * ADVISORY by default, exactly like the LLM arch review (ADR-0025, "observe then block"): on a real
 * change it reports gaps but exits 0, so it never blocks a PR before the team trusts it. It is
 * promoted to blocking with `--enforce` or `ENFORCE=1` (then a gap exits 1). This is the mechanical
 * complement to the LLM reviewer — it reads the committed ledger rather than re-judging the diff.
 *
 * NON-VACUITY, PROVEN EVERY RUN: `--selftest` runs the coverage logic against built-in clean / gap /
 * no-entry fixtures and exits non-zero if it fails to pass the clean case or fails to catch a gap —
 * so CI proves on every run that the gate still discriminates (verifiable-quality-gates). That is
 * the mode wired into CI; it needs no PR diff and never blocks.
 *
 *   node check-arch-review-coverage.mjs --selftest
 *   node check-arch-review-coverage.mjs --change <branch-or-pr-ref> --changed-list a.ts,b.ts [--enforce]
 *
 * --change is a STABLE ref the entry is keyed to (branch name / pr-123), NEVER this change's own
 * commit SHA: the entry is committed IN the change, so no entry can carry its own commit SHA
 * (keying on it is permanently unsatisfiable — the judge-arch skill's #213 lesson).
 *
 * ci-guard-integrity: bespoke-dir-reader — reads the entries dir + a passed changed-list (not a per-file content scan)
 */
import { readEntries, entriesForChange, ENTRIES_DIR } from "./_arch-review-entries.mjs";

const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (n) => args.includes(n);

// A ledger `files` item may carry a human annotation, e.g. "src/x.tsx (deleted)" — compare on the
// leading path token only, slashes normalized, so coverage is robust to those notes.
const normPath = (s) => String(s).trim().split(/\s+/)[0].split("\\").join("/");

/** Problems covering `changed` with the entry keyed to `change` (empty array = fully covered). */
export function coverageProblems(entries, change, changed) {
  const matching = entriesForChange(entries, change);
  if (matching.length === 0) {
    return [
      `no review entry whose ref/change identifies "${change}" — append a review for THIS change ` +
        `(a stale entry for an unrelated change does not count).`,
    ];
  }
  const entry = matching[matching.length - 1]; // latest
  const covered = new Set((entry.obj.files || []).map(normPath));
  const problems = [];
  for (const f of changed) {
    if (!covered.has(normPath(f))) {
      problems.push(`${normPath(f)}: not listed in review entry ${entry.name} (unreviewed)`);
    }
  }
  return problems;
}

// --- --selftest: prove the gate still discriminates, every run (advisory, never blocks) ----------
if (has("--selftest")) {
  const E = [
    {
      name: "20260101T000000Z-selftest.json",
      obj: { ref: "selftest-branch", files: ["src/a.ts", "src/b.ts"] },
    },
  ];
  const clean = coverageProblems(E, "selftest-branch", ["src/a.ts"]);
  const gap = coverageProblems(E, "selftest-branch", ["src/a.ts", "src/c.ts"]);
  const noEntry = coverageProblems(E, "other-branch", ["src/a.ts"]);
  const fails = [];
  if (clean.length !== 0) fails.push(`clean case wrongly reported a gap: ${clean.join("; ")}`);
  if (gap.length === 0)
    fails.push("gap case (src/c.ts unreviewed) was NOT caught — gate is vacuous");
  if (noEntry.length === 0) fails.push("no-matching-entry case was NOT caught — gate is vacuous");
  if (fails.length) {
    console.error(`❌ ARCH-REVIEW-COVERAGE-001 selftest: the coverage gate is BROKEN:`);
    for (const f of fails) console.error(`   - ${f}`);
    process.exit(1);
  }
  console.log(
    `✓ ARCH-REVIEW-COVERAGE-001 selftest: OK — passes a covered change, catches an unreviewed file ` +
      `and a missing entry (gate discriminates; advisory on real PRs unless --enforce/ENFORCE=1).`
  );
  process.exit(0);
}

// --- normal mode: check a real change --------------------------------------------------------------
const change = opt("--change");
const changedArg = opt("--changed-list");
const enforce = has("--enforce") || process.env.ENFORCE === "1";

if (!change) {
  console.error(`❌ ARCH-REVIEW-COVERAGE-001: no --change <ref> given (fail closed).`);
  process.exit(2);
}
if (/^[0-9a-f]{40}$/i.test(change) || /^[0-9a-f]{64}$/i.test(change)) {
  console.error(
    `❌ ARCH-REVIEW-COVERAGE-001: --change "${change}" is a commit SHA, which can never match an ` +
      `entry (the entry is committed IN this change). Key --change on a stable branch/PR ref.`
  );
  process.exit(2);
}
if (!changedArg) {
  console.error(`❌ ARCH-REVIEW-COVERAGE-001: no --changed-list given (fail closed).`);
  process.exit(2);
}
const changed = changedArg
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (changed.length === 0) {
  console.error(`❌ ARCH-REVIEW-COVERAGE-001: empty --changed-list (fail closed).`);
  process.exit(2);
}

let entries;
try {
  entries = readEntries(ENTRIES_DIR);
} catch (e) {
  console.error(
    `❌ ARCH-REVIEW-COVERAGE-001: cannot read the review ledger: ${e.message}. Failing closed.`
  );
  process.exit(2);
}

const problems = coverageProblems(entries, change, changed);
if (problems.length) {
  const tag = enforce ? "❌" : "⚠";
  console.error(
    `${tag} ARCH-REVIEW-COVERAGE-001${enforce ? "" : " [advisory]"}: ${problems.length} coverage gap(s) for "${change}":`
  );
  for (const p of problems) console.error(`   - ${p}`);
  if (enforce) process.exit(1);
  console.error(
    `   (advisory — not blocking; set --enforce or ENFORCE=1 to block. ADR-0025 observe-then-block.)`
  );
  process.exit(0);
}
console.log(
  `✓ ARCH-REVIEW-COVERAGE-001: OK — all ${changed.length} changed file(s) covered by the review ` +
    `entry keyed to "${change}".`
);
