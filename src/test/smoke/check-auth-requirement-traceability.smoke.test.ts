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
//   - RULE D (no-orphan, ADR 20261208): an executable @auth scenario with no owner id and no @foundation
//     allowlist entry reds (invented scenario); a @foundation-tagged scenario not in the allowlist reds
//     (no self-exemption); a stale allowlist entry reds (shrink-only); a tagged+allowlisted one passes.
//   - RULE E (snapshot reconciliation, ADR 20261208): a manifest id not owned in the snapshot reds; a
//     snapshot-owned id missing from the manifest reds; a manifest ticket with no snapshot entry reds.
//   - FAIL-CLOSED: a missing or malformed manifest exits 2; a missing snapshot exits 2.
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
type SnapshotOpt = Manifest | string | null | "derive";

// A genuine-foundation feature: executable @auth, no owner id, carries a @foundation:<slug> tag.
const FOUNDATION_FEATURE = "src/features/auth-rebuild/domain/foundation-demo.feature";
const FOUNDATION_EXEC = `@auth
Feature: Foundation checks (demo)
  @reliability @severity:high @foundation:demo-check
  Scenario: a foundation invariant holds
    Given the registry
    When it is loaded
    Then it is valid
`;
// An invented executable @auth scenario: no owner id, no @foundation tag (the drift Rule D closes).
const ORPHAN_FEATURE = "src/features/auth-rebuild/domain/orphan-demo.feature";
const ORPHAN_EXEC = `@auth
Feature: Orphan (demo)
  @reliability @severity:high
  Scenario: an invented executable scenario with no owner id
    Given something
    When it happens
    Then it passes
`;
// An invented executable scenario in the auth-rebuild module with NO @auth feature tag. Cucumber runs on
// `not @pending` (NOT on @auth), so this executes; Rule D must still see it via the path-based auth-feature
// definition (HIGH-1). If Rule D only matched the @auth tag, this would ship green — the bypass it closes.
const UNTAGGED_AUTH_FEATURE = "src/features/auth-rebuild/domain/sneaky/sneaky.feature";
const UNTAGGED_ORPHAN_EXEC = `@reliability
Feature: Sneaky (no @auth tag)
  @severity:high
  Scenario: quietly change sign-in with no owner id
    Given something
    When it happens
    Then it passes
`;

/** Derive a requirements-snapshot that matches a manifest object exactly (so Rule E stays silent and the
 * rule under test is isolated). Returns null for a string/empty manifest (a malformed manifest dies first). */
function deriveSnapshot(manifest: Manifest | string | null): Manifest | null {
  if (!manifest || typeof manifest !== "object") return null;
  const byTicket: Record<string, string[]> = {};
  for (const s of (manifest.scenarios as { id?: string; ticket?: string }[]) ?? []) {
    if (!s || typeof s.id !== "string" || !s.ticket) continue;
    (byTicket[s.ticket] ??= []).push(s.id);
  }
  const tickets: Record<string, unknown> = {};
  for (const k of Object.keys((manifest.tickets as Record<string, unknown>) ?? {})) {
    tickets[k] = { owned: (byTicket[k] ?? []).map((id) => ({ id, disposition: "owned" })) };
  }
  return { tickets };
}

/** Write a fixture repo: feature files + (unless withManifest=false) the manifest + (unless snapshot=null)
 * the requirements snapshot (default: derived from the manifest so Rule E matches). Return the root. */
function makeFixture(
  features: Record<string, string>,
  manifest: Manifest | string | null,
  withManifest = true,
  snapshot: SnapshotOpt = "derive"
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
  const snap = snapshot === "derive" ? deriveSnapshot(manifest) : snapshot;
  if (snap !== null) {
    const sdest = join(root, "features/auth-rebuild/requirements-snapshot.json");
    mkdirSync(dirname(sdest), { recursive: true });
    writeFileSync(sdest, typeof snap === "string" ? snap : JSON.stringify(snap, null, 2) + "\n");
  }
  return root;
}

