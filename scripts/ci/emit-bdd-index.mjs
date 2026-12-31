#!/usr/bin/env node
/**
 * EMIT-BDD-INDEX (ADR 20261110) — derive the centralized BDD datastore from the repo's co-located
 * `.feature` files, so the feature files stay the SINGLE SOURCE OF TRUTH and the index can never
 * become a second, drifting copy. Mirrors emit-guard-matrix.mjs (ADR-0047): a generator, not a
 * guard, so it is not scanned by check-ci-guard-integrity / required by check-guard-has-test — but
 * its output is reconciled against the committed `features/bdd-index.json` by
 * scripts/ci/check-bdd-runner.mjs (fails the build on drift).
 *
 * Usage:
 *   node scripts/ci/emit-bdd-index.mjs            # human-readable summary (local debugging)
 *   node scripts/ci/emit-bdd-index.mjs --json     # the canonical datastore JSON (stdout)
 *
 * FAIL-CLOSED: exits non-zero if no feature roots exist or ZERO feature files are found (a silent
 * empty index would let the runner gate pass vacuously — the exact false-green we prevent).
 *
 * The datastore records, per feature: path, domain (derived from the path), title, scenario counts
 * (total / executable / pending), execution status, feature-level tags, and the declared audiences.
 * STATUS is derived from tags only (never hand-set): feature-level @pending → pending; a mix of
 * pending/non-pending scenarios → partial; otherwise → executable. (@auth is a category tag only —
 * since ADR 20261206-auth-rebuild-test-cutover the auth rebuild wires its own features, so they run
 * like any other; there is no longer an "excluded-auth" status.)
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// BDD_INDEX_ROOT overrides the repo root ONLY for this tool's own smoke test, which points it at a
// throwaway fixture tree; it is never set in CI/production, so the shipped behavior always derives
// from the real repo (resolved from this file's own location, cwd-independent).
const ROOT = process.env.BDD_INDEX_ROOT
  ? resolve(process.env.BDD_INDEX_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FEATURE_ROOTS = ["supabase/functions", "src/features"];

const die = (msg) => {
  console.error(`✖ emit-bdd-index: ${msg}`);
  process.exit(2);
};

// Declared audience enumeration (the skill's audience requirement): every feature maps to >=1
// audience from this controlled vocabulary. check-bdd-runner fails closed if a feature is missing
// here, so a new feature cannot dodge audience enumeration.
export const AUDIENCE_VOCAB = [
  "anonymous",
  "authenticated",
  "admin",
  "api-consumer",
  "partner",
  "internal",
];

export const FEATURE_AUDIENCES = {
  "supabase/functions/_shared/email/announcement-reach.feature": ["admin", "internal"],
  "supabase/functions/_shared/email/announcement-batch-enqueue.feature": ["admin", "internal"],
  "supabase/functions/_shared/html-to-text.feature": ["authenticated", "internal"],
  "supabase/functions/_shared/prompt-injection.feature": ["authenticated", "internal"],
  "supabase/functions/_shared/session-revocation.feature": ["authenticated", "admin"],
  "supabase/functions/_shared/figma-extract.feature": ["authenticated", "partner"],
  "supabase/functions/discord-interactions/fleety-2.1-discord.feature": [
    "authenticated",
    "partner",
  ],
  "supabase/functions/fleety-extract/fleety-2.2-f-uploads.feature": ["authenticated"],
  "supabase/functions/handoff-download/handoff-download.feature": ["authenticated"],
  "supabase/functions/handoff-produce/handoff-produce.feature": ["authenticated"],
  "supabase/functions/handoff-submit/handoff-submit.feature": ["authenticated"],
  "supabase/functions/resend-webhook/resend-webhook.feature": ["api-consumer", "internal"],
  "supabase/functions/techfleet-chat/fleety-modes.feature": ["authenticated"],
  "src/features/auth-rebuild/auth-settings-registry.feature": ["authenticated", "admin"],
  // Service skeleton (PR 04) — the flow machine, session fail-safe, and cutover-flag spine every later
  // flow plugs into. Anonymous users drive the sign-in flow machine; authenticated users' sessions run
  // the fail-safe revocation contract; admins' sessions do too. Executable (not @pending).
  "src/features/auth-rebuild/service-skeleton.feature": ["anonymous", "authenticated", "admin"],
  // Session + DPoP binding (PR 05a) — the device-bound opaque reference, the bound-key proof check, replay/
  // nonce refusal, and the revoked-vs-cannot-verify fail-safe. Authenticated members and admins carry a
  // bound session; anonymous users have none. Executable (not @pending).
  "src/features/auth-rebuild/session-binding.feature": ["authenticated", "admin"],
  // BFF data-proxy authorization (PR 05b) — the data-plane sibling of session-binding: the BFF authorizes
  // every data call for itself (deny-by-default, audience-scoped), a valid proof is not permission.
  // Authenticated members and admins drive data operations; committed @pending until the realization slice
  // (05b-ii) wires the edge endpoint and the owner assigns AUTH-BDD ids.
  "src/features/auth-rebuild/data-access-bff.feature": ["authenticated", "admin"],
  // Feature 1.1 owner scenarios (settings-as-code under D-69) — admin changes settings via reviewed code;
  // 0504/0505 (@pending) are member/authenticated refresh-reuse scenarios whose behaviour lands with 3.3.
  "src/features/auth-rebuild/settings-as-code.feature": ["authenticated", "admin"],
  // Reason-code list (Feature 1.9) — admin reads the one-list counts/labels; the shared messages
  // render on the auth screens anonymous + authenticated users hit on a failure.
  "src/features/auth-rebuild/domain/reason-codes/reason-codes.feature": [
    "anonymous",
    "authenticated",
    "admin",
  ],
  // Auth activity log foundation (Feature 1.14) — the typed, closed, no-raw-PII event contract and the
  // server-owned correlation id. Anonymous/authenticated users emit events across flows; admins read
  // the activity log. Per-flow emission scenarios are committed @pending until each flow is rebuilt.
  "src/features/auth-rebuild/domain/activity-log/auth-activity-log.feature": [
    "anonymous",
    "authenticated",
    "admin",
  ],
  // Auth rebuild flow specs — committed @pending BDD (ADR 20261206-auth-rebuild-test-cutover),
  // executable as each flow's rebuild lands (D-5 build order). Authored from the Auth Refactor
  // Decision Record (D-1..D-80) + the D-72 value registry.
  "src/features/auth-rebuild/flows/session-lifecycle.feature": ["authenticated", "admin"],
  "src/features/auth-rebuild/flows/sign-in.feature": ["anonymous", "admin"],
  // Sign up (email) — PR 10 makes the sign-up command executable (Feature 2.1 + 2.4 server safety checks).
  // Anonymous people join; two scenarios are admin-facing (an injected-admin-role attempt, 0085; a repeat
  // sign-up by an existing admin, 0161). Confirm-leg / sign-in / reset-request / Google scenarios stay @pending.
  "src/features/auth-rebuild/flows/sign-up.feature": ["anonymous", "admin"],
  "src/features/auth-rebuild/flows/confirm-signup.feature": ["anonymous", "internal"],
  "src/features/auth-rebuild/flows/password-reset-request.feature": ["anonymous"],
  "src/features/auth-rebuild/flows/password-reset-complete.feature": [
    "anonymous",
    "authenticated",
    "admin",
  ],
  "src/features/auth-rebuild/flows/recovery-link.feature": ["anonymous"],
  "src/features/auth-rebuild/flows/sign-out.feature": ["authenticated", "admin"],
  "src/features/auth-rebuild/flows/mfa-two-step.feature": ["authenticated", "admin"],
  // Google sign-up (Feature 2.3 + 2.4 Google-path) — PR 11 makes the Google command executable via the pure
  // google-decider. Anonymous people join with Google; existing confirmed members sign in (authenticated);
  // admins appear in the role-protection + observability scenarios. Browser/edge realization scenarios
  // (0112/0113/1000) + the admin events-view scenarios stay @pending.
  "src/features/auth-rebuild/flows/google-oauth.feature": ["anonymous", "authenticated", "admin"],
  // Finish joining for stuck members (Feature 2.5) — PR 12 makes the DECIDED member routing (Tasks 1–4)
  // executable via the pure finish-joining-decider + stuck-accounts. A stuck member is anonymous until they
  // finish confirming; admins resend confirmation and read the stuck-account health view. The cleanup-job
  // scenarios (Task 5) stay @pending until the owner decides the bot-cleanup rule (D-21 part C).
  "src/features/auth-rebuild/flows/finish-joining.feature": ["anonymous", "admin"],
  "src/features/auth-rebuild/flows/enumeration-resistance.feature": ["anonymous", "internal"],
  "supabase/functions/public-class-detail/public-class-detail.feature": [
    "anonymous",
    "admin",
    "authenticated",
  ],
  "supabase/functions/public-courses/public-courses.feature": ["anonymous", "authenticated"],
  "src/features/classes/cohort-publish-registration.feature": ["authenticated", "admin"],
};

/** Recursively collect `*.feature` files under `dir` (a genuinely MISSING dir → []; any other error
 * — e.g. a permissions failure — fails CLOSED via die(), so a feature directory can never silently
 * vanish from the index and escape the drift check, which derives both sides from this same walk). */
