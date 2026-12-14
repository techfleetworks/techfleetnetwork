#!/usr/bin/env node
// ci-lane: bespoke
/**
 * ARCH-REVIEW-LOG-001 guard: the architecture-review ledger must stay one-file-per-entry, and the
 * old shared append-only `docs/arch-reviews/log.jsonl` must never come back.
 *
 * WHY THIS EXISTS (the same collision class as duplicate ADR numbers / migration versions)
 * ----------------------------------------------------------------------------------------
 * `log.jsonl` was a SINGLE shared file that every architectural change appended one line to. Two
 * open PRs both append near the tail, so the instant one merges the other conflicts on the ledger —
 * exactly what blocked PR #562 (its entry collided with #564's after #564 merged). The fix is the
 * repo's established one: one file per entry under `docs/arch-reviews/entries/`, with a
 * collision-free `<YYYYMMDDTHHMMSSZ>-<slug>.json` name, so two PRs add two different paths and can
 * never conflict (GitHub ignores merge drivers when deciding mergeability, so a `.gitattributes
 * merge=union` driver would NOT have prevented the block — only distinct paths do). See
 * check-adr-number-collision.mjs for the sibling guard and docs/adr/20261213-arch-review-log-per-file.md.
 *
 * This guard is the STRUCTURAL GUARANTEE that the conflict class cannot return. It fails if:
 *   1. `docs/arch-reviews/log.jsonl` exists at all (the shared append file is retired — its
 *      reappearance, or any line added to it, re-opens the conflict class); or
 *   2. the `entries/` directory is missing/unreadable (fail closed — exit 2); or
 *   3. any entry is misnamed, is not a single JSON object, or is missing a required ledger field.
 *
 * Reads paths RELATIVE to cwd (like check-adr-number-collision.mjs), so its smoke test steers it
 * purely by running the real guard with cwd = a throwaway fixture.
 *
 * ci-guard-integrity: bespoke-dir-reader — enumerates the entries dir + checks a forbidden path (not a per-file content scan)
 */
import { existsSync } from "node:fs";
import { readEntries, fieldProblems, LEGACY_LOG, ENTRIES_DIR } from "./_arch-review-entries.mjs";

const problems = [];

// (1) The forbidden shared file. Its mere presence re-opens the merge-conflict class.
if (existsSync(LEGACY_LOG)) {
  console.error(
    `❌ ARCH-REVIEW-LOG-001: ${LEGACY_LOG} exists — the shared append-only review log is RETIRED.\n` +
      `   Every PR appending to one file collides on merge (the PR #562 block). Write each review as\n` +
      `   its own file under ${ENTRIES_DIR}/<YYYYMMDDTHHMMSSZ>-<slug>.json instead, and delete ${LEGACY_LOG}.`
  );
  process.exit(1);
}

// (2) The entries dir must exist + be readable, or we cannot verify — fail CLOSED (exit 2).
let entries;
try {
  entries = readEntries(ENTRIES_DIR);
} catch (e) {
  console.error(
    `❌ ARCH-REVIEW-LOG-001: cannot read the review ledger: ${e.message}. Failing closed.`
  );
  process.exit(2);
}

// (3) Every entry is one well-formed JSON object with the required ledger fields (readEntries has
// already enforced the name form + single-object shape + valid JSON).
for (const { name, obj } of entries) {
  for (const p of fieldProblems(obj)) problems.push(`${name}: ${p}`);
}

if (problems.length) {
  console.error(`❌ ARCH-REVIEW-LOG-001: ${problems.length} malformed review entry/entries:`);
  for (const p of problems) console.error(`   - ${p}`);
  process.exit(1);
}

console.log(
  `✓ ARCH-REVIEW-LOG-001: OK — no shared ${LEGACY_LOG}; ${entries.length} per-file review ` +
    `entr${entries.length === 1 ? "y" : "ies"} under ${ENTRIES_DIR}, all well-formed.`
);
