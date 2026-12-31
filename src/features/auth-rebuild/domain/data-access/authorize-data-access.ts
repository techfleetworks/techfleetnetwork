/**
 * authorize-data-access — the BFF data-proxy authorization kernel (ADR 20261214-auth-rebuild-bff-data-proxy
 * / 20261118-auth-data-access-bff-dpop). The SECOND half of the B1 + DPoP Spec's "the BFF validates the
 * reference and the proof, authorizes the specific action and resource itself": this is the "authorizes for
 * itself" step, and it is the encoding of Identity Propagation control 4 — **a valid proof is not permission**.
 *
 * The input is an ALREADY-AUTHENTICATED principal (the `{ userId, audience }` the verify command produced
 * after checking the reference and the device-bound DPoP proof). A valid session is REQUIRED to reach this
 * function, but it is NOT itself permission: the kernel denies by default and grants only when an explicit
 * policy entry allows this (audience, resource, action). So a stolen-but-valid session, or a member reaching
 * for an admin-only resource, is refused HERE, not by the authentication upstream.
 *
 * Deny-by-default is the structural control. `DATA_ACCESS_POLICY` ships EMPTY (fail-closed: every operation
 * is refused) until the per-resource grants land in later slices, each mapping to the live RLS rules and each
 * a CODEOWNERS-reviewed change. This slice (05b-i) establishes the kernel + the default-deny; it deliberately
 * does NOT enumerate the 334 resources (that would be guessing the taxonomy, not building the mechanism).
 *
 * This kernel makes NO decision from the request/response, performs NO I/O, and reaches Supabase in no way —
 * the live data-reach through the narrow Postgres role (D-4) is the P1-gated realization slice (05b-ii/05c),
 * blocked on owner-provisioned infrastructure, not on this code.
 *
 * Layer: domain — pure values, no I/O, no framework. Imports only `Result`, the operation contract, the
 * refusal vocabulary, and the `SessionAudience` TYPE (erased at compile time — no runtime coupling).
 */
import { err, ok, isErr, type Result } from "../result";
import type { SessionAudience } from "../session/session-lifetime";
import { parseDataOperation, type DataAction, type DataOperation } from "./data-operation";
import type { DataAccessRefusalReason } from "./data-access-reason";

/**
 * The authenticated principal the BFF authorizes FOR. It carries only what authorization needs — the subject
 * and its audience — and crucially NOT the session reference, the proof, or any credential: a valid proof has
 * already been spent upstream and does not travel into the decision (control 4).
 */
export interface AuthorizedPrincipal {
  userId: string;
  audience: SessionAudience;
}

/** One grant in the data-access policy: which audiences may perform `action` on `resource`. */
export interface DataAccessGrant {
  resource: string;
  action: DataAction;
  audiences: readonly SessionAudience[];
}

/** The data-access policy — a closed allowlist. Absent a matching grant, every operation is refused. */
export type DataAccessPolicy = readonly DataAccessGrant[];

/**
 * The positive decision: this principal may perform exactly this operation. It carries ONLY the subject and
 * the authorized operation — never the audience or any internal assertion — so an internal identity cannot
 * leak back to the client through the decision (B1 spec threat T6 / Identity Propagation control 9).
 */
export interface DataAccessDecision {
  userId: string;
  resource: string;
  action: DataAction;
}

/**
 * Authorize a WELL-FORMED operation against the policy. Deny-by-default: a grant must explicitly name this
 * `resource` and `action` AND include this principal's `audience`. No grant → `not_authorized` (the client is
 * never told which grant was missing — no authorization oracle). This is the pure match; callers that start
 * from an untrusted body use `decideDataAccess`, which parses first.
 */
export function authorizeDataOperation(
  principal: AuthorizedPrincipal,
  operation: DataOperation,
  policy: DataAccessPolicy
): Result<DataAccessDecision, DataAccessRefusalReason> {
  const granted = policy.some(
    (grant) =>
      grant.resource === operation.resource &&
      grant.action === operation.action &&
      grant.audiences.includes(principal.audience)
  );
  if (!granted) return err("not_authorized");
  return ok({ userId: principal.userId, resource: operation.resource, action: operation.action });
}

/**
 * The BFF data-proxy decision kernel end to end: validate the untrusted request into a `DataOperation`
 * (refuse `malformed_operation` before any policy is consulted), then authorize it against the policy. This
 * is the one entry the edge realization (05b-ii) will call per proxied data call, after the session + proof
 * have been verified. A valid principal with no matching grant is still refused — a valid proof is not
 * permission.
 */
export function decideDataAccess(
  principal: AuthorizedPrincipal,
  rawOperation: unknown,
  policy: DataAccessPolicy
): Result<DataAccessDecision, DataAccessRefusalReason> {
  const parsed = parseDataOperation(rawOperation);
  if (isErr(parsed)) return err(parsed.error);
  return authorizeDataOperation(principal, parsed.value, policy);
}

/**
 * The production data-access policy. EMPTY on purpose (fail-closed): until the per-resource grants land in a
 * later, CODEOWNERS-reviewed slice (each mapping to the live RLS rules), the proxy authorizes NOTHING. An
 * empty policy is the only honest default for an inert slice whose live data-reach is still P1-gated — it can
 * never over-grant. Frozen so no consumer can mutate the shipped allowlist at runtime.
 */
export const DATA_ACCESS_POLICY: DataAccessPolicy = Object.freeze([]);
