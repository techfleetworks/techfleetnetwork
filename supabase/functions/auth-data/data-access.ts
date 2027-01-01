/**
 * data-access — the Deno-clean edge mirror of the BFF data-proxy authorization kernel
 * (src/features/auth-rebuild/domain/data-access/**), for the self-contained `auth-data` edge function
 * (ADR 20261214-auth-rebuild-bff-data-proxy, realized in PR 05b-ii; ADR 20261207 edge isolation).
 *
 * The domain originals are the SOURCE OF TRUTH; this copy is proven IDENTICAL in behaviour by the parity
 * test (src/features/auth-rebuild/data-source/__tests__/data-access-edge-parity.test.ts), which imports both
 * and asserts verdict-for-verdict equality across a battery, so a drift reds CI. Pure: no I/O, no
 * request/response, reaches Supabase in no way. `Result` + `SessionAudience` come from the shared session
 * mirror, so there is ONE edge copy of each, not a third.
 */
import {
  ok,
  err,
  isErr,
  type Result,
  type SessionAudience,
} from "../_shared/session/session-domain.ts";

// --- request contract (mirror of domain/data-access/data-operation.ts) ------------------------------
/** The closed set of data-plane verbs the proxy authorizes (B1 spec: "every data read and write"). */
export const DATA_ACTIONS = ["read", "write"] as const;
export type DataAction = (typeof DATA_ACTIONS)[number];
const ACTION_SET: ReadonlySet<string> = new Set(DATA_ACTIONS);

/** A well-formed data-plane operation: a non-empty resource name and a closed-set action. */
export interface DataOperation {
  resource: string;
  action: DataAction;
}

/**
 * Parse an untrusted body into a `DataOperation`, or refuse it `malformed_operation`. Fail-closed: a
 * non-object, a missing/empty resource, or an action outside `DATA_ACTIONS` all refuse — nothing is coerced.
 */
export function parseDataOperation(raw: unknown): Result<DataOperation, "malformed_operation"> {
  if (raw === null || typeof raw !== "object") return err("malformed_operation");
  const candidate = raw as Record<string, unknown>;
  const resource = candidate.resource;
  const action = candidate.action;
  if (typeof resource !== "string" || resource.length === 0) return err("malformed_operation");
  if (typeof action !== "string" || !ACTION_SET.has(action)) return err("malformed_operation");
  return ok({ resource, action: action as DataAction });
}

// --- refusal vocabulary (mirror of domain/data-access/data-access-reason.ts) ------------------------
export const DATA_ACCESS_REFUSAL_REASONS = ["not_authorized", "malformed_operation"] as const;
export type DataAccessRefusalReason = (typeof DATA_ACCESS_REFUSAL_REASONS)[number];
const REFUSAL_SET: ReadonlySet<string> = new Set(DATA_ACCESS_REFUSAL_REASONS);

/** True when `value` is one of the closed data-access refusal reasons. */
export function isDataAccessRefusalReason(value: unknown): value is DataAccessRefusalReason {
  return typeof value === "string" && REFUSAL_SET.has(value);
}

// --- authorization kernel (mirror of domain/data-access/authorize-data-access.ts) -------------------
/** The authenticated principal the proxy authorizes FOR — subject + audience only, never a credential. */
export interface AuthorizedPrincipal {
  userId: string;
  audience: SessionAudience;
}

/** One grant: which audiences may perform `action` on `resource`. */
export interface DataAccessGrant {
  resource: string;
  action: DataAction;
  audiences: readonly SessionAudience[];
}

/** The data-access policy — a closed allowlist. Absent a matching grant, every operation is refused. */
export type DataAccessPolicy = readonly DataAccessGrant[];

/** The positive decision: subject + the authorized operation only (no audience/internal assertion echoed). */
export interface DataAccessDecision {
  userId: string;
  resource: string;
  action: DataAction;
}

/**
 * Authorize a WELL-FORMED operation against the policy. Deny-by-default: a grant must explicitly name this
 * `resource` and `action` AND include this principal's `audience`. No grant → `not_authorized` (no oracle).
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
 * The decision kernel end to end: parse the untrusted operation (refuse `malformed_operation` before any
 * policy runs), then authorize it. A valid principal with no matching grant is still refused — a valid
 * proof is not permission (Identity Propagation control 4).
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
 * The production data-access policy. EMPTY on purpose (fail-closed): until the per-resource grants land in
 * later, CODEOWNERS-reviewed slices (each mapping to the live RLS rules), the proxy authorizes NOTHING.
 * Frozen so no consumer can mutate the shipped allowlist at runtime.
 */
export const DATA_ACCESS_POLICY: DataAccessPolicy = Object.freeze([]);

// --- cutover flag key (mirror of domain/cutover-flags.ts AUTH_CUTOVER_FLAGS.data) --------------------
/**
 * The ONE flag that gates the whole auth-data endpoint inert until the cutover flips it on. A literal here
 * (the edge cannot import src/, ADR 20261207), pinned to the domain value by the parity test so it can
 * never drift from AUTH_CUTOVER_FLAGS.data.
 */
export const AUTH_DATA_FLAG_KEY = "auth_data";
