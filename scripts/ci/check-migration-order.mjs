#!/usr/bin/env node
// ci-lane: bespoke
/**
 * MIGRATION-ORDER-001 guard: a NEW migration may not be BACK-DATED — its `<version>`
 * (the numeric prefix of `<version>_<name>.sql`) must be GREATER than the highest
 * migration version already on the base branch.
 *
 * WHY THIS EXISTS
 * ---------------
 * The migration auto-applier (`deploy-migrations.yml`, ADR-0045) runs `supabase db push`
 * to prod on merge to main. `db push` REFUSES to insert a migration whose version is
 * earlier than the ledger head — it prints "Found local migration files to be inserted
 * before the last migration on remote database" and exits non-zero (it will only apply an
 * out-of-order migration with an explicit `--include-all`, which we deliberately do not use
 * because it would blind-apply skipped migrations). So a back-dated migration makes the
 * applier FAIL and the migration stalls committed-but-unapplied — the ADR-0036 outage class.
 *
 * This is exactly what happened on PR #534 (ADR 20261126-cohorts-born-published): four
 * cohort migrations dated `20261126*` were merged after `20261207*` auth migrations had
 * already applied, so the applier refused them and they had to be hand-applied out of band
 * (which then desynced the ledger). A date cutoff can't catch this — a back-dated migration
 * has an OLD date by definition — and a committed version-list baseline would be the
 * central-list merge-conflict magnet ADR-0047 removed. The only honest signal for "added
 * after base's head" is the base branch itself, so this is a git-aware bespoke guard.
 *
 * HOW
 * ---
 * head versions = the working tree's `supabase/migrations/*.sql` (on a `pull_request` run CI
 * checks out the PR merged into base, so this is base ∪ the PR's additions). base versions =
 * the migrations on the base ref (`git ls-tree`, default `origin/main`). A NEW version is one
 * in head but not base; each must be strictly greater than `max(base versions)`.
 *
 * FIX WHEN IT FIRES: rename each back-dated file to a version greater than the current max
 * (take `max(all versions)` and re-timestamp above it) — never reuse an old date. See
 * docs/adr/20261211-close-migration-apply-gaps.md.
 *
 * TESTABILITY: the base version set is injectable via MIGRATION_ORDER_BASE_FIXTURE (a JSON
 * array of version strings), mirroring check-db-schema-present's DB_SCHEMA_PROD_FIXTURE, so
 * the smoke test drives it without a real git tree. In CI the git path runs for real.
 *
 * Fails CLOSED (exit 2) on a missing migrations dir, an unreadable fixture, or a base ref it
 * cannot resolve (a bespoke git guard needs the base fetched — checkout fetch-depth: 0).
 *
 * ci-guard-integrity: bespoke-dir-reader — reads the flat supabase/migrations list + git ls-tree
 * of the base ref; not a recursive src content scan, so it does not use the _guard.mjs harness.
 */
import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { readJson } from "./_json.mjs";

const CODE = "MIGRATION-ORDER-001";
// cwd-relative so fixtures steer the guard purely by running it with cwd = the fixture root
// (the same convention as check-migration-version-collision.mjs).
const MIGRATIONS = "supabase/migrations";

const die = (msg) => {
  console.error(`✖ ${CODE}: ${msg}`);
  process.exit(2);
};

/** The numeric version prefix of a `<version>_<name>.sql` filename, or null if it has none. */
const versionOf = (filename) => {
  const m = /^(\d+)_/.exec(filename);
  return m ? m[1] : null;
};

// --- head versions (the working tree) -------------------------------------------------
let headFiles;
try {
  headFiles = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql"));
} catch (e) {
  die(`cannot read ${MIGRATIONS}: ${e.message}. Failing closed.`);
}
const headVersions = [...new Set(headFiles.map(versionOf).filter(Boolean))];

// --- base versions (fixture in tests; git ls-tree of the base ref in CI) --------------
function baseFromFixture(path) {
  const arr = readJson(path);
  if (!Array.isArray(arr) || !arr.every((v) => typeof v === "string")) {
    throw new Error("expected a JSON array of version strings");
  }
  return new Set(arr);
}
function baseFromGit(ref) {
  const out = execFileSync("git", ["ls-tree", "-r", "--name-only", ref, "--", MIGRATIONS], {
    encoding: "utf8",
  });
  const versions = out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((p) => versionOf(p.split("/").pop()))
    .filter(Boolean);
  return new Set(versions);
}

let baseVersions;
const fixture = process.env.MIGRATION_ORDER_BASE_FIXTURE?.trim();
if (fixture) {
  try {
    baseVersions = baseFromFixture(fixture);
  } catch (e) {
    die(`cannot read base fixture ${fixture}: ${e.message}. Failing closed.`);
  }
} else {
  const ref = process.env.MIGRATION_ORDER_BASE_REF?.trim() || "origin/main";
  try {
    baseVersions = baseFromGit(ref);
  } catch (e) {
    die(
      `cannot read base ref '${ref}' (${e.message.split("\n")[0]}). A bespoke order check needs the ` +
        `base branch fetched — checkout with fetch-depth: 0, or set MIGRATION_ORDER_BASE_REF / ` +
        `MIGRATION_ORDER_BASE_FIXTURE. Failing closed rather than passing without a base to compare.`
    );
  }
}

// --- the invariant: every new version must be strictly greater than base's max --------
const newVersions = headVersions.filter((v) => !baseVersions.has(v));

if (newVersions.length === 0) {
  console.log(
    `✓ ${CODE}: OK — no new migrations vs base (${baseVersions.size} migration(s) on base).`
  );
  process.exit(0);
}
if (baseVersions.size === 0) {
  console.log(
    `✓ ${CODE}: OK — base has no migrations; ${newVersions.length} new migration(s), nothing to be out of order against.`
  );
  process.exit(0);
}

// 14-digit timestamps are well within Number's safe-integer range, so numeric compare is exact.
const maxBase = [...baseVersions].reduce((a, b) => (Number(b) > Number(a) ? b : a));
const offenders = newVersions.filter((v) => Number(v) <= Number(maxBase)).sort();

if (offenders.length) {
  console.error(
    `✖ ${CODE}: ${offenders.length} new migration(s) are BACK-DATED — their version is <= the latest ` +
      `already on base (${maxBase}), which makes 'supabase db push' refuse them:`
  );
  for (const v of offenders) {
    const file = headFiles.find((f) => versionOf(f) === v) ?? `${v}_*.sql`;
    console.error(`  - ${file}  (version ${v} <= base max ${maxBase})`);
  }
  console.error(
    `\nWhy this breaks: the auto-applier (deploy-migrations.yml, ADR-0045) runs 'supabase db push', which ` +
      `refuses a migration earlier than the ledger head ("Found local migration files to be inserted before ` +
      `the last migration on remote database"), so the migration stalls committed-but-unapplied.\n` +
      `Fix: rename each back-dated file to a version GREATER than ${maxBase} (re-timestamp above the current ` +
      `max) — never reuse an old date. See docs/adr/20261211-close-migration-apply-gaps.md.`
  );
  process.exit(1);
}

console.log(
  `✓ ${CODE}: OK — ${newVersions.length} new migration(s), all newer than base max (${maxBase}).`
);
