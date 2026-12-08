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
import { buildIndex, collectScenarioIds } from "./emit-bdd-index.mjs";

const ROOT = process.env.BDD_INDEX_ROOT
  ? resolve(process.env.BDD_INDEX_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MANIFEST = join(ROOT, "features/auth-rebuild/requirement-map.json");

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

if (!flows) die("manifest.flows missing or not an object. Failing closed.");
if (!tickets) die("manifest.tickets missing or not an object. Failing closed.");
if (!scenarios) die("manifest.scenarios missing or not an array. Failing closed.");
if (scenarios.length === 0) die("manifest.scenarios is EMPTY (zero-scan). Failing closed.");

// --- Derive repo truth (fail closed if the feature tree can't be read) ----------------------------
let index, scenarioIds;
try {
  index = buildIndex();
  scenarioIds = collectScenarioIds();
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
console.log(
  `✓ check-auth-requirement-traceability: OK — ${scenarios.length} owner-decided scenarios across ` +
    `${Object.keys(tickets).length} tickets reconciled (${byStatus.executable || 0} executable, ${
      byStatus.deferred || 0
    } deferred). No rebuilt flow leaves a deferred scenario; "done" tickets [${
      doneTickets.join(", ") || "none"
    }] owe nothing but decision-deferred work.`
);