function collectFeatures(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (e) {
    if (e.code === "ENOENT") return out; // an optional root that does not exist is fine
    die(`cannot read feature directory ${dir}: ${e.message}. Failing closed.`);
  }
  for (const name of entries) {
    const full = join(dir, name);
    let s;
    try {
      s = statSync(full);
    } catch (e) {
      if (e.code === "ENOENT") continue; // a racing deletion is fine; any other error fails closed
      die(`cannot stat ${full}: ${e.message}. Failing closed.`);
    }
    if (s.isDirectory()) {
      if (name === "node_modules") continue;
      collectFeatures(full, out);
    } else if (name.endsWith(".feature")) {
      out.push(full);
    }
  }
  return out;
}

// Tag lines are `@a @b` on their own line(s); a `#` comment line resets the pending tag block, so an
// `@tag` only attaches to the next Feature:/Scenario: if it is in the contiguous tag lines above it.
function parseFeature(absPath) {
  const relPath = relative(ROOT, absPath).split(sep).join("/");
  const src = readFileSync(absPath, "utf8");
  const lines = src.split(/\r?\n/);

  let title = relPath;
  const featureTags = new Set();
  let total = 0;
  let pendingScenarios = 0;
  const scenarioRecords = []; // { id, scenarioPending } per AUTH-BDD-#### id found in a scenario title
  const scenarioDetail = []; // { title, tags, scenarioPending, ids } per scenario (for the no-orphan rule)
  let pendingBlock = []; // tags accumulated on contiguous tag lines, consumed by the next keyword

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      // blank/comment line breaks a tag block (tags must be contiguous with their keyword)
      pendingBlock = [];
      continue;
    }
    if (line.startsWith("@")) {
      for (const t of line.split(/\s+/)) if (t.startsWith("@")) pendingBlock.push(t);
      continue;
    }
    if (line.startsWith("Feature:")) {
      title = line.slice("Feature:".length).trim();
      for (const t of pendingBlock) featureTags.add(t);
      pendingBlock = [];
      continue;
    }
    if (line.startsWith("Scenario:") || line.startsWith("Scenario Outline:")) {
      total += 1;
      const scenarioPending = pendingBlock.includes("@pending");
      if (scenarioPending) pendingScenarios += 1;
      const scTitle = line.replace(/^Scenario( Outline)?:/, "").trim();
      const ids = extractScenarioIds(scTitle);
      for (const id of ids) scenarioRecords.push({ id, scenarioPending });
      scenarioDetail.push({ title: scTitle, tags: [...pendingBlock], scenarioPending, ids });
      pendingBlock = [];
      continue;
    }
    // any other keyword line (Given/When/Then/Examples/Background/Rule/And/But/|…) breaks the block
    pendingBlock = [];
  }

  const isFeaturePending = featureTags.has("@pending");
  let status;
  let executable;
  if (isFeaturePending) {
    status = "pending";
    executable = 0;
  } else if (pendingScenarios > 0 && pendingScenarios < total) {
    status = "partial";
    executable = total - pendingScenarios;
  } else if (pendingScenarios === total && total > 0) {
    status = "pending";
    executable = 0;
  } else {
    status = "executable";
    executable = total;
  }

  const domain = relPath.startsWith("supabase/functions/")
    ? relPath.split("/")[2]
    : (relPath.split("/")[2] ?? "unknown");

  return {
    path: relPath,
    domain,
    title,
    scenarios: { total, executable, pending: total - executable },
    status,
    featureTags: [...featureTags].sort(),
    audiences: FEATURE_AUDIENCES[relPath] ?? null,
    // A scenario is executable only if NEITHER its own tag block NOR its Feature line is @pending — so a
    // scenario inside an @pending feature is correctly reported pending (closes the feature-level-pending
    // hole). Not serialized into bdd-index.json (buildIndex strips it); used only by collectScenarioIds.
    scenarioIds: scenarioRecords.map((r) => ({
      id: r.id,
      pending: r.scenarioPending || isFeaturePending,
    })),
    // Full per-scenario records (title, tags, ids, pending) for the no-orphan rule in
    // check-auth-requirement-traceability.mjs. Stripped by buildIndex (not serialized), so the
    // committed bdd-index.json shape and check-bdd-runner's byte-equality are unchanged.
    scenarioDetail: scenarioDetail.map((s) => ({
      title: s.title,
      tags: s.tags,
      ids: s.ids,
      pending: s.scenarioPending || isFeaturePending,
    })),
  };
}

