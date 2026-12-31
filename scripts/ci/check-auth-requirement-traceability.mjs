#!/usr/bin/env node
// ci-lane: bespoke
/**
 * CHECK-AUTH-REQUIREMENT-TRACEABILITY (ADR 20261207-auth-requirement-traceability) — the gate that
 * makes it structurally impossible for an owner-decided auth scenario to be silently dropped or for a
 * flow to be rebuilt while the activity-log / reason-code requirements it owes stay deferred forever.
 *
 * THE PROBLEM IT CLOSES. The auth rebuild ships flow-by-flow (D-5 build order, two PRs per flow D-52).
 * Each backlog ticket (1.9, 1.14) owns a fixed set of AUTH-BDD-#### scenarios, but those ids live only
 * in Notion prose — nothing in the repo tied them to executable coverage or forced a deferred scenario
 * to ever come back. So a flow could land, its ticket be marked "done", and the owed events-emission
 * scenarios sit @pending forever (the exact silent-drop class the audit found: BUG-19 / L-5 / G-15).
 *
 * THE SOURCE OF TRUTH. features/auth-rebuild/requirement-map.json — every scenario each ticket owns, its
 * status (executable | deferred) and, when deferred, the AUTHORITY that will un-defer it: a `flow` (a
 * flow feature that, once rebuilt, must carry the scenario executable), a `decision` (owner-scoped out
 * of this release, e.g. D-70 / D-15), or a `program` (a named later feature/slice).
 *
 * WHAT IT ENFORCES, FAIL-CLOSED:
 *   A (de-pending). For every `flow` authority whose flow feature has BECOME executable (status
 *     executable|partial in the derived BDD index), NO scenario may still be deferred to it. Rebuilding a
 *     flow forces its owed scenarios to be authored executable (the repo convention: the AUTH-BDD-#### id
 *     in the scenario TITLE) and flipped here — a flow can never be rebuilt while its event requirements
 *     stay @pending. A finer scenario-level reverse check also reds if any single deferred scenario is
 *     already authored executable but not yet flipped.
 *   B (valid + anchored + complete). Every scenario has a known ticket, a valid status, and — when
 *     deferred — an authority that resolves to a declared flow / program / decision. An `executable`
 *     entry must resolve to a real, non-@pending scenario whose title declares its id, so "executable"
 *     can never be a bare claim. Ticket status must be a known value, and per-ticket counts must equal the
 *     declared expectedScenarioCount, so a required scenario can never silently vanish from the ledger.
 *   C (ticket honesty). A ticket may read "done" only when every scenario it owns is executable or
 *     owner-deferred by a DECISION. A flow- or program-deferred scenario means work remains, so the
 *     ticket cannot honestly be "done". (This is the in-repo encoding of the 1.14 reconciliation.)
 *   D (no orphan — ADR 20261208). Every EXECUTABLE (non-@pending) scenario in an @auth feature must
 *     either declare an AUTH-BDD-#### id present in the manifest, OR be tagged @foundation:<slug> AND be
 *     listed in manifest.foundationScenarios (matched by feature + title). An invented executable auth
 *     scenario (no owner id, no reviewed foundation entry) therefore cannot ship green. The allowlist is
 *     shrink-only: a @foundation-tagged scenario missing from it fails (no self-exemption), and a listed
 *     entry matching no executable scenario fails (no stale entries). Enumerated via collectAuthScenarios.
 *   E (snapshot reconciliation — ADR 20261208). Per ticket, the manifest's owned ids must equal the
 *     non-superseded 'owned' ids in features/auth-rebuild/requirements-snapshot.json (the reviewed
 *     hand-export of the Notion tickets), and the ticket sets must match — so the in-repo ledger cannot be
 *     fabricated against, or silently drop, the owner's Notion tickets. Honest limit: no live Notion read
 *     in CI (D-69 trade-off); re-export is a CODEOWNERS-reviewed change.
 *
 * It reads one committed file (the manifest) and imports buildIndex()/collectScenarioIds() from
 * emit-bdd-index.mjs (the one feature-file parser) — no hand-rolled directory walk, like check-bdd-runner.
 * BDD_INDEX_ROOT overrides the repo root ONLY for this gate's own smoke test (throwaway fixtures); never
 * set in CI/production. Runs as its own step in the blocking `bdd` job (ci-lane: bespoke).
 *
 * Pinned by src/test/smoke/check-auth-requirement-traceability.smoke.test.ts (discrimination: a flow
 * turned executable with a still-deferred scenario reds (A); a "done" ticket owing a flow-deferred
 * scenario reds (C); a dropped/!matching count reds (B)).
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIndex, collectScenarioIds, collectAuthScenarios } from "./emit-bdd-index.mjs";

const ROOT = process.env.BDD_INDEX_ROOT
  ? resolve(process.env.BDD_INDEX_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MANIFEST = join(ROOT, "features/auth-rebuild/requirement-map.json");
const SNAPSHOT = join(ROOT, "features/auth-rebuild/requirements-snapshot.json");

const die = (msg) => {
  console.error(`✖ check-auth-requirement-traceability: ${msg}`);
  process.exit(2);
};

// --- Load the manifest (fail closed on missing / malformed) ---------------------------------------
let manifest;
try {
  manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
} catch (e) {
  die(`cannot read/parse the manifest at ${MANIFEST}: ${e.message}. Failing closed.`);
}

const flows = manifest.flows && typeof manifest.flows === "object" ? manifest.flows : null;
const programs =
  manifest.programs && typeof manifest.programs === "object" ? manifest.programs : {};
const decisions =
  manifest.decisionsUsed && typeof manifest.decisionsUsed === "object"
    ? manifest.decisionsUsed
    : {};
const tickets = manifest.tickets && typeof manifest.tickets === "object" ? manifest.tickets : null;
const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : null;
const foundationScenarios = Array.isArray(manifest.foundationScenarios)
  ? manifest.foundationScenarios
  : null;

if (!flows) die("manifest.flows missing or not an object. Failing closed.");
if (!tickets) die("manifest.tickets missing or not an object. Failing closed.");
if (!scenarios) die("manifest.scenarios missing or not an array. Failing closed.");
if (scenarios.length === 0) die("manifest.scenarios is EMPTY (zero-scan). Failing closed.");
if (!foundationScenarios)
  die("manifest.foundationScenarios missing or not an array (Rule D allowlist). Failing closed.");

// --- Load the Notion-sourced requirements snapshot (Rule E; fail closed on missing / malformed) ----
let snapshot;
try {
  snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
} catch (e) {
  die(`cannot read/parse the requirements snapshot at ${SNAPSHOT}: ${e.message}. Failing closed.`);
}
const snapshotTickets =
  snapshot.tickets && typeof snapshot.tickets === "object" ? snapshot.tickets : null;
if (!snapshotTickets)
  die("requirements-snapshot.json: tickets missing or not an object. Failing closed.");

// --- Derive repo truth (fail closed if the feature tree can't be read) ----------------------------
// NOTE (accepted cost): buildIndex / collectScenarioIds / collectAuthScenarios each walk + parse the
// feature tree once (3 reads per run). The PARSE LOGIC is single-sourced in parseFeature, so correctness
// never diverges; only the I/O is repeated. Acceptable for a gate over a small feature set; consolidate
// behind one walk if the feature count grows materially (judge-arch LOW-5, 2026-12-08).
let index, scenarioIds, authScenarios;
try {
  index = buildIndex();
  scenarioIds = collectScenarioIds();
  authScenarios = collectAuthScenarios();
} catch (e) {
  die(`could not derive BDD truth from the feature files: ${e.message}. Failing closed.`);
}
const featureStatus = new Map(index.features.map((f) => [f.path, f.status]));
// AUTH-BDD-#### -> { anyExecutable } : an id is "anchored executable" if a non-@pending scenario carries it.
const executableAnchor = new Map();
for (const s of scenarioIds) {
  const prev = executableAnchor.get(s.id) || { present: false, executable: false };
  executableAnchor.set(s.id, {
    present: true,
    executable: prev.executable || !s.pending,
  });
}

const violations = [];
const ID_RE = /^AUTH-BDD-\d+$/;
const VALID_AUTHORITY_TYPES = new Set(["flow", "program", "decision"]);
const VALID_STATUS = new Set(["executable", "deferred"]);
const VALID_TICKET_STATUS = new Set(["to-do", "in-progress", "done", "blocked"]);

// --- Rule B part 1: the flow map must reference REAL feature files (a typo fails closed) -----------
for (const [key, path] of Object.entries(flows)) {
  if (typeof path !== "string" || !featureStatus.has(path)) {
    violations.push(
      `manifest.flows["${key}"] -> "${path}" is not a known feature file in the BDD index (typo or moved path).`
    );
  }
}

// --- Rule B part 2: every scenario is well-formed, valid, anchored; ids are unique -----------------
const seen = new Set();
const perTicketCount = new Map();
for (const s of scenarios) {
  const id = s.id;
  if (typeof id !== "string" || !ID_RE.test(id)) {
    violations.push(
      `a scenario has an invalid id: ${JSON.stringify(id)} (expected AUTH-BDD-####).`
    );
    continue;
  }
  if (seen.has(id)) violations.push(`duplicate scenario id ${id} in the manifest.`);
  seen.add(id);

  if (!s.ticket || !tickets[s.ticket]) {
    violations.push(`${id}: ticket "${s.ticket}" is not declared in manifest.tickets.`);
  } else {
    perTicketCount.set(s.ticket, (perTicketCount.get(s.ticket) || 0) + 1);
  }

  if (!VALID_STATUS.has(s.status)) {
    violations.push(`${id}: invalid status "${s.status}" (expected executable | deferred).`);
    continue;
  }

  if (s.status === "deferred") {
    if (!VALID_AUTHORITY_TYPES.has(s.authorityType)) {
      violations.push(
        `${id}: deferred but authorityType "${s.authorityType}" is invalid (flow | program | decision).`
      );
      continue;
    }
    const set =
      s.authorityType === "flow" ? flows : s.authorityType === "program" ? programs : decisions;
    if (!s.authority || !(s.authority in set)) {
      violations.push(
        `${id}: deferred to ${s.authorityType} "${s.authority}" which is not declared in manifest.${
          s.authorityType === "flow"
            ? "flows"
            : s.authorityType === "program"
              ? "programs"
              : "decisionsUsed"
        }.`
      );
    }
  } else {
    // executable: must resolve to a real anchor — a non-@pending scenario whose TITLE declares this id
    // (the repo's existing convention, parsed by emit-bdd-index.extractScenarioIds).
    const anchor = executableAnchor.get(id);
    if (!(anchor && anchor.executable)) {
      if (anchor && anchor.present && !anchor.executable) {
        violations.push(
          `${id}: marked executable, but the scenario titled ${id} is still @pending — un-pend it or mark it deferred.`
        );
      } else {
        violations.push(
          `${id}: marked executable, but no non-@pending scenario title declares ${id} — "executable" must trace to a real executable scenario.`
        );
      }
    }
  }
}

// --- Rule B part 3: per-ticket completeness (a required scenario can't vanish) ---------------------
for (const [key, t] of Object.entries(tickets)) {
  if (!VALID_TICKET_STATUS.has(t.status)) {
    violations.push(
      `ticket ${key}: invalid status ${JSON.stringify(t.status)} (expected ${[
        ...VALID_TICKET_STATUS,
      ].join(" | ")}) — an unrecognized status would skip the ticket-honesty rule.`
    );
  }
  const expected = t.expectedScenarioCount;
  const actual = perTicketCount.get(key) || 0;
  if (typeof expected !== "number") {
    violations.push(`ticket ${key}: expectedScenarioCount is missing or not a number.`);
  } else if (actual !== expected) {
    violations.push(
      `ticket ${key}: owns ${actual} scenario(s) in the manifest but declares expectedScenarioCount ${expected} ` +
        `— a required scenario was dropped or an extra one added.`
    );
  }
}

// --- Rule A: a rebuilt flow cannot leave a scenario deferred to it ---------------------------------
// A flow is "being rebuilt" once its feature has ANY executable scenario (status executable | partial).
for (const s of scenarios) {
  if (s.status !== "deferred" || s.authorityType !== "flow") continue;
  const path = flows[s.authority];
  if (!path) continue; // already reported in part 1
  const st = featureStatus.get(path);
  if (st === "executable" || st === "partial") {
    violations.push(
      `${s.id}: flow "${s.authority}" (${path}) is now ${st} (being rebuilt) but ${s.id} is still deferred to it. ` +
        `Author it as an executable scenario (its ${s.id} id in the title) and flip its manifest entry to "executable".`
    );
  }
}

// --- Rule A (scenario-level reverse): a scenario still marked deferred but now authored executable
// (a non-@pending scenario whose title declares its id) is drift — the manifest must be flipped. This
// catches the finer case where one owed scenario goes live even before its whole flow does.
for (const s of scenarios) {
  if (s.status !== "deferred") continue;
  const anchor = executableAnchor.get(s.id);
  if (anchor && anchor.executable) {
    violations.push(
      `${s.id}: is now executable (a non-@pending scenario titles it) but the manifest still marks it ` +
        `deferred to ${s.authorityType} "${s.authority}" — flip its entry to "executable".`
    );
  }
}

// --- Rule C: ticket honesty — "done" only when every owned scenario is executable or decision-deferred
for (const [key, t] of Object.entries(tickets)) {
  if (t.status !== "done") continue;
  const owed = scenarios.filter(
    (s) =>
      s.ticket === key &&
      !(s.status === "executable" || (s.status === "deferred" && s.authorityType === "decision"))
  );
  for (const s of owed) {
    violations.push(
      `ticket ${key} reads "done" but owes ${s.id} (deferred to ${s.authorityType} "${s.authority}"). ` +
        `A ticket is "done" only when every scenario it owns is executable or owner-deferred by a decision.`
    );
  }
}

// --- Rule D: no orphan executable auth scenario ----------------------------------------------------
// Every executable (non-@pending) scenario in an @auth feature must EITHER declare an AUTH-BDD-#### id
// present in the manifest, OR be tagged @foundation:<slug> AND be allowlisted in
// manifest.foundationScenarios (matched by feature + title). An invented executable auth scenario (no
// owner id, no reviewed foundation entry) therefore cannot ship green — the drift this ADR closes.
const manifestIds = new Set(
  scenarios.map((s) => s.id).filter((id) => typeof id === "string" && ID_RE.test(id))
);
const foundationKey = (x) => `${x.feature}\u0000${x.title}`;
const isFoundationTag = (t) => t === "@foundation" || t.startsWith("@foundation:");

// Validate the allowlist's own shape, and index it.
const allowSet = new Set();
for (const a of foundationScenarios) {
  if (
    !a ||
    typeof a.feature !== "string" ||
    typeof a.title !== "string" ||
    typeof a.reason !== "string" ||
    !a.reason.trim()
  ) {
    violations.push(
      `foundationScenarios: an entry is malformed (needs string feature, title, and a non-empty reason): ${JSON.stringify(
        a
      )}.`
    );
    continue;
  }
  if (allowSet.has(foundationKey(a)))
    violations.push(`foundationScenarios: duplicate entry for ${a.feature} :: "${a.title}".`);
  allowSet.add(foundationKey(a));
}

const execAuth = authScenarios.filter((s) => !s.pending);
const execAuthKeys = new Set(execAuth.map(foundationKey));
// The (feature, title) key the allowlist matches on must be unique among executable auth scenarios, or
// one allowlist entry could silently cover two scenarios and the shrink-only reverse check could not tell.
const seenExecKey = new Set();
for (const s of execAuth) {
  const k = foundationKey(s);
  if (seenExecKey.has(k))
    violations.push(
      `two executable @auth scenarios share feature + title (${s.feature} :: "${s.title}") — titles must be unique so @foundation allowlisting is unambiguous.`
    );
  seenExecKey.add(k);
}
for (const s of execAuth) {
  const hasOwnerId = s.ids.some((id) => manifestIds.has(id));
  const tagged = s.tags.some(isFoundationTag);
  const allowed = allowSet.has(foundationKey(s));
  if (hasOwnerId) {
    if (tagged || allowed)
      violations.push(
        `${s.feature} :: "${s.title}" declares an owner AUTH-BDD id AND is marked @foundation/allowlisted — it is one or the other, not both.`
      );
    continue;
  }
  if (tagged && allowed) continue;
  if (tagged && !allowed)
    violations.push(
      `${s.feature} :: "${s.title}" is tagged @foundation but is NOT in manifest.foundationScenarios — add a reviewed allowlist entry (no self-exemption).`
    );
  else if (!tagged && allowed)
    violations.push(
      `${s.feature} :: "${s.title}" is allowlisted as foundation but the scenario carries no @foundation:<slug> tag — tag it so the feature file self-documents.`
    );
  else
    violations.push(
      `${s.feature} :: "${s.title}" is an executable @auth scenario with no owner AUTH-BDD-#### id and no @foundation allowlist entry — an invented scenario cannot ship. Author it under its owner id, or (if genuine infra) tag @foundation:<slug> and add a reviewed allowlist entry.`
    );
}
// Shrink-only: every allowlist entry must still match a real, executable auth scenario.
for (const a of foundationScenarios) {
  if (!a || typeof a.feature !== "string" || typeof a.title !== "string") continue;
  if (!execAuthKeys.has(foundationKey(a)))
    violations.push(
      `foundationScenarios: entry ${a.feature} :: "${a.title}" matches no executable @auth scenario (stale, renamed, or now @pending) — remove it (shrink-only).`
    );
}

// --- Rule E: the manifest cannot diverge from the Notion requirements snapshot ---------------------
// Per ticket, the manifest's owned AUTH-BDD ids must equal the snapshot's non-superseded 'owned' ids,
// and the ticket sets must match — so the in-repo ledger cannot be fabricated against, or silently drop,
// the owner's Notion tickets. (Honest limit: the snapshot is a reviewed hand-export; see ADR 20261208.)
const manTicketIds = new Map();
for (const s of scenarios) {
  if (typeof s.id !== "string" || !s.ticket) continue;
  if (!manTicketIds.has(s.ticket)) manTicketIds.set(s.ticket, new Set());
  manTicketIds.get(s.ticket).add(s.id);
}
const snapTicketOwned = new Map();
for (const [key, data] of Object.entries(snapshotTickets)) {
  const owned = data && Array.isArray(data.owned) ? data.owned : [];
  const set = new Set();
  for (const o of owned) {
    if (!o || typeof o.id !== "string" || !ID_RE.test(o.id)) {
      violations.push(
        `requirements-snapshot ticket ${key}: invalid owned id ${JSON.stringify(o && o.id)}.`
      );
      continue;
    }
    if (o.disposition !== "superseded") set.add(o.id);
  }
  snapTicketOwned.set(key, set);
}
const manTicketKeys = new Set(Object.keys(tickets));
const snapTicketKeys = new Set(Object.keys(snapshotTickets));
for (const k of manTicketKeys)
  if (!snapTicketKeys.has(k))
    violations.push(
      `ticket ${k} is in requirement-map but has no requirements-snapshot entry — add its Notion-exported owned ids.`
    );
for (const k of snapTicketKeys)
  if (!manTicketKeys.has(k))
    violations.push(
      `requirements-snapshot ticket ${k} has no requirement-map.tickets entry — map it or remove it.`
    );
for (const k of manTicketKeys) {
  if (!snapTicketKeys.has(k)) continue;
  const man = manTicketIds.get(k) ?? new Set();
  const snap = snapTicketOwned.get(k) ?? new Set();
  for (const id of man)
    if (!snap.has(id))
      violations.push(
        `ticket ${k}: ${id} is in requirement-map but not an 'owned' id in requirements-snapshot — the manifest claims a scenario the Notion snapshot does not list.`
      );
  for (const id of snap)
    if (!man.has(id))
      violations.push(
        `ticket ${k}: ${id} is owned in requirements-snapshot but missing from requirement-map — a required owner scenario was dropped from the ledger.`
      );
}

if (violations.length) {
  console.error(
    `✖ check-auth-requirement-traceability: ${violations.length} violation(s) across ${scenarios.length} mapped scenarios:`
  );
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

const byStatus = scenarios.reduce((a, s) => ((a[s.status] = (a[s.status] || 0) + 1), a), {});
const doneTickets = Object.entries(tickets)
  .filter(([, t]) => t.status === "done")
  .map(([k]) => k);
const execAuthCount = authScenarios.filter((s) => !s.pending).length;
console.log(
  `✓ check-auth-requirement-traceability: OK — ${scenarios.length} owner-decided scenarios across ` +
    `${Object.keys(tickets).length} tickets reconciled (${byStatus.executable || 0} executable, ${
      byStatus.deferred || 0
    } deferred). No rebuilt flow leaves a deferred scenario; "done" tickets [${
      doneTickets.join(", ") || "none"
    }] owe nothing but decision-deferred work. ${execAuthCount} executable @auth scenario(s) all carry an ` +
    `owner id or a reviewed @foundation entry (${foundationScenarios.length} allowlisted); the ledger ` +
    `matches the Notion requirements snapshot for all ${Object.keys(tickets).length} ticket(s).`
);
