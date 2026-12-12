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
 * It asserts, FAIL-CLOSED:
 *   1. The committed datastore `features/bdd-index.json` is byte-identical to a fresh derivation from
 *      the `.feature` files (feature files are the source of truth — a stale index fails the build).
 *   2. Every feature declares >=1 audience, all in the controlled vocabulary (audience enumeration).
 *   3. The auth BDD surface is LIVE — an auth feature (tagged @auth OR under src/features/auth-rebuild/)
 *      must exist in the real repo, and at least one must execute. Guards against the auth surface
 *      silently going dark; it does NOT assert per-flow coverage.
 *   4. The executable set is NON-EMPTY — an all-pending index would make the strict runner pass
 *      vacuously (zero scenarios), the exact false-green this gate exists to prevent.
 *   5. Every feature path appears in the human-readable `features/INDEX.md` (the shared view can't omit one).
 *
 * Runs as its own step in the blocking `bdd` job (ci-lane: bespoke). The dir walk + zero-scan
 * fail-closed live in emit-bdd-index.mjs's buildIndex(), imported here — this guard reads only two
 * committed files (readFileSync), so it is not a hand-rolled directory walk.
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
const INDEX_JSON = join(ROOT, "features/bdd-index.json");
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

// 1. Derive from the feature files (buildIndex fails closed on zero features).
let derived;
try {
  derived = buildIndex();
} catch (e) {
  die(`could not derive the index from the feature files: ${e.message}. Failing closed.`);
}

// Canonical serialization — the exact shape emit-bdd-index.mjs --json writes.
const derivedJson = JSON.stringify(derived, null, 2) + "\n";
const committedJson = readText(INDEX_JSON, "features/bdd-index.json");

const violations = [];

if (committedJson !== derivedJson) {
  violations.push(
    "features/bdd-index.json is STALE — it does not match the .feature files. " +
      "Regenerate: `node scripts/ci/emit-bdd-index.mjs --json > features/bdd-index.json`."
  );
}

// The generated datastore is compared byte-for-byte above, so any formatter that rewrites it
// (prettier --write via lint-staged) silently breaks this gate on commit. Require it to stay
// prettier-ignored, so the protection can never be dropped without failing here. (arch-encode:
// caught when prettier reformatting bdd-index.json turned the committed file stale in CI.)
const prettierIgnore = readText(join(ROOT, ".prettierignore"), ".prettierignore");
const isIgnored = prettierIgnore
  .split(/\r?\n/)
  .map((l) => l.trim())
  .includes("features/bdd-index.json");
if (!isIgnored) {
  violations.push(
    "features/bdd-index.json must be listed in .prettierignore — it is a generated datastore " +
      "compared byte-for-byte here, so a formatter rewriting it would break this gate on every commit."
  );
}

// Parse the committed copy defensively — a malformed datastore is itself a failure. (The result is
// not otherwise used; the byte-equality check above is the drift gate. Parsing here is the
// malformed-JSON trap.)
try {
  JSON.parse(committedJson);
} catch (e) {
  die(`features/bdd-index.json is not valid JSON: ${e.message}. Failing closed.`);
}

const features = Array.isArray(derived.features) ? derived.features : [];
if (features.length === 0) die("derived zero features. Failing closed.");

// 2. Audience enumeration — every feature maps to >=1 in-vocab audience.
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

// 3. The auth BDD surface is LIVE (inverted by ADR 20261206-auth-rebuild-test-cutover): at least one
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

// 4. Non-vacuous executable set.
const totalExecutable = features.reduce((n, f) => n + (f.scenarios.executable || 0), 0);
if (totalExecutable === 0) {
  violations.push(
    "the executable set is EMPTY — the strict runner would execute zero scenarios and pass vacuously."
  );
}

// 5. Human-readable view lists every feature AND its status + counts match the datastore — so the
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
