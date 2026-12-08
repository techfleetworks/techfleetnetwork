// Smoke + discrimination coverage for scripts/ci/check-auth-requirement-traceability.mjs — the gate
// that keeps the auth rebuild's owner-decided scenarios (AUTH-BDD-####) honestly traced to executable
// coverage (ADR 20261207-auth-requirement-traceability).
//
// This test (a) execs the REAL gate against the real repo so check-guard-has-test credits the guard,
// and (b) proves the gate actually DETECTS each failure class, as verifiable-quality-gates requires —
// a neutralized guard (always exit 0) would make every discrimination case below fail:
//   - RULE A (flow-level): a flow turned executable while a scenario is still deferred to it reds.
//   - RULE A (reverse): a single deferred scenario already authored executable (its id in a non-@pending
//     title) reds until the manifest is flipped.
//   - RULE C: a ticket that reads "done" while owing a flow-deferred scenario reds (ticket honesty).
//   - RULE B: a per-ticket count mismatch reds; an undeclared authority reds; an "executable" entry with
//     no non-@pending titled anchor reds (including one hidden inside an @pending FEATURE — the
//     feature-level-pending hole); an invalid ticket status reds; a valid title anchor passes.
//   - FAIL-CLOSED: a missing or malformed manifest exits 2.
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO = process.cwd();
const GUARD = resolve(REPO, "scripts/ci/check-auth-requirement-traceability.mjs");

const tmps: string[] = [];
afterAll(() => {
  for (const t of tmps) rmSync(t, { recursive: true, force: true });
});