/** A well-formed manifest over a single pending sign-up flow (the positive-control shape). */
function validManifest(): Manifest {
  return {
    flows: { "sign-up": SIGNUP },
    programs: {},
    decisionsUsed: { "D-70": "KPI registry deferred" },
    foundationScenarios: [],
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

/** A manifest with ONE decision-deferred scenario (no flow needed), for Rule D / Rule E fixtures. */
function decisionManifest(foundationScenarios: unknown[] = [], scenarios?: unknown[]): Manifest {
  const scen = scenarios ?? [
    {
      id: "AUTH-BDD-0001",
      ticket: "T1",
      status: "deferred",
      authorityType: "decision",
      authority: "D-70",
    },
  ];
  return {
    flows: {},
    programs: {},
    decisionsUsed: { "D-70": "KPI registry deferred" },
    foundationScenarios,
    tickets: { T1: { status: "in-progress", expectedScenarioCount: scen.length } },
    scenarios: scen,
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

  // ---- Rule D (no-orphan) ----------------------------------------------------------------------
  const FOUNDATION_ALLOW = {
    feature: FOUNDATION_FEATURE,
    title: "a foundation invariant holds",
    reason: "demo foundation check, not an owner scenario",
  };

  it("RD-1 (RULE D): an executable @auth scenario with no owner id and no @foundation entry REDS (invented)", () => {
    const root = makeFixture({ [ORPHAN_FEATURE]: ORPHAN_EXEC }, decisionManifest([]));
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/invented scenario cannot ship/);
  });

  it("RD-2 (RULE D): a @foundation-tagged scenario NOT in the allowlist REDS (no self-exemption)", () => {
    const root = makeFixture({ [FOUNDATION_FEATURE]: FOUNDATION_EXEC }, decisionManifest([]));
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/no self-exemption/);
  });

  it("RD-3 (RULE D): a stale allowlist entry (matches no executable scenario) REDS (shrink-only)", () => {
    const stale = {
      feature: "src/features/auth-rebuild/ghost.feature",
      title: "ghost",
      reason: "stale",
    };
    const root = makeFixture(
      { [FOUNDATION_FEATURE]: FOUNDATION_EXEC },
      decisionManifest([FOUNDATION_ALLOW, stale])
    );
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/shrink-only/);
  });

  it("RD-4 (RULE D): a @foundation-tagged AND allowlisted scenario PASSES (positive control)", () => {
    const root = makeFixture(
      { [FOUNDATION_FEATURE]: FOUNDATION_EXEC },
      decisionManifest([FOUNDATION_ALLOW])
    );
    expect(runCapture({ BDD_INDEX_ROOT: root }).code).toBe(0);
  });

  it("RD-5 (RULE D, HIGH-1): an UNTAGGED executable scenario in the auth-rebuild tree still REDS (no tag-dodging)", () => {
    const root = makeFixture(
      { [UNTAGGED_AUTH_FEATURE]: UNTAGGED_ORPHAN_EXEC },
      decisionManifest([])
    );
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/invented scenario cannot ship/);
  });

  // ---- Rule E (snapshot reconciliation) --------------------------------------------------------
  const twoDecisionScenarios = [
    {
      id: "AUTH-BDD-0001",
      ticket: "T1",
      status: "deferred",
      authorityType: "decision",
      authority: "D-70",
    },
    {
      id: "AUTH-BDD-0002",
      ticket: "T1",
      status: "deferred",
      authorityType: "decision",
      authority: "D-70",
    },
  ];

  it("RE-1 (RULE E): a manifest id NOT owned in the snapshot REDS (ledger cannot be fabricated)", () => {
    const snap = { tickets: { T1: { owned: [{ id: "AUTH-BDD-0001", disposition: "owned" }] } } };
    const root = makeFixture(
      { [SIGNUP]: PENDING_FLOW },
      decisionManifest([], twoDecisionScenarios),
      true,
      snap
    );
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/snapshot does not list/);
  });

  it("RE-2 (RULE E): a snapshot-owned id MISSING from the manifest REDS (a dropped requirement)", () => {
    const snap = {
      tickets: {
        T1: {
          owned: [
            { id: "AUTH-BDD-0001", disposition: "owned" },
            { id: "AUTH-BDD-0002", disposition: "owned" },
          ],
        },
      },
    };
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, decisionManifest([]), true, snap);
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/dropped from the ledger/);
  });

  it("RE-3 (RULE E): a manifest ticket with no snapshot entry REDS", () => {
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, decisionManifest([]), true, {
      tickets: {},
    });
    const { code, out } = runCapture({ BDD_INDEX_ROOT: root });
    expect(code).toBe(1);
    expect(out).toMatch(/no requirements-snapshot entry/);
  });

  it("RE-4 (FAIL-CLOSED): a missing requirements snapshot exits 2", () => {
    const root = makeFixture({ [SIGNUP]: PENDING_FLOW }, decisionManifest([]), true, null);
    expect(runCapture({ BDD_INDEX_ROOT: root }).code).toBe(2);
  });
});
