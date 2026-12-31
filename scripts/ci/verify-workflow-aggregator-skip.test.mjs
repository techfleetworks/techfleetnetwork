#!/usr/bin/env node
// Discrimination test for verify-workflow-aggregator-skip.mjs
// (ADR 20261213-e2e-gate-transitive-skip).
//
// It proves the invariant is load-bearing: if someone reverts the e2e `if` back to a form
// with NO status-check function while e2e still `needs` the always() `gate` aggregator, the
// "real ci.yml is safe" assertion below fails and this test reddens — which, run in
// gate-verify, blocks the merge. The pure-core fixtures also prove the rule is non-vacuous:
// it FLAGS the old wiring and PASSES the fixed wiring. Pure `node`, no deps.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findTransitivelySkippableJobs,
  ifHasStatusFunction,
  ifUsesAlways,
  parseWorkflowJobs,
  referencesResultOf,
} from "./verify-workflow-aggregator-skip.mjs";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log("ok   - " + name);
  } catch (e) {
    failures++;
    console.error("FAIL - " + name + "\n    " + e.message);
  }
}

// --- status-function predicates ------------------------------------------------------------
t("ifUsesAlways detects always()", () => {
  assert.equal(ifUsesAlways("always()"), true);
  assert.equal(ifUsesAlways("always() && needs.x.result == 'success'"), true);
  assert.equal(ifUsesAlways("needs.detect-changes.outputs.e2e == 'true'"), false);
  assert.equal(ifUsesAlways(null), false);
});

t("ifHasStatusFunction detects any status function, not just always()", () => {
  assert.equal(ifHasStatusFunction("success()"), true);
  assert.equal(ifHasStatusFunction("failure()"), true);
  assert.equal(ifHasStatusFunction("cancelled()"), true);
  assert.equal(ifHasStatusFunction("always()"), true);
  assert.equal(ifHasStatusFunction("needs.detect-changes.outputs.e2e == 'true'"), false);
});

// --- pure core: the bug and its fix --------------------------------------------------------
// The OLD wiring: e2e needs the always() gate aggregator but its own `if` has no status
// function → implicit success() is poisoned by gate's skipped ancestors → silent skip.
const OLD_WIRING = {
  "detect-changes": { if: null, needs: [] },
  setup: { if: null, needs: [] },
  gate: { if: "always()", needs: ["setup", "migration-smoke"] },
  e2e: {
    if: "needs.detect-changes.outputs.e2e == 'true'",
    needs: ["detect-changes", "setup", "gate"],
  },
};
const FIXED_WIRING = {
  ...OLD_WIRING,
  e2e: {
    if: "always() && needs.detect-changes.outputs.e2e == 'true' && needs.setup.result == 'success' && needs.gate.result == 'success'",
    needs: ["detect-changes", "setup", "gate"],
  },
};

t("RED-ON-REVERT: old wiring flags e2e as transitively skippable", () => {
  assert.deepEqual(findTransitivelySkippableJobs(OLD_WIRING), ["e2e"]);
});

t("fixed wiring (always() + gate.result check on e2e.if) passes", () => {
  assert.deepEqual(findTransitivelySkippableJobs(FIXED_WIRING), []);
});

// MED-1 (judge-arch): always() WITHOUT an explicit aggregator-result check is still unsafe —
// always() alone would run e2e even when gate FAILED (a build that never passed the gate). The
// guard must flag this, not just accept any status function. This is the inverse gate hole.
t("RED: always() but no needs.gate.result check is flagged", () => {
  const graph = {
    ...OLD_WIRING,
    e2e: {
      if: "always() && needs.detect-changes.outputs.e2e == 'true'",
      needs: ["detect-changes", "setup", "gate"],
    },
  };
  assert.deepEqual(findTransitivelySkippableJobs(graph), ["e2e"]);
});

t("referencesResultOf matches needs.<dep>.result, handles hyphens", () => {
  assert.equal(referencesResultOf("needs.gate.result == 'success'", "gate"), true);
  assert.equal(referencesResultOf("needs.db-schema-gate.result != 'failure'", "db-schema-gate"), true);
  assert.equal(referencesResultOf("needs.detect-changes.outputs.e2e == 'true'", "gate"), false);
  assert.equal(referencesResultOf(null, "gate"), false);
});

t("non-vacuous: a graph with no always() aggregator flags nothing", () => {
  const graph = {
    a: { if: null, needs: [] },
    b: { if: "needs.a.outputs.x == 'true'", needs: ["a"] },
  };
  assert.deepEqual(findTransitivelySkippableJobs(graph), []);
});

t("a job with NO if that needs an always() aggregator is also flagged", () => {
  const graph = {
    gate: { if: "always()", needs: [] },
    dep: { if: null, needs: ["gate"] },
  };
  assert.deepEqual(findTransitivelySkippableJobs(graph), ["dep"]);
});

// --- reader against the REAL ci.yml --------------------------------------------------------
const CI_YML = join(dirname(fileURLToPath(import.meta.url)), "../../.github/workflows/ci.yml");
const realJobs = parseWorkflowJobs(readFileSync(CI_YML, "utf8"));

t("reader: parses a plausible number of jobs (not a vacuous near-empty parse)", () => {
  assert.ok(
    Object.keys(realJobs).length >= 15,
    `expected >=15 jobs, parsed ${Object.keys(realJobs).length}`,
  );
});

t("MED-2: parser fails CLOSED when a jobs: block yields zero jobs", () => {
  // A `jobs:` block the line-parser cannot read (header indentation it does not recognise) must
  // THROW, not return {} and pass vacuously.
  assert.throws(
    () => parseWorkflowJobs("jobs:\n\tweird-tab-indented-job:\n\t\truns-on: x\n"),
    /zero jobs/,
  );
});

t("reader: e2e.needs is [detect-changes, setup, gate]", () => {
  assert.deepEqual(realJobs.e2e.needs, ["detect-changes", "setup", "gate"]);
});

t("reader: real e2e.if gates on needs.gate.result (the load-bearing check)", () => {
  assert.equal(referencesResultOf(realJobs.e2e.if, "gate"), true);
  assert.equal(referencesResultOf(realJobs.e2e.if, "setup"), true);
});

t("reader: gate is the always() aggregator", () => {
  assert.equal(ifUsesAlways(realJobs.gate.if), true);
});

t("reader: multi-line flow needs list parsed (gate.needs includes the aggregated jobs)", () => {
  // gate's needs is a multi-line bracket form — proves the parser handles continuation lines.
  for (const dep of ["gate-verify", "gate-test", "migration-smoke", "db-schema-gate", "bdd"]) {
    assert.ok(realJobs.gate.needs.includes(dep), `gate.needs should include ${dep}`);
  }
});

t("THE GUARD: the shipped ci.yml has no transitively-skippable job", () => {
  const offenders = findTransitivelySkippableJobs(realJobs);
  assert.deepEqual(
    offenders,
    [],
    `jobs that need an always() aggregator but lack a status function in their own if: ${offenders.join(", ")}`,
  );
});

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed.`);
  process.exit(1);
}
console.log("\nAll assertions passed.");