// Extract every AUTH-BDD-#### id from a scenario title. The repo's convention embeds ids in the title,
// either as a prefix ("AUTH-BDD-0928 — ...") or in parentheses, and a scenario may cover several ids
// written slash-joined ("... (AUTH-BDD-0034 / 0042)"). We capture the base id and expand any bare
// "/ ####" continuations to full ids. (A "AUTH-BDD-D-78"-style decision id is intentionally not matched;
// the requirement manifest keys only on numeric AUTH-BDD-#### ids.)
function extractScenarioIds(title) {
  const ids = [];
  const re = /AUTH-BDD-(\d+)((?:\s*\/\s*\d+)*)/g;
  let m;
  while ((m = re.exec(title))) {
    ids.push(`AUTH-BDD-${m[1]}`);
    if (m[2]) for (const n of m[2].match(/\d+/g) || []) ids.push(`AUTH-BDD-${n}`);
  }
  return ids;
}

// Scenario-level AUTH-BDD-#### traceability, for check-auth-requirement-traceability.mjs. Reuses the ONE
// feature parser (parseFeature) rather than walking the tree a second time, so the id/pending logic can
// never diverge from the index's own. Returns one record per id a scenario title declares:
// { id, feature, pending } — pending true if the scenario OR its feature is @pending. Fails closed on
// zero features (same zero-scan trap as buildIndex); honors BDD_INDEX_ROOT for the gate's smoke fixtures.
export function collectScenarioIds() {
  const roots = FEATURE_ROOTS.map((r) => join(ROOT, r));
  const files = [];
  for (const r of roots) collectFeatures(r, files);
  if (files.length === 0)
    die(`found zero .feature files under ${FEATURE_ROOTS.join(", ")} (zero-scan). Failing closed.`);

  const out = [];
  for (const abs of files) {
    const parsed = parseFeature(abs);
    for (const s of parsed.scenarioIds) {
      out.push({ id: s.id, feature: parsed.path, pending: s.pending });
    }
  }
  return out;
}

