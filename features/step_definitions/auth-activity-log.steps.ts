// Executable step definitions for
// src/features/auth-rebuild/domain/activity-log/auth-activity-log.feature (Feature 1.14 foundation).
//
// These import the PRODUCTION auth-activity domain schema directly (no I/O, no Supabase client), so
// the scenarios exercise the exact contract the gateway uses. Step phrasings are activity-log-specific
// to avoid colliding with the global step registry (cucumber steps are global across all step files).
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  authActivityRequestSchema,
  toAuthActivityRequest,
  AUTH_ACTIVITY_FLOWS,
  type AuthActivityEvent,
} from "../../src/features/auth-rebuild/domain/activity-log/auth-activity.schema.ts";

interface ActivityWorld extends World {
  rawBody?: Record<string, unknown>;
  event?: AuthActivityEvent;
  parseOk?: boolean;
  wire?: Record<string, unknown>;
}

// ----- Scenario 1: a secret-looking field cannot be smuggled in -------------

Given(
  'an auth activity event with an extra "password" field',
  function (this: ActivityWorld) {
    // A structurally-valid event PLUS a forbidden extra key.
    this.rawBody = {
      flow: "sign_in",
      event: "submitted",
      outcome: "failure",
      password: "hunter2", // must be rejected by .strict()
    };
  }
);

When("the event body is validated against the contract", function (this: ActivityWorld) {
  this.parseOk = authActivityRequestSchema.safeParse(this.rawBody).success;
});

Then(
  "validation fails because the contract is closed to unknown fields",
  function (this: ActivityWorld) {
    assert.equal(
      this.parseOk,
      false,
      "the contract accepted an unknown field — a secret could be smuggled through"
    );
  }
);

// ----- Scenario 2: only closed-list reason codes / cause tags ---------------

Given(
  "an auth activity event whose reason code is off the closed list",
  function (this: ActivityWorld) {
    this.rawBody = {
      flow: "sign_in",
      event: "submitted",
      outcome: "failure",
      reason_code: "totally_made_up_code",
    };
  }
);

Then(
  "validation fails so no off-list reason code is ever recorded",
  function (this: ActivityWorld) {
    assert.equal(this.parseOk, false, "an off-list reason code passed validation");
  }
);

// ----- Scenario 3: wire body carries only set fields, no raw bag ------------

Given(
  "a minimal sign-in failure event with a reason code and a cause",
  function (this: ActivityWorld) {
    this.event = {
      flow: "sign_in",
      event: "submitted",
      outcome: "failure",
      reasonCode: "invalid_credentials",
      cause: "person",
    };
  }
);

When("the event is mapped to its wire body", function (this: ActivityWorld) {
  this.wire = toAuthActivityRequest(this.event as AuthActivityEvent) as unknown as Record<
    string,
    unknown
  >;
  // The mapped body must still satisfy the contract.
  assert.equal(
    authActivityRequestSchema.safeParse(this.wire).success,
    true,
    "the mapped wire body failed its own contract"
  );
});

Then(
  "the body carries only the set fields and the reason code and cause",
  function (this: ActivityWorld) {
    const w = this.wire as Record<string, unknown>;
    assert.equal(w.flow, "sign_in");
    assert.equal(w.event, "submitted");
    assert.equal(w.outcome, "failure");
    assert.equal(w.reason_code, "invalid_credentials");
    assert.equal(w.cause, "person");
  }
);

Then("the body has no key that was not set", function (this: ActivityWorld) {
  const keys = Object.keys(this.wire as Record<string, unknown>).sort();
  // Only the five fields the event set — no step/from_state/to_state/email/etc. undefined leakage.
  assert.deepEqual(keys, ["cause", "event", "flow", "outcome", "reason_code"]);
});

// ----- Scenario 4: the correlation id is server-owned -----------------------

Given("the auth activity event contract", function (this: ActivityWorld) {
  assert.ok(AUTH_ACTIVITY_FLOWS.length > 0, "the activity contract failed to load");
});

When("a client builds an event", function (this: ActivityWorld) {
  this.wire = toAuthActivityRequest({
    flow: "sign_in",
    event: "started",
  }) as unknown as Record<string, unknown>;
});

Then(
  "there is no field by which the client can set the request id",
  function (this: ActivityWorld) {
    // The wire contract has no request_id key, and .strict() would reject one if a caller tried.
    const probe = authActivityRequestSchema.safeParse({
      flow: "sign_in",
      event: "started",
      request_id: "client-chosen-id",
    });
    assert.equal(
      probe.success,
      false,
      "the contract allowed a client-supplied request_id — the correlation id must be server-owned"
    );
  }
);

Then(
  "the request id is taken from the server-trusted trace header at the edge",
  function (this: ActivityWorld) {
    // Documented invariant: the record-auth-activity edge fn injects ctx.traceId (x-trace-id) as
    // request_id. Here we assert the client body never carried one (so nothing can override it).
    assert.ok(
      !Object.prototype.hasOwnProperty.call(this.wire, "request_id"),
      "a client wire body carried a request_id"
    );
  }
);
