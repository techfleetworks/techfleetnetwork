/**
 * data-access-reason — the closed vocabulary for why the BFF refuses a data-plane operation
 * (ADR 20261118-auth-data-access-bff-dpop / 20261214-auth-rebuild-bff-data-proxy).
 *
 * These are SECURITY-EVENT reasons for the data proxy, the exact sibling of the session plane's
 * `domain/session/session-reason.ts`. Like those, they are DELIBERATELY SEPARATE from the Feature 1.9
 * member-facing reason codes (`domain/reason-codes/`), which are an owner-governed, CODEOWNERS-reviewed
 * vocabulary of login/account failures the member reads. An authorization denial on a data call is not a
 * message a member acts on — the client simply cannot reach that data — so these reasons feed the audit
 * event and the BFF's typed refusal, and must NOT be smuggled into the member-facing closed list (which is
 * why this is a plain `as const` list, not a second `z.enum` of reason codes).
 *
 * Layer: domain — pure values, no I/O, no framework, no request/response.
 */

export const DATA_ACCESS_REFUSAL_REASONS = [
  // The principal is authenticated (a valid session + proof reached here), but NO policy grant allows this
  // (audience, resource, action). Deny-by-default — a valid proof is not permission (Identity Propagation
  // control 4). This single reason covers an absent grant, a wrong-action grant, and a wrong-audience grant:
  // the client is told only "not authorized", never which grant was missing (no authorization oracle).
  "not_authorized",
  // The requested operation did not parse: an empty/missing resource, or an action outside the closed set.
  // Refused BEFORE any policy is consulted, so a malformed request can never reach the authorization match.
  "malformed_operation",
] as const;

export type DataAccessRefusalReason = (typeof DATA_ACCESS_REFUSAL_REASONS)[number];

const REFUSAL_SET: ReadonlySet<string> = new Set(DATA_ACCESS_REFUSAL_REASONS);

/** True when `value` is one of the closed data-access refusal reasons. */
export function isDataAccessRefusalReason(value: unknown): value is DataAccessRefusalReason {
  return typeof value === "string" && REFUSAL_SET.has(value);
}