// The ONE definition of "an auth feature": tagged @auth OR living in the auth-rebuild module. Path-based
// too, so a new auth feature cannot dodge auth-scoped rules by omitting the @auth tag (cucumber executes
// on `not @pending`, NOT on @auth, so an untagged auth-rebuild scenario still runs — it must still be
// seen by the gate). Single-sourced here and imported by both check-bdd-runner.mjs and
// check-auth-requirement-traceability.mjs so the three can never diverge (previously duplicated).
export const AUTH_MODULE_PREFIX = "src/features/auth-rebuild/";
export const isAuthFeature = (f) =>
  Boolean(f && (f.featureTags?.includes("@auth") || f.path?.startsWith(AUTH_MODULE_PREFIX)));

// Full per-scenario records for every auth feature (isAuthFeature), for the no-orphan rule (Rule D) in
// check-auth-requirement-traceability.mjs. Reuses the ONE feature parser so the id/pending/tag logic can
// never diverge from the index. Returns one record per scenario: { feature, title, tags, ids, pending } —
// unlike collectScenarioIds (one record per declared id), this returns EVERY scenario, including id-less
// ones, so an invented executable auth scenario is visible to the gate instead of silently absent. Fails
// closed on zero features; honors BDD_INDEX_ROOT.
export function collectAuthScenarios() {
  const roots = FEATURE_ROOTS.map((r) => join(ROOT, r));
  const files = [];
  for (const r of roots) collectFeatures(r, files);
  if (files.length === 0)
    die(`found zero .feature files under ${FEATURE_ROOTS.join(", ")} (zero-scan). Failing closed.`);

  const out = [];
  for (const abs of files) {
    const parsed = parseFeature(abs);
    if (!isAuthFeature(parsed)) continue;
    for (const s of parsed.scenarioDetail) {
      out.push({
        feature: parsed.path,
        title: s.title,
        tags: s.tags,
        ids: s.ids,
        pending: s.pending,
      });
    }
  }
  return out;
}

