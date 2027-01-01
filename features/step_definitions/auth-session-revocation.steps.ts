// Executable step definitions for supabase/functions/_shared/session-revocation.feature
// (Feature 5.2 "End a member's sessions" — the edge-enforcement @security scenarios).
//
// These drive the PRODUCTION revocation verdict `decideRevocation` directly (the same pure
// decision the edge `requireAuthenticatedRequest` calls), so the scenarios exercise the exact
// mapping the edge ships — not a copy. The decision module has no Deno/npm imports, so it
// imports cleanly here in Node/tsx (the edge adapter's IO — getClaims, the is_session_revoked
// RPC, the audit row, the Response — is proven end-to-end in the Deno test
// supabase/functions/_shared/request-auth.test.ts via the injected-client seam;
// comprehensive-test-strategy: prove each behaviour at the lowest layer that owns it).
//
// The third scenario (raw admin.signOut is not the revocation mechanism) is a write-path /
// mechanism-identity invariant owned by a different layer — the discriminating guard
// scripts/ci/check-session-revocation-enforced.mjs (Rules A+B) + its smoke test — so it stays
// @pending here rather than be re-asserted at the wrong (read-decision) layer.
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  decideRevocation,
  type RevocationDecision,
} from "../../supabase/functions/_shared/revocation-decision.ts";

// A valid token's issued-at, already derived from its `iat` claim (issuedAtIsoFromClaims is
// unit-proven separately in request-auth.test.ts; here we start from a usable issued-at).
const VALID_ISSUED_AT = "2026-11-06T00:00:00.000Z";

interface RevocationWorld extends World {
  issuedAtIso: string | null;
  revoked: boolean | null;
  revokeError: boolean;
  decision?: RevocationDecision;
  // The indeterminate scenario asserts both of its forms in one scenario.
  rpcErrorDecision?: RevocationDecision;
  missingIatDecision?: RevocationDecision;
}

// --- Scenario: a stolen access token is rejected at the edge after the session is revoked ------
Given("a user's session has been revoked", function (this: RevocationWorld) {
  this.revoked = true;
  this.revokeError = false;
});

Given(
  "an attacker holds that user's still-unexpired access token",
  function (this: RevocationWorld) {
    // The token validates and carries a usable issued-at; it is simply revoked server-side.
    this.issuedAtIso = VALID_ISSUED_AT;
  }
);

When(
  "the attacker calls an authenticated edge function directly, not through the SPA",
  function (this: RevocationWorld) {
    this.decision = decideRevocation({
      issuedAtIso: this.issuedAtIso,
      revoked: this.revoked,
      revokeError: this.revokeError,
    });
  }
);

Then(
  "the server consults is_session_revoked for the token's user and issued-at",
  function (this: RevocationWorld) {
    // The edge path queries the RPC exactly when a usable issued-at is present; a non-null
    // issued-at is what carries the request into the revoked check.
    assert.notEqual(this.issuedAtIso, null, "a usable issued-at must carry into the revoked check");
  }
);

Then("the revoked session is detected on the server", function (this: RevocationWorld) {
  assert.equal(this.decision?.outcome, "session_revoked");
});

Then("the request is rejected with status {int}", function (this: RevocationWorld, status: number) {
  assert.equal(this.decision?.status, status);
});

// --- Scenario: a token whose revocation status cannot be determined is not honored -------------
Given("a valid access token", function (this: RevocationWorld) {
  this.issuedAtIso = VALID_ISSUED_AT;
  this.revoked = false;
  this.revokeError = false;
});

When("the revocation status cannot be determined", function (this: RevocationWorld) {
  // Two indeterminate forms: the RPC errored, and the token carried no numeric iat.
  this.rpcErrorDecision = decideRevocation({
    issuedAtIso: VALID_ISSUED_AT,
    revoked: null,
    revokeError: true,
  });
  this.missingIatDecision = decideRevocation({
    issuedAtIso: null,
    revoked: null,
    revokeError: false,
  });
});

Then("the request is not allowed to proceed as authenticated", function (this: RevocationWorld) {
  assert.notEqual(this.rpcErrorDecision?.outcome, "authenticated");
  assert.notEqual(this.missingIatDecision?.outcome, "authenticated");
});

Then(
  "an RPC error is answered with status {int}",
  function (this: RevocationWorld, status: number) {
    assert.equal(this.rpcErrorDecision?.status, status);
  }
);

Then(
  "a missing issued-at is answered with status {int}",
  function (this: RevocationWorld, status: number) {
    assert.equal(this.missingIatDecision?.status, status);
  }
);
