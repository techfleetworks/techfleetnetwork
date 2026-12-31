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
 *   1. ANY shared append-log-shaped file (`*.jsonl` / `*.ndjson`) exists anywhere under
 *      `docs/arch-reviews/` — the retired `log.jsonl`, or a trivially-renamed `reviews.jsonl` /
 *      `log.ndjson`, would each re-open the merge-conflict class, so the forbid is by SHAPE, not one
 *      exact path; or
 *   2. the `entries/` directory is missing/unreadable (fail closed — exit 2); or
 *   3. any entry is misnamed, has an implausible stamp, is not a single JSON object, or is missing a
 *      required ledger field.
 *
 * Reads paths RELATIVE to cwd (like check-adr-number-collision.mjs), so its smoke test steers it
 * purely by running the real guard with cwd = a throwaway fixture.
 *
 * ci-guard-integrity: bespoke-dir-reader — walks the arch-reviews dir for forbidden shapes + reads entries (not a per-file content scan)
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readEntries, fieldProblems, ENTRIES_DIR } from "./_arch-review-entries.mjs";

const ARCH_REVIEWS_DIR = "docs/arch-reviews";
const SHARED_APPEND_SHAPE = /\.(jsonl|ndjson)$/i; // one-object-per-line = a shared append point

const problems = [];

/** Every file under `dir` (recursive), repo-relative; [] if the dir is absent. */
function walkFiles(dir, out = []) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const full = join(dir, n);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else out.push(full.split("\\").join("/"));
  }
  return out;
}

// (1) Forbid the shared-append SHAPE anywhere under docs/arch-reviews/. Its presence re-opens the
// merge-conflict class, whatever the file is named.
const sharedAppend = walkFiles(ARCH_REVIEWS_DIR).filter((f) => SHARED_APPEND_SHAPE.test(f));
if (sharedAppend.length) {
  console.error(
    `❌ ARCH-REVIEW-LOG-001: shared append-only review log(s) present (RETIRED):\n` +
      sharedAppend.map((f) => `   - ${f}`).join("\n") +
      `\n   Every PR appending to one shared file collides on merge (the PR #562 block). Write each\n` +
      `   review as its own file under ${ENTRIES_DIR}/<YYYYMMDDTHHMMSSZ>-<slug>.json, and delete these.`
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
  `✓ ARCH-REVIEW-LOG-001: OK — no shared *.jsonl/*.ndjson under ${ARCH_REVIEWS_DIR}; ` +
    `${entries.length} per-file review entr${entries.length === 1 ? "y" : "ies"} under ${ENTRIES_DIR}, all well-formed.`
);
