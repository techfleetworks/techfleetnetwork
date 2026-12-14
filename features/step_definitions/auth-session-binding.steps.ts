// Executable step definitions for src/features/auth-rebuild/session-binding.feature (auth rebuild PR 05a).
//
// These import the PRODUCTION verify command, the reference-cookie builder, and the DPoP claim rules
// directly, and drive them with in-memory store/crypto fakes — so the scenarios exercise the exact policy
// the edge `auth-session` function ships. The WebCrypto signature + jkt computation lives in the edge
// adapter and is proven at the unit layer (data-source/__tests__); here the fake decoder returns decoded,
// bound claims so the POLICY (bound-key, replay, nonce, expiry, fail-safe) is proven where it is owned
// (comprehensive-test-strategy: prove each behaviour at the lowest layer that owns it).
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  verifySession,
  type VerifySessionDeps,
  type VerifySessionInput,
} from "../../src/features/auth-rebuild/service/verify-session.command.ts";
import type {
  SessionLookup,
  JtiRecord,
  StoredSession,
} from "../../src/features/auth-rebuild/domain/ports/session-store.port.ts";
import {
  type DpopProofClaims,
  DPOP_ALG,
  DPOP_TYP,
} from "../../src/features/auth-rebuild/domain/dpop/dpop-proof.ts";
import {
  buildReferenceCookie,
  REFERENCE_COOKIE_NAME,
} from "../../src/features/auth-rebuild/domain/session/reference-cookie.ts";

const NOW = 1_700_000_000_000;
const LOOKUP = "11111111-2222-4333-8444-555555555555";
const SECRET = "abcdEFGH_ijklMNOP-qrst";
const REFERENCE = `${LOOKUP}.${SECRET}`;
const STORED_HASH = "f".repeat(64);
const BOUND_JKT = "boundKeyThumbprint";
const URL = "https://api.techfleet.network/auth-session/verify";

interface BindingWorld extends World {
  userId: string;
  lookup: SessionLookup;
  jti: JtiRecord;
  decoded: DpopProofClaims | null;
  hash: string;
  reference: string | null;
  // results
  outcome?: string;
  cookie?: string;
}

function storedSession(userId: string, over: Partial<StoredSession> = {}): StoredSession {
  return {
    lookupId: LOOKUP,
    secretSha256: STORED_HASH,
    boundJkt: BOUND_JKT,
    userId,
    audience: "member",
    issuedAtMs: NOW - 1000,
    idleExpiresAtMs: NOW + 60_000,
    absoluteExpiresAtMs: NOW + 600_000,
    revokedAtMs: null,
    // The server last issued "nonce-1" just now; the bound proof echoes it. The expected nonce is resolved
    // from THIS stored state (ADR 20261213), not passed into the command.
    lastNonce: "nonce-1",
    lastNonceAtMs: NOW,
    ...over,
  };
}

function boundClaims(over: Partial<DpopProofClaims> = {}): DpopProofClaims {
  return {
    typ: DPOP_TYP,
    alg: DPOP_ALG,
    jkt: BOUND_JKT,
    htm: "POST",
    htu: URL,
    iat: Math.floor(NOW / 1000),
    jti: "jti-1",
    nonce: "nonce-1",
    ...over,
  };
}

function buildDeps(w: BindingWorld): VerifySessionDeps {
  return {
    store: {
      findByLookupId: async () => w.lookup,
      recordJtiIfNew: async () => w.jti,
    },
    dpop: {
      decodeAndVerify: async () => w.decoded,
      hashSecret: async () => w.hash,
    },
    nowMs: () => NOW,
    clockSkewMs: 30_000,
    proofMaxAgeMs: 300_000,
    nonceLifetimeMs: 300_000,
  };
}

function buildInput(w: BindingWorld): VerifySessionInput {
  return {
    reference: w.reference,
    proof: "compact.dpop.proof",
    method: "POST",
    url: URL,
    requireNonce: true,
  };
}

Given("a device-bound session for user {string}", function (this: BindingWorld, userId: string) {
  this.userId = userId;
  this.lookup = { kind: "found", session: storedSession(userId) };
  this.jti = "new";
  this.decoded = boundClaims();
  this.hash = STORED_HASH;
  this.reference = REFERENCE;
});

Given("the proof is signed by a different device key", function (this: BindingWorld) {
  this.decoded = boundClaims({ jkt: "someOtherDeviceKey" });
});

Given("the proof's jti was already seen", function (this: BindingWorld) {
  this.jti = "replay";
});

Given("the proof omits the current server nonce", function (this: BindingWorld) {
  this.decoded = boundClaims({ nonce: undefined });
});

Given("the session state is {string}", function (this: BindingWorld, state: string) {
  switch (state) {
    case "revoked":
      this.lookup = {
        kind: "found",
        session: storedSession(this.userId, { revokedAtMs: NOW - 10 }),
      };
      break;
    case "expired":
      this.lookup = {
        kind: "found",
        session: storedSession(this.userId, { idleExpiresAtMs: NOW - 1 }),
      };
      break;
    case "store unavailable":
      this.lookup = { kind: "unavailable" };
      break;
    case "replay cache unavailable":
      this.jti = "unavailable";
      break;
    case "unknown reference":
      this.lookup = { kind: "not_found" };
      break;
    default:
      throw new Error(`unknown session state "${state}"`);
  }
});

When("the request is verified", async function (this: BindingWorld) {
  const r = await verifySession(buildDeps(this), buildInput(this));
  this.outcome = r.ok
    ? "active"
    : r.error.kind === "cannot_verify"
      ? "cannot_verify"
      : r.error.reason;
});

When("a session reference cookie is issued", function (this: BindingWorld) {
  this.cookie = buildReferenceCookie(REFERENCE, 1800);
});

Then("the request is accepted for user {string}", function (this: BindingWorld, userId: string) {
  assert.equal(this.outcome, "active", `expected active, got "${this.outcome}"`);
  assert.equal(this.userId, userId);
});

Then("the request is refused with reason {string}", function (this: BindingWorld, reason: string) {
  assert.equal(this.outcome, reason);
});

Then("the verify outcome is {string}", function (this: BindingWorld, expected: string) {
  assert.equal(this.outcome, expected);
});

Then("a bound-session forced sign-out is {string}", function (this: BindingWorld, allowed: string) {
  // The one rule (ADR 20261106): a forced sign-out is allowed ONLY on a positive revocation. Expiry,
  // cannot_verify, and unknown are NOT forced sign-outs mid-work.
  const wouldSignOut = this.outcome === "session_revoked";
  const expected = allowed === "allowed";
  assert.equal(
    wouldSignOut,
    expected,
    `forced sign-out expected ${allowed} for outcome "${this.outcome}"`
  );
});

Then(
  "the reference cookie is HttpOnly, Secure, SameSite=Strict and __Host- prefixed",
  function (this: BindingWorld) {
    const c = this.cookie!;
    assert.ok(
      c.startsWith(`${REFERENCE_COOKIE_NAME}=`),
      "cookie name must be the __Host- reference name"
    );
    assert.ok(
      REFERENCE_COOKIE_NAME.startsWith("__Host-"),
      "reference cookie name must use the __Host- prefix"
    );
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) {
      assert.ok(c.includes(attr), `reference cookie must set ${attr}`);
    }
  }
);

Then("the reference cookie carries no Domain attribute", function (this: BindingWorld) {
  assert.ok(!/Domain=/i.test(this.cookie!), "__Host- cookie must not set a Domain attribute");
});
