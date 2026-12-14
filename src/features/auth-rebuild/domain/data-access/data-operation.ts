/**
 * data-operation — the BFF data-proxy request contract: the one shape a proxied data call is reduced to
 * before any authorization runs (ADR 20261214-auth-rebuild-bff-data-proxy / 20261118-auth-data-access-bff-dpop).
 *
 * The B1 + DPoP Spec routes "every data read and write" through the BFF, which "authorizes the specific
 * action and resource itself". This module owns the FIRST half of that sentence — turning an untrusted
 * request into a typed `{ resource, action }` or refusing it — so the authorization kernel
 * (`authorize-data-access.ts`) only ever sees a well-formed operation. Parsing-then-authorizing (never the
 * reverse) means a malformed request is refused before the policy is consulted.
 *
 * `action` is a CLOSED set in the spec's own words ("read and write"); a finer CRUD split, if ever needed,
 * is a reviewed extension of this list, never an open string. Encoding the mechanism here does NOT enumerate
 * the resources (the 334 RLS-governed tables) — that policy lives in `DATA_ACCESS_POLICY` and grows per
 * resource in later slices; this contract only fixes the request SHAPE.
 *
 * Layer: domain — pure values, no I/O, no framework, no request/response (no `zod` so the edge mirror that
 * lands with the realization slice can copy it under `DENO_NO_PACKAGE_JSON=1`, ADR 20261207).
 */
import { err, ok, type Result } from "../result";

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
 * Parse an untrusted request body into a `DataOperation`, or refuse it as `malformed_operation`. Fail-closed:
 * a non-object, a missing/empty resource, or an action outside `DATA_ACTIONS` all refuse — nothing is coerced
 * or defaulted, so an ambiguous request never becomes a silently-narrowed valid one.
 */
export function parseDataOperation(raw: unknown): Result<DataOperation, "malformed_operation"> {
  if (raw === null || typeof raw !== "object") return err("malformed_operation");
  const candidate = raw as Record<string, unknown>;
  const { resource, action } = candidate;
  if (typeof resource !== "string" || resource.length === 0) return err("malformed_operation");
  if (typeof action !== "string" || !ACTION_SET.has(action)) return err("malformed_operation");
  return ok({ resource, action: action as DataAction });
}
