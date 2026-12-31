/**
 * auth-activity.schema — the domain contract for one auth activity event (Feature 1.14).
 *
 * This is the SHAPE and the RULES, no I/O (ADR 20261106: domain owns rules/values, no framework,
 * no SDK). The data-source gateway (`data-source/auth-event-log.gateway.ts`) imports this and does
 * the I/O; keeping the contract here means it can be verified (unit + BDD) without the Supabase
 * client, and there is ONE owner of the event shape.
 *
 * NO RAW PII / NO SECRETS BY CONSTRUCTION: the contract is a fixed, `.strict()` set of typed fields —
 * there is no open bag for a secret to ride along. `email` is the only PII and is hashed server-side
 * (public._login_hash) and stripped by record_event; it is never stored raw. `reasonCode`/`cause`
 * are the closed-list types from Feature 1.9, so a consumer cannot emit an off-list code/tag.
 */
import { z } from "zod";
// Relative (not "@/") so the cucumber step-def loader can resolve it — the auth-rebuild domain files
// stay alias-free on purpose (see reason-codes/*), since BDD step defs import them directly.
import {
  reasonCodeSchema,
  causeTagSchema,
  type CauseTag,
  type ReasonCode,
} from "../reason-codes/reason-codes.schema";

// Field VALUES are identifier-like, never free prose — so a raw email or token cannot ride in a
// free-text field like `step`/`event`. Exported so the edge-parity test compares BOTH sides' source
// (the edge fn Deno-declares identical literals; kept in lockstep by
// src/test/smoke/auth-activity-edge-parity.smoke.test.ts).
export const AUTH_ACTIVITY_IDENT = /^[a-z0-9_.:-]{1,64}$/i;
export const AUTH_ACTIVITY_UPSTREAM = /^[A-Za-z0-9_.:+-]{1,128}$/;
const IDENT = AUTH_ACTIVITY_IDENT;
const UPSTREAM = AUTH_ACTIVITY_UPSTREAM;

/** The rebuild flows that may emit events (D-5 build order). Mirrors the edge fn allowlist. */
export const AUTH_ACTIVITY_FLOWS = [
  "sign_in",
  "sign_up",
  "password_reset_request",
  "password_reset_confirm",
  "sign_out",
  "session_refresh",
  "startup",
  "mfa",
  "email_confirmation",
] as const;
export type AuthActivityFlow = (typeof AUTH_ACTIVITY_FLOWS)[number];

export const AUTH_ACTIVITY_OUTCOMES = ["start", "success", "failure"] as const;
export type AuthActivityOutcome = (typeof AUTH_ACTIVITY_OUTCOMES)[number];

/**
 * One auth activity event, as a caller supplies it. A closed, typed shape: no open bag, so no secret
 * or un-vetted PII can leak. Camel-cased for callers; mapped to the snake_case wire body below.
 */
export interface AuthActivityEvent {
  flow: AuthActivityFlow;
  /** The event kind that drove the transition (e.g. "submitted", "rejected"). */
  event: string;
  outcome?: AuthActivityOutcome;
  step?: string;
  fromState?: string;
  toState?: string;
  reasonCode?: ReasonCode;
  cause?: CauseTag;
  /** The raw upstream (GoTrue/Supabase) code on failures — so we never scrape logs. */
  upstreamCode?: string;
  /** The email in play, hashed + stripped server-side. Optional; never stored raw. */
  email?: string;
  severity?: "info" | "warn" | "error";
}
// NOTE: there is deliberately no `actorId` — the row's actor is derived server-side from the
// VERIFIED Authorization JWT at the edge, never supplied by the client (a verify_jwt=false endpoint
// must not let a caller attribute rows to any user).

/**
 * The wire body the edge fn validates, kept in lockstep with the edge fn's in-code allowlists.
 * `.strict()` means an unknown key is REJECTED — a secret-looking field cannot be smuggled through.
 * `invokeEdge(bodySchema)` rejects a malformed body before it leaves the browser, so a bad event
 * fails fast at the client, not silently at the DB.
 */
export const authActivityRequestSchema = z
  .object({
    flow: z.enum(AUTH_ACTIVITY_FLOWS),
    event: z.string().regex(IDENT),
    outcome: z.enum(AUTH_ACTIVITY_OUTCOMES).optional(),
    step: z.string().regex(IDENT).optional(),
    from_state: z.string().regex(IDENT).optional(),
    to_state: z.string().regex(IDENT).optional(),
    reason_code: reasonCodeSchema.optional(),
    cause: causeTagSchema.optional(),
    upstream_code: z.string().regex(UPSTREAM).optional(),
    email: z.string().max(320).optional(),
    severity: z.enum(["info", "warn", "error"]).optional(),
  })
  .strict();

export type AuthActivityRequest = z.infer<typeof authActivityRequestSchema>;

/**
 * Map a caller event to the wire body, dropping undefined keys so the body stays clean and `.strict()`
 * never sees an `undefined`-valued property. Pure (no I/O); the one place camel→snake happens.
 */
export function toAuthActivityRequest(e: AuthActivityEvent): AuthActivityRequest {
  return {
    flow: e.flow,
    event: e.event,
    ...(e.outcome !== undefined ? { outcome: e.outcome } : {}),
    ...(e.step !== undefined ? { step: e.step } : {}),
    ...(e.fromState !== undefined ? { from_state: e.fromState } : {}),
    ...(e.toState !== undefined ? { to_state: e.toState } : {}),
    ...(e.reasonCode !== undefined ? { reason_code: e.reasonCode } : {}),
    ...(e.cause !== undefined ? { cause: e.cause } : {}),
    ...(e.upstreamCode !== undefined ? { upstream_code: e.upstreamCode } : {}),
    ...(e.email !== undefined ? { email: e.email } : {}),
    ...(e.severity !== undefined ? { severity: e.severity } : {}),
  };
}
