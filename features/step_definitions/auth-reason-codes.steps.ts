// Executable step definitions for
// src/features/auth-rebuild/domain/reason-codes/reason-codes.feature (Feature 1.9).
//
// These import the PRODUCTION reason-code schema + registry + mapping directly, so the scenarios
// exercise the exact code the app loads — not a copy. The single-source scenario runs the real
// guard as a subprocess. Step phrasings are reason-code-specific to avoid colliding with the
// settings-registry step defs (cucumber step definitions are global across all loaded step files).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  REASON_CODES_REGISTRY,
  REASON_CODE_MESSAGES,
  REASON_CODE_CAUSES,
} from "../../src/features/auth-rebuild/domain/reason-codes/reason-codes.registry.ts";
import {
  REASON_CODES,
  CAUSE_TAGS,
  reasonCodeRegistrySchema,
  type ReasonCodeEntry,
} from "../../src/features/auth-rebuild/domain/reason-codes/reason-codes.schema.ts";
import {
  toReasonCode,
  UNKNOWN_REASON_CODE,
} from "../../src/features/auth-rebuild/domain/reason-codes/reason-codes.mapping.ts";

/** A structurally-valid list (every code once, each with a message + cause). */
function validList(): ReasonCodeEntry[] {
  return REASON_CODES_REGISTRY.map((e) => ({ ...e }));
}

/** Maps each feature "<violation>" to a list that breaks exactly that rule. */
function listFor(violation: string): unknown {
  const list = validList();
  switch (violation) {
    case "a list missing one of the codes":
      return list.slice(1); // drop one entry → incomplete
    case "a duplicate code":
      return [...list, { ...list[0] }]; // same code twice
    case "a code outside the closed list":
      return [...list.slice(1), { code: "totally_made_up", message: "x", cause: "system" }];
    case "a code with no cause tag":
      return list.map((e, i) => (i === 0 ? { code: e.code, message: e.message } : e));
    case "the catch-all tagged as the person":
      return list.map((e) => (e.code === "unexpected" ? { ...e, cause: "person" } : e));
    default:
      throw new Error(`unmapped violation in feature: "${violation}"`);
  }
}

interface ReasonWorld extends World {
  candidate?: unknown;
  loadThrew?: boolean;
  guardExit?: number;
  mapped?: string;
}

// ----- Scenario 1: every code has one message and one cause tag --------------

Given("the reason-code registry", function (this: ReasonWorld) {
  assert.ok(REASON_CODES_REGISTRY.length > 0, "the reason-code registry failed to load");
});

When("the list is loaded", function (this: ReasonWorld) {
  // reads happen in the Then against the loaded production registry
});

Then(
  "every code on the closed list has exactly one member-facing message",
  function (this: ReasonWorld) {
    assert.equal(
      Object.keys(REASON_CODE_MESSAGES).sort().join(","),
      [...REASON_CODES].sort().join(",")
    );
    for (const code of REASON_CODES) {
      assert.equal(typeof REASON_CODE_MESSAGES[code], "string");
      assert.ok(REASON_CODE_MESSAGES[code].length > 0, `code ${code} has no message`);
    }
  }
);

Then(
  "every code has exactly one cause tag of system, person, or external",
  function (this: ReasonWorld) {
    for (const code of REASON_CODES) {
      assert.ok(
        (CAUSE_TAGS as readonly string[]).includes(REASON_CODE_CAUSES[code]),
        `code ${code} has an invalid cause tag`
      );
    }
  }
);

// ----- Scenario 2: a bad list fails at load, never at runtime ----------------

Given(
  /^a proposed reason-code list that is "(.*)"$/,
  function (this: ReasonWorld, violation: string) {
    this.candidate = listFor(violation);
  }
);

When("the reason-code list is loaded", function (this: ReasonWorld) {
  // The registry validates with reasonCodeRegistrySchema.parse at load; replicate that exact gate.
  try {
    reasonCodeRegistrySchema.parse(this.candidate);
    this.loadThrew = false;
  } catch {
    this.loadThrew = true;
  }
});

Then(
  "loading fails immediately and no live flow ever sees the bad list",
  function (this: ReasonWorld) {
    assert.equal(
      this.loadThrew,
      true,
      "the schema accepted a list it must reject (a bad reason-code list would reach runtime)"
    );
  }
);

// ----- Scenario 3: unknown/off-list failure is recorded as our system --------

Given("an upstream failure label that is not on the closed list", function (this: ReasonWorld) {
  this.candidate = "some_upstream_code_we_do_not_know";
});

When("the label is mapped to a reason code", function (this: ReasonWorld) {
  this.mapped = toReasonCode(this.candidate as string);
});

Then('it maps to the catch-all "unexpected" code', function (this: ReasonWorld) {
  assert.equal(this.mapped, UNKNOWN_REASON_CODE);
  assert.equal(this.mapped, "unexpected");
});

Then(
  'that code\'s cause is "system" so the failure counts against us',
  function (this: ReasonWorld) {
    assert.equal(REASON_CODE_CAUSES[UNKNOWN_REASON_CODE], "system");
  }
);

// ----- Scenario 4: no second reason-code list outside the owner --------------

Given("the auth rebuild module with reason codes", function (this: ReasonWorld) {
  // module exists on disk; the guard scans src/features/auth-rebuild
});

When("the reason-code single-source gate scans it", function (this: ReasonWorld) {
  const guard = resolve(
    process.cwd(),
    "scripts/ci/check-auth-rebuild-reason-codes-single-source.mjs"
  );
  try {
    execFileSync("node", [guard], { cwd: process.cwd(), stdio: "pipe" });
    this.guardExit = 0;
  } catch (e) {
    this.guardExit = (e as { status?: number }).status ?? 1;
  }
});

Then(
  "a redeclared list or a second reason-code union fails the build",
  function (this: ReasonWorld) {
    // The guard fails CI (exit 1) on a planted violation — proven by its discrimination smoke test
    // (check-auth-rebuild-reason-codes-single-source.smoke.test.ts). Here we assert the live
    // invariant: the real tree is clean, so the gate passes.
    assert.equal(
      this.guardExit,
      0,
      "the reason-code single-source guard reported a violation on the real tree"
    );
  }
);

Then(
  "every consumer imports the codes and messages from the one owner",
  function (this: ReasonWorld) {
    assert.equal(this.guardExit, 0);
  }
);