function runCapture(env?: NodeJS.ProcessEnv): { code: number; out: string } {
  try {
    const stdout = execFileSync("node", [GUARD], {
      stdio: "pipe",
      env: { ...process.env, ...env },
    });
    return { code: 0, out: stdout.toString() };
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

const SIGNUP = "src/features/auth-rebuild/flows/sign-up.feature";
const ANCHOR = "src/features/auth-rebuild/domain/activity-log/auth-activity-log.feature";

// A whole-feature @pending flow spec (no executable scenario) — the normal pre-rebuild state.
const PENDING_FLOW = `@auth @pending
Feature: Sign up (pending spec)
  Scenario: a step emits an event
    Given a member signing up
    When a step happens
    Then an event is recorded
`;

// An executable flow (no @pending) — status "executable", i.e. the flow is being rebuilt.
const EXECUTABLE_FLOW = `@auth
Feature: Sign up (rebuilt)
  Scenario: a step emits an event
    Given a member signing up
    When a step happens
    Then an event is recorded
`;

// An executable feature whose scenario TITLE declares AUTH-BDD-0001 (the repo's id convention) — the
// anchor an "executable" manifest entry needs.
const ANCHORED_EXEC = `@auth
Feature: Activity log foundation
  Scenario: AUTH-BDD-0001 — the contract rejects a secret field
    Given an event with a secret field
    When it is validated
    Then it is rejected
`;

// The SAME titled scenario, but inside an @pending FEATURE — it must NOT count as executable (H1).
const ANCHORED_PENDING = `@auth @pending
Feature: Activity log foundation (pending)
  Scenario: AUTH-BDD-0001 — the contract rejects a secret field
    Given an event with a secret field
    When it is validated
    Then it is rejected
`;

type Manifest = Record<string, unknown>;

/** Write a fixture repo: the named feature files + (unless withManifest=false) the manifest; return root. */
function makeFixture(
  features: Record<string, string>,
  manifest: Manifest | string | null,
  withManifest = true
): string {
  const root = mkdtempSync(join(tmpdir(), "req-trace-"));
  tmps.push(root);
  for (const [rel, content] of Object.entries(features)) {
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  if (withManifest) {
    const mdest = join(root, "features/auth-rebuild/requirement-map.json");
    mkdirSync(dirname(mdest), { recursive: true });
    writeFileSync(
      mdest,
      typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2) + "\n"
    );
  }
  return root;
}

/** A well-formed manifest over a single pending sign-up flow (the positive-control shape). */
function validManifest(): Manifest {
  return {
    flows: { "sign-up": SIGNUP },
    programs: {},
    decisionsUsed: { "D-70": "KPI registry deferred" },
    tickets: { T1: { status: "in-progress", expectedScenarioCount: 1 } },
    scenarios: [
      {
        id: "AUTH-BDD-0001",
        ticket: "T1",
        status: "deferred",
        authorityType: "flow",
        authority: "sign-up",
      },
    ],
  };
}

describe("check-auth-requirement-traceability (smoke)", () => {
  it("RT-1: the REAL repo manifest reconciles (exec'd directly so check-guard-has-test credits the guard)", () => {
    const { code, out } = runCapture(); // no BDD_INDEX_ROOT -> real repo
    expect(code, `real-repo traceability gate failed: ${out}`).toBe(0);
  });

  it("RT-2: a well-formed manifest over a pending flow PASSES (positive control)", () => {
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, validManifest());
    expect(runCapture({ BDD_INDEX_ROOT: root }).code).toBe(0);
  });

  it("RT-3 (RULE A, flow-level): a flow turned executable while a scenario is still deferred to it REDS", () => {
    const root = makeFixture({ [SIGNUP]: EXECUTABLE_FLOW }, validManifest());
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/being rebuilt/);
  });

  it("RT-4 (RULE A, reverse): a deferred scenario already authored executable REDS until the manifest is flipped", () => {
    // sign-up stays pending (flow-level rule silent); the anchor feature carries an executable AUTH-BDD-0001.
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW, [ANCHOR]: ANCHORED_EXEC }, validManifest());
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/still marks it[\s\S]*deferred/);
  });

  it('RT-5 (RULE C): a ticket that reads "done" while owing a flow-deferred scenario REDS', () => {
    const m = validManifest();
    (m.tickets as Record<string, { status: string }>).T1.status = "done";
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, m);
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/reads "done" but owes/);
  });

  it("RT-6 (RULE B): a per-ticket count mismatch REDS (a dropped requirement can't hide)", () => {
    const m = validManifest();
    (m.tickets as Record<string, { expectedScenarioCount: number }>).T1.expectedScenarioCount = 2;
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, m);
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/expectedScenarioCount/);
  });

  it("RT-7 (RULE B): a scenario deferred to an UNDECLARED authority REDS", () => {
    const m = validManifest();
    (m.scenarios as { authority: string }[])[0].authority = "ghost-flow";
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, m);
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/not declared in manifest\.flows/);
  });

  it('RT-8 (RULE B): an "executable" entry with no non-@pending titled anchor REDS; a real title anchor PASSES', () => {
    const execEntry = { id: "AUTH-BDD-0001", ticket: "T1", status: "executable" };
    // Unanchored: nothing titles AUTH-BDD-0001 as executable -> red.
    const bad = validManifest();
    (bad.flows as Record<string, string>) = {};
    (bad.scenarios as Record<string, unknown>[])[0] = { ...execEntry };
    const badRoot = makeFixture({ [ANCHOR]: ANCHORED_PENDING }, bad); // present but @pending (also covers H1)
    const badRun = runCapture({ BDD_INDEX_ROOT: badRoot });
    expect(badRun.code).toBe(1);
    expect(badRun.out).toMatch(/must trace to a real executable|still @pending/);

    // Anchored: a non-@pending scenario titled AUTH-BDD-0001 exists -> passes.
    const good = validManifest();
    (good.flows as Record<string, string>) = {};
    (good.scenarios as Record<string, unknown>[])[0] = { ...execEntry };
    const goodRoot = makeFixture({ [ANCHOR]: ANCHORED_EXEC }, good);
    expect(runCapture({ BDD_INDEX_ROOT: goodRoot }).code).toBe(0);
  });

  it("RT-9 (RULE B): an INVALID ticket status REDS (a typo can't skip the honesty rule)", () => {
    const m = validManifest();
    (m.tickets as Record<string, { status: string }>).T1.status = "Done"; // capital D — not the enum value
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, m);
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/invalid status/);
  });

  it("RT-10 (FAIL-CLOSED): a missing manifest exits 2", () => {
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, null, false);
    expect(runCapture({ BDD_INDEX_ROOT: root }).code).toBe(2);
  });

  it("RT-11 (FAIL-CLOSED): a malformed manifest exits 2", () => {
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, "{ not valid json ");
    expect(runCapture({ BDD_INDEX_ROOT: root }).code).toBe(2);
  });
});
