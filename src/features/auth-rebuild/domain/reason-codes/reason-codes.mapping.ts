/**
 * Legacy → reason-code mapping (TR-7 / TAC-6, D-41).
 *
 * The one closed list (`reason-codes.registry.ts`) replaces the old scattered lists: the 19-code
 * identity-engine list (`src/features/auth/domain/auth-codes.ts`) and the 18-code auth-broker list
 * (`supabase/functions/auth-broker/schemas.ts`). The broker 18 is a subset of the domain 19, and
 * the rebuild's `REASON_CODES` IS that 19-code superset, so a recognized legacy code maps to the
 * same-named reason code. The value this adds is the SAFE DEFAULT: any string that is not on the
 * closed list — an old code we dropped, a typo, a new upstream label — maps to `unexpected`, whose
 * cause is `system` (TR-2: unknown counts as our system, so a hidden failure can only make the
 * numbers look worse, never better).
 *
 * Feature 1.3 (a later PR) maps each raw identity-engine / GoTrue error into a code on this list;
 * this module is the one place that turns an arbitrary string into a guaranteed closed-list code.
 *
 * NOTE (strangler): the old `AUTH_ERROR_CODES` list stays frozen in `src/features/auth/**` until its
 * consumers are rebuilt. This mapping is the bridge; it does not edit or re-export the old list.
 */
import { REASON_CODES, reasonCodeSchema, type ReasonCode } from "./reason-codes.schema";

/** The closed set, for O(1) membership checks. Derived from the one list, not a second copy. */
const CLOSED_SET: ReadonlySet<string> = new Set(REASON_CODES);

/** The one safe default for anything off the closed list (cause `system`, TR-2). */
export const UNKNOWN_REASON_CODE: ReasonCode = "unexpected";

/**
 * Map an arbitrary string (an old code, an upstream label, or anything unrecognized) to a code
 * GUARANTEED to be on the closed list. A recognized code passes through; everything else — including
 * `null`/`undefined`/empty — becomes `unexpected` (our system).
 *
 * This never throws: its whole job is to make an untrusted label safe, so it returns the safe
 * default rather than failing.
 */
export function toReasonCode(input: string | null | undefined): ReasonCode {
  if (typeof input !== "string") return UNKNOWN_REASON_CODE;
  const trimmed = input.trim();
  // `reasonCodeSchema` is the authoritative membership check; CLOSED_SET short-circuits the common
  // path. Both agree because both derive from REASON_CODES.
  if (CLOSED_SET.has(trimmed) && reasonCodeSchema.safeParse(trimmed).success) {
    return trimmed as ReasonCode;
  }
  return UNKNOWN_REASON_CODE;
}

/** True iff `input` is already a member of the closed list (no coercion). */
export function isReasonCode(input: unknown): input is ReasonCode {
  return typeof input === "string" && reasonCodeSchema.safeParse(input).success;
}
