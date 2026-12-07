// Executable step definitions for src/features/auth-rebuild/auth-settings-registry.feature
// (auth rebuild PR 01b — the auth BDD now RUNS in the cucumber gate, replacing the retired
// old-auth contract suite; see ADR 20261206-auth-rebuild-test-cutover).
//
// These import the PRODUCTION registry + schema directly, so the scenarios exercise the exact
// code the app loads — not a copy. Scenario 3 runs the real single-source guard as a subprocess.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  AUTH_SETTINGS,
  // registry import pulls the schema transitively; we import the schema too for the parse checks
} from "../../src/features/auth-rebuild/domain/settings/auth-settings.registry.ts";
import {
  authSettingsSchema,
  SESSION_WARNING_LEAD_FLOOR_MS,
  type AuthSettings,
} from "../../src/features/auth-rebuild/domain/settings/auth-settings.schema.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A structurally-valid settings object; each violation case mutates exactly one field. */
function validCandidate(): AuthSettings {
  return {
    session: {
      member: { idleMs: 8 * HOUR, absoluteMs: 30 * DAY },
      admin: { idleMs: 30 * MINUTE, absoluteMs: 8 * HOUR },
      warningLeadMs: 60 * SECOND,
    },
  };
}

/** Maps each feature "<violation>" to a candidate that breaks exactly that rule. */
function candidateFor(violation: string): unknown {
  const c = validCandidate();
  switch (violation) {
    case "a warning lead below the WCAG timing floor":
      c.session.warningLeadMs = SESSION_WARNING_LEAD_FLOOR_MS - 1;
      return c;
    case "an absolute bound not beyond the idle one":
      c.session.member.absoluteMs = c.session.member.idleMs; // must be strictly greater
      return c;
    case "a zero or fractional duration":
      c.session.admin.idleMs = 1.5; // durationMs is int().positive()
      return c;
    case "an unknown extra setting key":
      return { session: { ...c.session, bogusSetting: 1 } }; // .strict() rejects unknown keys
    default:
      throw new Error(`unmapped violation in feature: "${violation}"`);
  }
}

// Per-scenario state (cucumber builds one World instance per scenario).
interface AuthWorld extends World {
  candidate?: unknown;
  loadThrew?: boolean;
  guardExit?: number;
}

// ----- Scenario 1: the registry exposes the decided session values ----------

Given("the auth settings registry", function (this: AuthWorld) {
  // AUTH_SETTINGS is the module-loaded, validated, frozen registry.
  assert.ok(AUTH_SETTINGS, "the registry failed to load");
});

When("a consumer reads the session timeouts", function (this: AuthWorld) {
  // nothing to do — reads happen in the Then against AUTH_SETTINGS directly
});

Then("member idle is 8 hours and admin idle is 30 minutes", function (this: AuthWorld) {
  assert.equal(AUTH_SETTINGS.session.member.idleMs, 8 * HOUR);
  assert.equal(AUTH_SETTINGS.session.admin.idleMs, 30 * MINUTE);
});

Then(
  "the warning lead is 60 seconds and the member absolute bound is 30 days",
  function (this: AuthWorld) {
    assert.equal(AUTH_SETTINGS.session.warningLeadMs, 60 * SECOND);
    assert.equal(AUTH_SETTINGS.session.member.absoluteMs, 30 * DAY);
  }
);

// ----- Scenario 2: a contract violation fails at load, never at runtime ------

Given(
  /^a proposed auth settings value that is "(.*)"$/,
  function (this: AuthWorld, violation: string) {
    this.candidate = candidateFor(violation);
  }
);

When("the registry is loaded", function (this: AuthWorld) {
  // The registry validates with authSettingsSchema.parse at load; replicate that exact gate.
  try {
    authSettingsSchema.parse(this.candidate);
    this.loadThrew = false;
  } catch {
    this.loadThrew = true;
  }
});

Then(
  "loading fails immediately and no live flow ever sees the bad value",
  function (this: AuthWorld) {
    assert.equal(
      this.loadThrew,
      true,
      "the schema accepted a value it must reject (a bad setting would reach runtime)"
    );
  }
);

// ----- Scenario 3: no file outside the registry hardcodes an auth duration ---

Given("the auth rebuild module", function (this: AuthWorld) {
  // module exists on disk; the guard scans src/features/auth-rebuild
});

When("the single-source gate scans it", function (this: AuthWorld) {
  const guard = resolve(process.cwd(), "scripts/ci/check-auth-rebuild-settings-single-source.mjs");
  try {
    execFileSync("node", [guard], { cwd: process.cwd(), stdio: "pipe" });
    this.guardExit = 0;
  } catch (e) {
    this.guardExit = (e as { status?: number }).status ?? 1;
  }
});

Then(
  "a hardcoded duration or a redeclared AUTH_SETTINGS fails the build",
  function (this: AuthWorld) {
    // The guard fails CI (exit 1) on a planted violation — proven by its 7-case smoke test
    // (check-auth-rebuild-settings-single-source.smoke.test.ts). Here we assert the live
    // invariant: the real tree is clean, so the gate passes.
    assert.equal(
      this.guardExit,
      0,
      "the single-source guard reported a violation on the real tree"
    );
  }
);

Then("every consumer imports the value from the registry instead", function (this: AuthWorld) {
  assert.equal(this.guardExit, 0);
});
