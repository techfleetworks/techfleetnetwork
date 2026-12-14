// Shared reader for the architecture-review ledger (one-file-per-entry form).
//
// WHY A DIRECTORY, NOT ONE FILE
// -----------------------------
// The review ledger used to be a single shared append-only file,
// `docs/arch-reviews/log.jsonl`, that EVERY architectural change appended one line to. Two open
// PRs then both add a line near the tail, so the moment one merges the other conflicts — the exact
// class that blocked PR #562 (its entry collided with #564's). The fix is the SAME one the repo
// already uses for ADR ids and DB migration versions (check-adr-number-collision.mjs,
// check-migration-version-collision.mjs): give each entry its own file with a collision-free name,
// so two PRs add two different paths and can never conflict — on any host, with no merge driver
// (GitHub ignores merge drivers when it decides a PR's mergeability).
//
// Provenance: the directory form, the `<YYYYMMDDTHHMMSSZ>-<slug>.json` name, and the append-only
// file rule are the judge-arch skill's own documented standard (ADR-0108 in
// techfleetworks/enterprise-software-AI-skills, scripts/entry-log.mjs). This repo had drifted from
// it; see docs/adr/20261213-arch-review-log-per-file.md.
//
// Node built-ins only (runs in the dependency-free guard lane). Paths are passed in by the caller
// so a guard can read cwd-relative and its smoke test can steer it with a fixture cwd.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Canonical entry filename: a sortable UTC stamp then a slug. The stamp makes name-order the entry
// order, so "the latest entry for a change" stays well defined.
export const ENTRY_NAME = /^\d{8}T\d{6}Z-[a-z0-9][a-z0-9._-]*\.json$/;

// Repo-relative locations (callers join these onto a base/cwd).
export const LEGACY_LOG = "docs/arch-reviews/log.jsonl";
export const ENTRIES_DIR = "docs/arch-reviews/entries";

// Every ledger entry must carry these (all 15 migrated entries do). The reader does not invent a
// schema — it pins the fields the ledger has always had and the coverage gate relies on
// (`ref`/`change` to key the review to a change, `files` to prove per-file coverage).
export const REQUIRED_FIELDS = ["date", "ref", "scope", "files", "matrix", "findings", "verdict"];

/**
 * Read every entry under `dir`, oldest first (name-sorted). A README.md is the dir's prose index,
 * never an entry. Throws an Error naming the problem (missing dir, empty, bad name, bad JSON) so a
 * misnamed or malformed entry fails LOUD rather than being silently skipped — a skipped review
 * would read as "no review at all". Returns [{ name, obj }].
 */
export function readEntries(dir) {
  if (!existsSync(dir)) throw new Error(`entries dir not found: ${dir}`);
  if (!statSync(dir).isDirectory()) throw new Error(`entries path is not a directory: ${dir}`);
  const names = readdirSync(dir)
    .filter((n) => n !== "README.md")
    .sort();
  const bad = names.filter((n) => !ENTRY_NAME.test(n));
  if (bad.length) {
    throw new Error(
      `entry file name(s) not in <YYYYMMDDTHHMMSSZ>-<slug>.json form: ${bad.join(", ")}`
    );
  }
  if (names.length === 0) throw new Error(`entries dir has no entries: ${dir}`);
  return names.map((n) => {
    let obj;
    try {
      obj = JSON.parse(readFileSync(join(dir, n), "utf8"));
    } catch (e) {
      throw new Error(`entry ${n} is not valid JSON: ${e.message}`);
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      throw new Error(`entry ${n} must hold exactly one JSON object`);
    }
    return { name: n, obj };
  });
}

/** Problems with one entry object's required fields (empty array = well-formed). */
export function fieldProblems(obj) {
  const problems = [];
  for (const f of REQUIRED_FIELDS) {
    if (!(f in obj)) {
      problems.push(`missing required field "${f}"`);
      continue;
    }
    if (f === "files" && !Array.isArray(obj.files)) problems.push(`"files" must be an array`);
    if (f === "findings" && !Array.isArray(obj.findings))
      problems.push(`"findings" must be an array`);
  }
  return problems;
}

/** The entries whose `change`/`ref` identifies them with `change` (latest last). */
export function entriesForChange(entries, change) {
  return entries.filter(({ obj }) =>
    [obj.change, obj.ref]
      .filter((v) => typeof v === "string")
      .some((v) => v === change || v.includes(change))
  );
}