export function buildIndex() {
  const roots = FEATURE_ROOTS.map((r) => join(ROOT, r));
  const files = [];
  for (const r of roots) collectFeatures(r, files);
  if (files.length === 0)
    die(`found zero .feature files under ${FEATURE_ROOTS.join(", ")} (zero-scan). Failing closed.`);

  const features = files
    .map((f) => {
      // Strip the scenario-level traceability fields so the serialized datastore shape (and
      // check-bdd-runner's byte-equality reconciliation) is unchanged; they are used only by
      // collectScenarioIds / collectAuthScenarios.
      const { scenarioIds, scenarioDetail, ...rest } = parseFeature(f);
      void scenarioIds;
      void scenarioDetail;
      return rest;
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const totals = features.reduce(
    (acc, f) => {
      acc.features += 1;
      acc.scenarios += f.scenarios.total;
      acc.executable += f.scenarios.executable;
      acc.pending += f.scenarios.pending;
      acc.byStatus[f.status] = (acc.byStatus[f.status] ?? 0) + 1;
      return acc;
    },
    { features: 0, scenarios: 0, executable: 0, pending: 0, byStatus: {} }
  );

  return { audienceVocab: AUDIENCE_VOCAB, totals, features };
}

function main() {
  const index = buildIndex();
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(index, null, 2) + "\n");
    return;
  }
  const { totals, features } = index;
  console.log(
    `✓ emit-bdd-index: ${totals.features} features, ${totals.scenarios} scenarios ` +
      `(${totals.executable} executable, ${totals.pending} pending)`
  );
  for (const f of features) {
    console.log(
      `  [${f.status.padEnd(13)}] ${f.scenarios.executable}/${f.scenarios.total}  ${f.path}`
    );
  }
}

// Run only as a script (not when imported by check-bdd-runner / the smoke test).
if (
  import.meta.url === `file://${process.argv[1]}` ||
  fileURLToPath(import.meta.url) === process.argv[1]
) {
  main();
}
