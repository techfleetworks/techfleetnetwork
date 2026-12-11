// Executable step definitions for src/features/auth-rebuild/service-skeleton.feature (auth rebuild PR 04).
//
// These import the PRODUCTION skeleton directly (the flow machine, the session-store gateway, the cutover
// flag registry), so the scenarios exercise the exact code the app ships. The identity-engine adapter's
// broker-code mapping needs the edge/supabase graph, so it is proven at the unit layer instead
// (data-source/__tests__/identity-engine.gateway.test.ts), per comprehensive-test-strategy: prove each
// behavior at the lowest layer that owns it.
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import { createAuthFlow } from "../../src/features/auth-rebuild/presentation/auth-flow.machine.ts";
import type { FlowMachinePort } from "../../src/features/auth-rebuild/domain/ports/flow-state-machine.port.ts";
import {
  createSessionStoreGateway,
  type SessionRead,
} from "../../src/features/auth-rebuild/data-source/session-store.gateway.ts";
import {
  AUTH_CUTOVER_FLAGS,
  AUTH_CUTOVER_FLAG_KEYS,
} from "../../src/features/auth-rebuild/domain/cutover-flags.ts";

interface SkeletonWorld extends World {
  flow?: FlowMachinePort;
  // The outcome string for a verify/refresh: "active" | "revoked" | "cannot_verify".
  outcome?: string;
}

const reader = (r: SessionRead) => () => Promise.resolve(r);

// ───────────────────────────── flow state machine ──────────────────────────

Given("a new auth flow", function (this: SkeletonWorld) {
  this.flow = createAuthFlow("corr-skeleton");
  assert.equal(this.flow.state, "idle", "a new flow must start idle");
});

When(
  "it validates, submits, and sets the session for user {string}",
  function (this: SkeletonWorld, userId: string) {
    const f = this.flow!;
    f.send({ type: "SUBMIT" });
    f.send({ type: "VALIDATED" });
    f.send({ type: "SUBMITTED" });
    f.send({ type: "SESSION_SET", userId });
  }
);

When("the flow fails with reason {string}", function (this: SkeletonWorld, reason: string) {
  const f = this.flow!;
  f.send({ type: "SUBMIT" });
  f.send({ type: "VALIDATED" });
  // deliberately drive a failure from the submitting state
  f.send({ type: "FAILED", reason: reason as never });
});

Then(
  "the flow has reached {string} for user {string}",
  function (this: SkeletonWorld, state: string, userId: string) {
    assert.equal(this.flow!.state, state);
    assert.equal(this.flow!.context.userId, userId);
  }
);

Then(
  "the flow has reached {string} with reason {string}",
  function (this: SkeletonWorld, state: string, reason: string) {
    assert.equal(this.flow!.state, state);
    assert.equal(this.flow!.context.reason, reason);
  }
);

Then("the flow is done", function (this: SkeletonWorld) {
  assert.equal(this.flow!.done, true, "a terminal flow must report done");
});

// ─────────────────────────── session fail-safe ─────────────────────────────

Given("a session store that reports {string}", function (this: SkeletonWorld, report: string) {
  const read =
    report === "active"
      ? reader({ kind: "active", userId: "u-1", expiresAtMs: 1000 })
      : report === "revoked"
        ? reader({ kind: "revoked" })
        : reader({ kind: "unavailable" });
  // Stash on the world via a closure-held gateway.
  (this as SkeletonWorld & { gateway?: ReturnType<typeof createSessionStoreGateway> }).gateway =
    createSessionStoreGateway({ read });
});

Given("a session store whose read throws", function (this: SkeletonWorld) {
  // Models PR 05's Postgres reader failing with a thrown/rejected promise (network I/O), not a resolved
  // "unavailable". The structural fail-safe must treat it identically: cannot_verify, never a sign-out.
  (this as SkeletonWorld & { gateway?: ReturnType<typeof createSessionStoreGateway> }).gateway =
    createSessionStoreGateway({ read: () => Promise.reject(new Error("db unreachable")) });
});

Given(
  "a session store whose refresh reports {string}",
  function (this: SkeletonWorld, report: string) {
    const refresh =
      report === "active"
        ? reader({ kind: "active", userId: "u-1", expiresAtMs: 5000 })
        : report === "revoked"
          ? reader({ kind: "revoked" })
          : reader({ kind: "unavailable" });
    (this as SkeletonWorld & { gateway?: ReturnType<typeof createSessionStoreGateway> }).gateway =
      createSessionStoreGateway({ refresh });
  }
);

When("the session is verified", async function (this: SkeletonWorld) {
  const g = (this as SkeletonWorld & { gateway: ReturnType<typeof createSessionStoreGateway> }).gateway;
  const r = await g.verify();
  this.outcome = r.ok ? r.value.kind : r.error.kind;
});

When("a refresh is attempted", async function (this: SkeletonWorld) {
  const g = (this as SkeletonWorld & { gateway: ReturnType<typeof createSessionStoreGateway> }).gateway;
  const r = await g.refreshIfExpiringSoon(0);
  // A successful refresh is reported as "refreshed"; a failure carries the unavailable kind.
  this.outcome = r.ok ? "refreshed" : r.error.kind;
});

Then("the verification outcome is {string}", function (this: SkeletonWorld, expected: string) {
  assert.equal(this.outcome, expected);
});

Then("the refresh outcome is {string}", function (this: SkeletonWorld, expected: string) {
  assert.equal(this.outcome, expected);
});

Then("a forced sign-out is {string}", function (this: SkeletonWorld, allowed: string) {
  // The one rule: a forced sign-out is allowed ONLY when the session is positively revoked. A transient
  // "cannot_verify" (and any refresh failure) must NOT sign the person out (the June-2026 lockout class).
  const wouldSignOut = this.outcome === "revoked";
  const expected = allowed === "allowed";
  assert.equal(
    wouldSignOut,
    expected,
    `forced sign-out expected ${allowed} for outcome "${this.outcome}"`
  );
});

// ───────────────────────────── cutover flags ───────────────────────────────

Given("the auth cutover flag registry", function () {
  assert.ok(AUTH_CUTOVER_FLAG_KEYS.length > 0, "the cutover flag registry failed to load");
});

Then("there is exactly one flag key per flow", function () {
  const flows = Object.keys(AUTH_CUTOVER_FLAGS);
  assert.equal(flows.length, AUTH_CUTOVER_FLAG_KEYS.length);
  assert.equal(new Set(AUTH_CUTOVER_FLAG_KEYS).size, AUTH_CUTOVER_FLAG_KEYS.length);
});

Then("every flag key is namespaced {string}", function (prefix: string) {
  for (const key of AUTH_CUTOVER_FLAG_KEYS) assert.ok(key.startsWith(prefix));
});

Then("the registry is frozen", function () {
  assert.equal(Object.isFrozen(AUTH_CUTOVER_FLAG_KEYS), true);
});
