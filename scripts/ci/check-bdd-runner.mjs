#!/usr/bin/env node
// ci-lane: bespoke
/**
 * CHECK-BDD-RUNNER (ADR 20261110; auth rule inverted by ADR 20261206-auth-rebuild-test-cutover) — the
 * fail-closed gate that keeps the executable Gherkin runner honest. The 106 `.feature` scenarios used
 * to be documentation with no runner; now a strict cucumber-js job executes the implemented subset.
 * This guard proves the index that tracks that subset cannot silently drift and that no scenario is
 * silently dropped.
 *
 * Auth used to be EXCLUDED from the runner (the old rule 3 required every @auth feature to have status
 * `excluded-auth` / 0 executable). The auth rebuild now OWNS and WIRES its features, and the old
 * auth-contract test suite has been retired (ADR 20261206-auth-rebuild-test-cutover), so the auth BDD
 * is now the executable coverage for auth. Rule 3 is therefore INVERTED: the auth BDD surface must stay
 * LIVE — at least one auth feature must EXECUTE. This guarantees the surface RUNS; it is NOT a claim
 * that any specific flow (login/reset/MFA) is covered — most flows are still @pending specs awaiting
 * their rebuild. (Individual auth features may be @pending while the rebuild wires them; what must never
 * happen is the WHOLE auth set silently reverting to zero executable scenarios — a false green where the
 * auth Gherkin surface runs nothing at all.)
 *
 * The machine datastore `features/bdd-index.json` is DERIVED, not committed (ADR
 * 20261213-generated-bdd-index-not-committed): a committed generated artifact re-conflicts every
 * parallel PR on merge. So there is no committed copy to drift — this guard derives the index fresh
 * (buildIndex, the single source of truth) and validates that derivation directly, and reconciles it
 * against the one committed human view, `features/INDEX.md`. check-generated-bdd-index-uncommitted.mjs
 * enforces that the machine datastore is never re-committed.
 *
 * It asserts, FAIL-CLOSED:
 *   1. Every feature declares >=1 audience, all in the controlled vocabulary (audience enumeration).
 *   2. The auth BDD surface is LIVE — an auth feature (tagged @auth OR under src/features/auth-rebuild/)
 *      must exist in the real repo, and at least one must execute. Guards against the auth surface
 *      silently going dark; it does NOT assert per-flow coverage.
 *   3. The executable set is NON-EMPTY — an all-pending index would make the strict runner pass
 *      vacuously (zero scenarios), the exact false-green this gate exists to prevent.
 *   4. Every feature path appears in the human-readable `features/INDEX.md` with a matching status,
 *      `<exec> / <total>` count and audience list (the shared view can't omit or misreport a feature).
 *
 * Runs as its own step in the blocking `bdd` job (ci-lane: bespoke). The dir walk + zero-scan
 * fail-closed live in emit-bdd-index.mjs's buildIndex(), imported here — this guard reads only the
 * committed human view `features/INDEX.md` (readFileSync), so it is not a hand-rolled directory walk.
 *
 * Pinned by src/test/smoke/check-bdd-runner.smoke.test.ts (discrimination: neutralize the index →
 * the guard reds).
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIndex, AUDIENCE_VOCAB, isAuthFeature } from "./emit-bdd-index.mjs";

// BDD_INDEX_ROOT overrides the repo root ONLY for this guard's own smoke test (throwaway fixtures);
// never set in CI/production, so the shipped guard always reads the real repo. Must match the same
// override in emit-bdd-index.mjs so buildIndex() and the committed files resolve to one root.
const ROOT = process.env.BDD_INDEX_ROOT
  ? resolve(process.env.BDD_INDEX_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INDEX_MD = join(ROOT, "features/INDEX.md");

const die = (msg) => {
  console.error(`✖ check-bdd-runner: ${msg}`);
  process.exit(2);
};

function readText(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    die(`cannot read ${label} at ${path}: ${e.message}. Failing closed.`);
  }
}

// Derive the index fresh from the feature files — the single source of truth (buildIndex fails
// closed on zero features). There is no committed datastore to compare against: the derivation IS
// validated directly below, which removes the byte-drift class entirely (no committed copy, no
// formatter-rewrite trap, no "stale index" build break on parallel PRs).
let derived;
try {
  derived = buildIndex();
} catch (e) {
  die(`could not derive the index from the feature files: ${e.message}. Failing closed.`);
}

const violations = [];

const features = Array.isArray(derived.features) ? derived.features : [];
if (features.length === 0) die("derived zero features. Failing closed.");

// 1. Audience enumeration — every feature maps to >=1 in-vocab audience.
for (const f of features) {
  if (!Array.isArray(f.audiences) || f.audiences.length === 0) {
    violations.push(
      `${f.path}: no declared audience (add it to FEATURE_AUDIENCES in emit-bdd-index.mjs).`
    );
    continue;
  }
  const bad = f.audiences.filter((a) => !AUDIENCE_VOCAB.includes(a));
  if (bad.length) violations.push(`${f.path}: audience(s) not in vocabulary: ${bad.join(", ")}.`);
}

// 2. The auth BDD surface is LIVE (inverted by ADR 20261206-auth-rebuild-test-cutover): at least one
// auth feature must EXECUTE. This is NOT a claim that every auth flow is covered — only that the auth
// Gherkin surface runs at all, so it can never silently revert to zero executable auth scenarios (the
// false green the test cutover would otherwise create). An "auth feature" is one tagged @auth OR living
// in the auth-rebuild module — path-based too, so a new auth feature cannot dodge this rule by omitting
// the @auth tag. Individual auth features may be @pending while the rebuild wires them; the SET must stay
// live. In the real repo the auth module must exist at all (fixture runs, keyed by BDD_INDEX_ROOT, are
// exempt from the must-exist check since they carry a minimal tree).
// isAuthFeature is single-sourced in emit-bdd-index.mjs (imported above) so this guard, the traceability
// gate's Rule D, and the index can never diverge on what counts as an auth feature.
const authFeatures = features.filter(isAuthFeature);
const isFixtureRun = Boolean(process.env.BDD_INDEX_ROOT);
if (!isFixtureRun && authFeatures.length === 0) {
  violations.push(
    "no auth feature exists at all (none tagged @auth, none under src/features/auth-rebuild/) — the auth " +
      "behavioural contract has vanished from the repo; the auth BDD surface cannot go dark unnoticed."
  );
}
if (authFeatures.length > 0) {
  const authExecutable = authFeatures.reduce((n, f) => n + (f.scenarios.executable || 0), 0);
  if (authExecutable === 0) {
    violations.push(
      `${authFeatures.length} auth feature(s) exist but NONE execute — the auth BDD surface is dark ` +
        `(zero executable auth scenarios). Wire at least one auth feature to step definitions. Note: this ` +
        `rule guarantees the surface RUNS, not that any specific flow (login/reset/MFA) is covered.`
    );
  }
}

// 3. Non-vacuous executable set.
const totalExecutable = features.reduce((n, f) => n + (f.scenarios.executable || 0), 0);
if (totalExecutable === 0) {
  violations.push(
    "the executable set is EMPTY — the strict runner would execute zero scenarios and pass vacuously."
  );
}

// 4. Human-readable view lists every feature AND its status + counts match the datastore — so the
// prose view cannot silently drift from the JSON (a smaller version of the "docs that read like
// truth" defect this gate exists to kill). The table row that names a feature's path must also
// carry its status and its `<exec> / <total>` count.
const md = readText(INDEX_MD, "features/INDEX.md");
const mdLines = md.split(/\r?\n/);
for (const f of features) {
  const row = mdLines.find((l) => l.includes(f.path));
  if (!row) {
    violations.push(
      `${f.path}: not listed in features/INDEX.md (the shared view must not omit a feature).`
    );
    continue;
  }
  const count = `${f.scenarios.executable} / ${f.scenarios.total}`;
  if (!row.includes(f.status)) {
    violations.push(
      `${f.path}: features/INDEX.md row does not show status "${f.status}" (stale human view).`
    );
  }
  if (!row.includes(count)) {
    violations.push(
      `${f.path}: features/INDEX.md row does not show count "${count}" (stale human view).`
    );
  }
  // Audiences are also hand-written in the row; pin them to the datastore so the declared enumeration
  // cannot drift in the human view either (the row's audience cell is the whole comma-joined list).
  const audiences = (f.audiences ?? []).join(", ");
  if (audiences && !row.includes(audiences)) {
    violations.push(
      `${f.path}: features/INDEX.md row does not show audiences "${audiences}" (stale human view).`
    );
  }
}

if (violations.length) {
  console.error("✖ check-bdd-runner: BDD index / runner integrity violation(s):");
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

const authExecutableCount = authFeatures.reduce((n, f) => n + (f.scenarios.executable || 0), 0);
console.log(
  `✓ check-bdd-runner: ${features.length} features reconciled — ` +
    `${totalExecutable} executable scenario-definitions, ${derived.totals.pending} pending. ` +
    `Auth BDD surface live (${authExecutableCount} executable across ${authFeatures.length} auth feature(s); ` +
    `per-flow coverage grows as each rebuild lands). Datastore in sync with the feature files.`
);
