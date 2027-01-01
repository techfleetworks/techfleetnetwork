// Pure, runtime-agnostic decision for server-side session-revocation enforcement
// (SEC-1 / RH1; ADR 20261106-server-side-session-revocation, ADR 20270101-auth-revocation-decision-bdd-executable).
//
// This module has NO Deno, npm:, or web imports on purpose, so the SAME decision is
// importable by BOTH the Deno edge helper (request-auth.ts `requireAuthenticatedRequest`)
// and the Node Cucumber step definitions (features/step_definitions/auth-session-revocation.steps.ts).
// The IO — reading the JWT claims, calling the `is_session_revoked` RPC, emitting the
// audit row, building the HTTP Response — stays in the edge adapter (request-auth.ts);
// only the verdict lives here, single-sourced, so the revoked/indeterminate/ok mapping
// cannot drift between the shipped path and its tests.
//
// Precedence mirrors the edge flow exactly:
//   1. No usable issued-at (`iat`)        -> 401, fail closed (unverifiable for revocation).
//   2. The revoked RPC could not complete -> 503, retryable (NOT a credential verdict that
//                                            forces a client sign-out — the June 2026 lockout class).
//   3. The session is revoked             -> 401.
//   4. Otherwise                          -> authenticated.

export interface RevocationSignals {
  /** issuedAtIsoFromClaims(claims): the token's own `iat` as ISO, or null when absent/non-numeric. */
  issuedAtIso: string | null;
  /** `is_session_revoked` RPC data: true = revoked, false = active, null = not consulted. */
  revoked: boolean | null;
  /** true when the `is_session_revoked` RPC returned an error (status could not be determined). */
  revokeError: boolean;
}

export type RevocationDecision =
  | { outcome: "authenticated" }
  | { outcome: "missing_iat"; status: 401; reason: "missing_iat" }
  | { outcome: "revocation_check_failed"; status: 503; reason: "revocation_check_failed" }
  | { outcome: "session_revoked"; status: 401; reason: "session_revoked" };

/**
 * Decide whether an authenticated edge request may proceed, given the revocation signals.
 * Fails closed: anything other than a determinate "not revoked" refuses the request.
 */
export function decideRevocation(signals: RevocationSignals): RevocationDecision {
  if (!signals.issuedAtIso) {
    // A validated JWT with no numeric `iat` is unverifiable for revocation — fail closed.
    return { outcome: "missing_iat", status: 401, reason: "missing_iat" };
  }
  if (signals.revokeError) {
    // Report (don't hide) and fail closed. 503 (not 401) is deliberate: a transient DB
    // error is retryable and must NOT read as a credential verdict that forces sign-out.
    return { outcome: "revocation_check_failed", status: 503, reason: "revocation_check_failed" };
  }
  if (signals.revoked === true) {
    return { outcome: "session_revoked", status: 401, reason: "session_revoked" };
  }
  return { outcome: "authenticated" };
}
