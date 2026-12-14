#!/usr/bin/env node
// check-workflow-aggregator-skip — forbid the transitive-skip gate hole in ci.yml.
//
// THE BUG (ADR 20261213-e2e-gate-transitive-skip): a job whose `if` uses NO status-check
// function (`always()` / `success()` / `failure()` / `cancelled()`) carries an IMPLICIT
// `success()` that GitHub evaluates over its TRANSITIVE `needs` graph, not just the direct
// needs. The `gate` job is an `if: always()` aggregator that deliberately SUCCEEDS while
// some of its ancestors (migration-smoke / db-schema-gate / deno-check) are SKIPPED on a
// front-end-only PR. The old `e2e` job (`if: needs.detect-changes.outputs.e2e == 'true'`,
// no status function, `needs: [..., gate]`) therefore inherited those transitively-skipped
// ancestors and was SILENTLY SKIPPED even though detect-changes, setup and gate all
// succeeded — so the Playwright e2e layer stopped gating front-end-only PRs entirely.
//
// THE INVARIANT this guard enforces: any job J whose `needs` includes an `if: always()`
// aggregator G MUST use a status-check function in its OWN `if`. Otherwise J's implicit
// `success()` is poisoned by G's conditionally-skipped ancestors and J skips silently.
//
// The classification core (`findTransitivelySkippableJobs`) is a pure function with no I/O,
// so its discrimination test (verify-workflow-aggregator-skip.test.mjs) runs under plain
// `node` as a blocking step in gate-verify and reddens if the fix is reverted. Named
// `verify-*` (not `check-*`), like detect-changed-paths.mjs, so it runs in gate-verify
// rather than being pulled into the lint-arch guard matrix (emit-guard-matrix / ADR-0047).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A GitHub Actions status-check function; its presence in an `if` removes the implicit
// `success()` wrapper and so breaks the transitive-skip propagation.
const STATUS_FN = /\b(?:always|success|failure|cancelled)\s*\(\s*\)/;
// An `always()` job is an aggregator that can SUCCEED while its ancestors are skipped/failed.
const ALWAYS_FN = /\balways\s*\(\s*\)/;

export function ifUsesAlways(ifExpr) {
  return typeof ifExpr === "string" && ALWAYS_FN.test(ifExpr);
}

export function ifHasStatusFunction(ifExpr) {
  return typeof ifExpr === "string" && STATUS_FN.test(ifExpr);
}

// Pure core. `jobs` is { name: { if: string|null, needs: string[] } }.
// Returns the names of jobs that can be transitively skipped while their deps are green.
export function findTransitivelySkippableJobs(jobs) {
  const offenders = [];
  for (const [name, job] of Object.entries(jobs)) {
    const needs = Array.isArray(job?.needs) ? job.needs : [];
    const dependsOnAlwaysAggregator = needs.some(
      (dep) => jobs[dep] && ifUsesAlways(jobs[dep].if),
    );
    if (!dependsOnAlwaysAggregator) continue;
    // J depends on an always() aggregator. Without a status function in its own `if`, J's
    // implicit success() is evaluated over the aggregator's skipped ancestors → silent skip.
    if (!ifHasStatusFunction(job.if)) offenders.push(name);
  }
  return offenders;
}

// --- ci.yml reader -------------------------------------------------------------------------
// No YAML dependency (the ci scripts stay dependency-light). This extracts, per top-level
// job, its `if` scalar and its `needs` list, handling inline scalars, flow lists (`[a, b]`),
// multi-line flow lists, block sequences (`- a`) and block scalars (`>-`). It is exercised
// against the REAL ci.yml by the test, so a parser regression surfaces there.
const stripComment = (line) => line.replace(/\s+#.*$/, "");
const indentOf = (line) => line.length - line.replace(/^ +/, "").length;

export function parseWorkflowJobs(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const jobsIdx = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsIdx < 0) throw new Error("no top-level `jobs:` block found");

  // Collect each job's body (header at 2-space indent, body deeper-indented).
  const jobs = {};
  let current = null;
  let body = [];
  const flush = () => {
    if (current) jobs[current] = extractJob(body);
    current = null;
    body = [];
  };
  for (let i = jobsIdx + 1; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\S/.test(raw) && raw.trim() !== "") {
      // back to column 0 (a new top-level key) → jobs block ended
      flush();
      break;
    }
    const m = raw.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (m) {
      flush();
      current = m[1];
      continue;
    }
    if (current) body.push(raw);
  }
  flush();
  return jobs;
}

function extractJob(bodyLines) {
  const job = { if: null, needs: [] };
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    const ind = indentOf(line);
    // Only the job's own top-level properties live at 4-space indent.
    if (ind !== 4) continue;
    const ifm = line.match(/^ {4}if:\s*(.*)$/);
    if (ifm) {
      job.if = readScalarOrBlock(bodyLines, i, ifm[1]);
      continue;
    }
    const nm = line.match(/^ {4}needs:\s*(.*)$/);
    if (nm) {
      const region = collectRegion(bodyLines, i, nm[1]);
      job.needs = region
        .replace(/[[\],]/g, " ")
        .replace(/-\s+/g, " ")
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return job;
}

// Returns the `if` value: an inline scalar, or a folded/literal block joined to one line.
function readScalarOrBlock(bodyLines, i, inlineRest) {
  const rest = stripComment(inlineRest).trim();
  if (rest && !/^[>|][+-]?$/.test(rest)) return rest; // plain inline scalar
  // block scalar (`>-`, `|`, …): gather deeper-indented continuation lines
  const baseInd = indentOf(bodyLines[i]);
  const parts = [];
  for (let j = i + 1; j < bodyLines.length; j++) {
    const l = bodyLines[j];
    if (l.trim() === "") continue;
    if (indentOf(l) <= baseInd) break;
    parts.push(l.trim());
  }
  return parts.join(" ");
}

// Returns the raw text of a `needs:` value region (inline + any deeper continuation lines),
// comments stripped, so identifiers can be extracted from it.
function collectRegion(bodyLines, i, inlineRest) {
  const baseInd = indentOf(bodyLines[i]);
  let text = stripComment(inlineRest);
  for (let j = i + 1; j < bodyLines.length; j++) {
    const l = bodyLines[j];
    if (l.trim() === "") continue;
    if (indentOf(l) <= baseInd) break;
    text += " " + stripComment(l).trim();
  }
  return text;
}

function main() {
  const path = process.argv[2] || ".github/workflows/ci.yml";
  const jobs = parseWorkflowJobs(readFileSync(path, "utf8"));
  const offenders = findTransitivelySkippableJobs(jobs);
  if (offenders.length > 0) {
    for (const name of offenders) {
      const needs = jobs[name].needs.filter((d) => ifUsesAlways(jobs[d]?.if));
      console.error(
        `::error::Job "${name}" needs an always() aggregator (${needs.join(", ")}) but its ` +
          `own \`if\` has no status-check function, so GitHub's implicit success() will ` +
          `silently SKIP it whenever an aggregator ancestor is skipped. Add always() (and ` +
          `explicit result checks) to "${name}".if — see ADR 20261213-e2e-gate-transitive-skip.`,
      );
    }
    process.exit(1);
  }
  console.log(
    `ok — no job can be transitively skip-poisoned by an always() aggregator (${Object.keys(jobs).length} jobs checked).`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
