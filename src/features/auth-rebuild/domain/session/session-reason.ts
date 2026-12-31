/**
 * session-reason — the closed vocabulary for why the BFF refuses a session-bound request
 * (ADR 20261118-auth-data-access-bff-dpop / 20261211-auth-rebuild-session-store).
 *
 * These are SECURITY-EVENT reasons, NOT member-facing failure messages. They are deliberately a
 * SEPARATE list from the Feature 1.9 member-facing reason codes (`domain/reason-codes/`), which are an
 * owner-governed, CODEOWNERS-reviewed vocabulary of login/account failures the member reads. A DPoP
 * mismatch or a replayed proof is not a message a member acts on — the client re-authenticates — so
 * these reasons feed the audit event (`auth_activity_log.reason_code`, a free-text column) and the BFF's
 * typed refusal, and must NOT be smuggled into the member-facing closed list.
 *
 * Layer: domain — pure values, no I/O, no framework, no request/response.
 */

export const SESSION_REFUSAL_REASONS = [
  // --- DPoP proof refusals (RFC 9449) ---
  "dpop_key_mismatch", // the proof's key thumbprint does not equal the session's bound jkt (threat T1)
  "dpop_replay", // the proof's jti was already seen within its max age (replay)
  "dpop_nonce_required", // the proof omitted the current server nonce or used a stale one
  "dpop_invalid_proof", // signature/shape/alg/htm/htu/iat/typ failure (a malformed or forged proof)
  // --- session reference refusals ---
  "session_revoked", // the session was positively revoked (terminal → sign out)
  "session_expired", // past the idle or absolute deadline (terminal → re-authenticate)
  "session_unknown", // no such reference, or the presented secret does not match the stored hash
] as const;

export type SessionRefusalReason = (typeof SESSION_REFUSAL_REASONS)[number];

const REFUSAL_SET: ReadonlySet<string> = new Set(SESSION_REFUSAL_REASONS);

/** True when `value` is one of the closed refusal reasons. */
export function isSessionRefusalReason(value: unknown): value is SessionRefusalReason {
  return typeof value === "string" && REFUSAL_SET.has(value);
}
