/**
 * google-decider — the PURE decision logic of the Google sign-up path (Feature 2.3 + the Google-path safety
 * checks of Feature 2.4; ADR 20261213-auth-rebuild-signup-google). Two pure legs over the OUTCOMES of the
 * server-side OAuth ports, taken at an injected server time `now`:
 *
 *   decideGoogleReturn        — the OAuth RETURN leg (D-46, server-side PKCE). The browser never trades the
 *                               code; the orchestrator resolves the state/single-use/PKCE-verifier checks and
 *                               the code exchange to OUTCOMES, and this decides: refuse (CSRF / expired / stolen
 *                               code / unverified email), send a NEW member to the joining questions with NO
 *                               session (D-18/NEW-SEC-5), or sign an existing member in. Freshness (0474/0475)
 *                               is computed here from `now`, so the boundary is proven deterministically.
 *   decideGoogleFinishJoining — the joining-questions submission. Runs the SAME safety checks as email sign-up
 *                               (Task 3, D-18) by REUSING the shared predicates (requiredConsentMet,
 *                               stripPrivilegedFields) and the email flow's messages/events — not a second copy.
 *                               No member session exists until these pass (0134); role is ALWAYS member (D-45).
 *
 * WHY TWO LEGS. The return page cannot make an account (NEW-SEC-5): a new Google member must answer the
 * joining questions and pass the server safety checks first. So the return leg issues NO session for a new
 * member (outcome `start_joining`); only decideGoogleFinishJoining creates the account and starts the session.
 *
 * SCOPE BOUNDARY (ADR). This decides the Google SIGN-UP command and its CSRF/OAuth defenses. The PKCE verifier
 * storage, the state⇄browser binding, the single-use enforcement, and the redirect_uri allow-list are RESOLVED
 * by the realization slice (the edge function + session store, D-43/D-46) and handed to this decider as the
 * `returnGuard` outcome; the browser-side code-strip + no-referrer (1000) is the React return page. Identity
 * LINKING of an existing confirmed account (login) is the Google LOGIN flow (Epic 3), not this command.
 *
 * Layer: domain — pure values, no throw across a boundary, no I/O, no request/response. Alias-free relative
 * imports keep it loadable by the cucumber step-def runner.
 */
import { OAUTH_ATTEMPT_LIFETIME_MS } from "../settings/auth-settings.registry";
import { requiredConsentMet, stripPrivilegedFields, type SignupConsent } from "./signup-rules";
import type { AgeOutcome, CaptchaOutcome, ResolvedSanctions } from "./signup-decider";
import type { CauseTag, ReasonCode } from "../reason-codes/reason-codes.schema";
import { GOOGLE_MESSAGE_REASON, type GoogleEvent, type GooglePathMessage } from "./google-messages";
import { SIGNUP_MESSAGE_REASON } from "./signup-messages";

// ===================  The OAuth RETURN leg  =========================================================

/**
 * The server-resolved state/single-use/PKCE-verifier check (D-46), as the orchestrator hands it to the
 * decider. `ok` means the return matched the browser that started it, the code is unused, and a matching
 * PKCE verifier was found server-side. The failing values map one-to-one to the CSRF/OAuth refusals.
 */
export type ReturnGuard =
  | "ok"
  | "state_mismatch" // the state did not match the starting browser (foreign/changed/missing) — 0126/0279/0471/0472
  | "code_used" // the code/return link was already consumed (single-use) — 0127/0179/0473
  | "verifier_missing"; // the code was traded from a device with no matching PKCE verifier — 0471/0999

/** The Google provider's error parameter on the return, when present (1004); `null` when a code came back. */
export type ProviderError = "access_denied" | "server_error" | "invalid_scope" | null;

/** The code→token exchange with the identity engine (read only when the guard is ok). */
export type ExchangeOutcome = "ok" | "error";

/** The identity resolution against the returned Google email (D-12) — read only after a verified email. */
export type GoogleResolution =
  | "new" // no account uses this Google identity or email — a NEW member (0103)
  | "existing_unfinished" // a prior Google start that never finished the joining questions — show them again (0172)
  | "existing_confirmed"; // a confirmed member signing in with Google — login (0996/0282 winner)

export interface GoogleReturnInput {
  /** Whether Google returned an authorization code at all (false on a provider error or an empty return). */
  hasCode: boolean;
  /** Google's error parameter, or `null` when a code came back. */
  providerError: ProviderError;
}

export interface GoogleReturnContext {
  returnGuard: ReturnGuard;
  /** When the sign-in attempt was started (server-stamped); freshness is computed here against `now`. */
  attemptStartedAt: number;
  /** The code→token exchange outcome (read only when guard ok, has code, no provider error). */
  exchange: ExchangeOutcome;
  /** Whether Google shared an email at all (0138) and whether Google verified it (0125). */
  identity: { hasEmail: boolean; emailVerified: boolean };
  /** The D-12 identity resolution for the returned email (read only after a verified email). */
  resolution: GoogleResolution;
  now: number;
  requestId: string;
}

export interface GoogleReturnDecision {
  outcome: "refused" | "start_joining" | "signed_in";
  message: GooglePathMessage | null;
  /** The one canonical activity event for this decision (D-65), or null on a non-terminal start_joining. */
  event: GoogleEvent | null;
  reason: { reasonCode: ReasonCode; cause: CauseTag } | null;
  /** A device-bound session is issued ONLY for an existing member sign-in; NEVER for a new member (0134). */
  sessionStarted: boolean;
  requestId: string;
}

function refuse(
  message: GooglePathMessage,
  event: GoogleEvent,
  requestId: string
): GoogleReturnDecision {
  return {
    outcome: "refused",
    message,
    event,
    reason: googleReason(message),
    sessionStarted: false,
    requestId,
  };
}

function googleReason(
  message: GooglePathMessage
): { reasonCode: ReasonCode; cause: CauseTag } | null {
  return message in GOOGLE_MESSAGE_REASON
    ? GOOGLE_MESSAGE_REASON[message as keyof typeof GOOGLE_MESSAGE_REASON]
    : SIGNUP_MESSAGE_REASON[message as keyof typeof SIGNUP_MESSAGE_REASON];
}

/**
 * Decide the OAuth return. Security-first, first-fail returns — the order mirrors the "Attack Google Sign In"
 * and CSRF flow charts: an empty/error return and a stale or foreign attempt are refused BEFORE any code is
 * traded, an exchange failure before any identity is read, and an unverified/absent email before any account
 * decision. A valid new member is sent to the joining questions with NO session (the account is made later).
 */
export function decideGoogleReturn(
  input: GoogleReturnInput,
  ctx: GoogleReturnContext
): GoogleReturnDecision {
  const rid = ctx.requestId;

  // 1. An empty return — neither a code nor an error — is refused without touching the identity engine (1005).
  if (!input.hasCode && input.providerError === null) {
    return refuse("M-LINK-INVALID", "oauth_return_empty", rid);
  }

  // 2. A provider error: the member cancelled (access_denied) or Google failed (server_error/invalid_scope) (1004).
  if (input.providerError === "access_denied")
    return refuse("M-GOOGLE-CANCEL", "google_canceled", rid);
  if (input.providerError !== null) return refuse("M-GOOGLE-ERROR", "google_error", rid);

  // 3. The attempt must still be fresh — proven here from `now`, not trusted from the link (0474/0475).
  if (ctx.now - ctx.attemptStartedAt > OAUTH_ATTEMPT_LIFETIME_MS) {
    return refuse("M-LINK-INVALID", "oauth_attempt_expired", rid);
  }

  // 4. The state/single-use/PKCE-verifier checks (server-side, D-46): any failure is a CSRF/OAuth refusal.
  switch (ctx.returnGuard) {
    case "state_mismatch":
      return refuse("M-LINK-INVALID", "oauth_state_mismatch", rid); // 0126/0279/0471/0472
    case "code_used":
      return refuse("M-LINK-INVALID", "oauth_code_used", rid); // 0127/0179/0473
    case "verifier_missing":
      return refuse("M-LINK-INVALID", "oauth_verifier_missing", rid); // 0471/0999
    case "ok":
      break;
  }

  // 5. Only now is the code traded (server-side, D-46). An exchange error is reported, no identity read (0116/0477).
  if (ctx.exchange === "error") return refuse("M-GOOGLE-ERROR", "oauth_exchange_failed", rid);

  // 6. Google must have shared a VERIFIED email, or no account can be made (0138/0125).
  if (!ctx.identity.hasEmail) return refuse("M-GOOGLE-ERROR", "google_no_email", rid);
  if (!ctx.identity.emailVerified) return refuse("M-GOOGLE-ERROR", "google_email_unverified", rid);

  // 7. Identity resolution (D-12). An existing confirmed member signs in; a new or unfinished member is sent
  //    to the joining questions with NO session — the account and session are made only at finish (NEW-SEC-5).
  if (ctx.resolution === "existing_confirmed") {
    return {
      outcome: "signed_in",
      message: null,
      event: "google_signin_succeeded",
      reason: null,
      sessionStarted: true,
      requestId: rid,
    };
  }
  return {
    outcome: "start_joining",
    message: null,
    event: null,
    reason: null,
    sessionStarted: false,
    requestId: rid,
  };
}

// ===================  The joining-questions FINISH leg  =============================================

/**
 * The only fields the Google joining-questions command accepts from the client (deny-by-default, like the
 * email flow's ALLOWED_SIGNUP_FIELDS). The Google identity (email, name) comes from the server-side exchange,
 * NEVER the request body — so the request carries only the consent answers and the person-check token. Any
 * other key (role, is_admin) is an injected extra, dropped and never read (0131/0662).
 */
export const ALLOWED_GOOGLE_JOIN_FIELDS = Object.freeze([
  "consent",
  "safetyAnswers",
  "captchaToken",
] as const);

export interface GoogleFinishInput {
  consent: SignupConsent;
  /** Whether the request carried the safety-check answers the joining screen collects (0129 bypass). */
  safetyAnswersPresent: boolean;
  /** Every top-level key the request carried — used to drop privileged extras, never to read their value. */
  rawFieldKeys: readonly string[];
}

export interface GoogleFinishContext {
  /** The verified human-check outcome for the joining screen (0103 "I complete the person check"). */
  captcha: CaptchaOutcome;
  /** The sanctions screen, flattened and fail-closed (only `clear` passes) — D-58. */
  sanctions: ResolvedSanctions;
  /** The 18+ age attestation (0120); `under`/`unknown` fail closed — D-57. */
  age: AgeOutcome;
  /** Whether the safety-check service answered at all; `error` fails closed with M-SERVER-ERROR (0118). */
  safetyService: "ok" | "error";
  now: number;
  noticeVersion: string;
  requestId: string;
}

export interface GoogleFinishActions {
  createAccount: boolean;
  recordConsent: boolean;
  subscribeMarketing: boolean;
  startSession: boolean;
}

export interface GoogleFinishDecision {
  outcome: "created" | "refused";
  message: GooglePathMessage | null;
  events: GoogleEvent[];
  reason: { reasonCode: ReasonCode; cause: CauseTag } | null;
  /** Always "member" on create — Google data can never set a role (D-45; 0131/0662). */
  roleGranted: "member" | null;
  /** A device-bound session starts ONLY on a clean create, never before the checks pass (0134). */
  startSession: boolean;
  /** True when a privileged field (role) was present and dropped (0131/0661-style). */
  injectedFieldDropped: boolean;
  actions: GoogleFinishActions;
}

const NO_FINISH_ACTIONS: GoogleFinishActions = Object.freeze({
  createAccount: false,
  recordConsent: false,
  subscribeMarketing: false,
  startSession: false,
});

function refuseFinish(
  message: GooglePathMessage,
  events: GoogleEvent[],
  injectedFieldDropped: boolean
): GoogleFinishDecision {
  return {
    outcome: "refused",
    message,
    events,
    reason: googleReason(message),
    roleGranted: null,
    startSession: false,
    injectedFieldDropped,
    actions: NO_FINISH_ACTIONS,
  };
}

/**
 * Decide the joining-questions submission for a NEW Google member. Reuses the email flow's safety predicates
 * and gate ORDER (Task 3, D-18 — the same checks on every path): strip privileged fields → bypass guard →
 * required consent → person check → safety service → sanctions/age fail-closed → create. The account and the
 * device-bound session are made ONLY on a clean pass (0134); role is ALWAYS member (D-45).
 */
export function decideGoogleFinishJoining(
  input: GoogleFinishInput,
  ctx: GoogleFinishContext
): GoogleFinishDecision {
  // 0. Drop any privileged field (role/is_admin). Recorded, never a refusal by itself; role stays member (0131/0662).
  const { injectedFieldPresent } = stripPrivilegedFields(
    input.rawFieldKeys,
    ALLOWED_GOOGLE_JOIN_FIELDS
  );
  const strippedEvents: GoogleEvent[] = injectedFieldPresent ? ["unexpected_field"] : [];

  // 1. A script that skips the joining questions carries no safety answers — no account, no session (0129).
  if (!input.safetyAnswersPresent) {
    return refuseFinish(
      "M-LINK-INVALID",
      [...strippedEvents, "checks_missing"],
      injectedFieldPresent
    );
  }

  // 2. Both required consents (18+ attestation AND privacy/terms) must be ticked, or no account (0124).
  if (!requiredConsentMet(input.consent)) {
    return refuseFinish("M-CONSENT-NEEDED", strippedEvents, injectedFieldPresent);
  }

  // 3. The person check must be solved (0103 "I complete the person check").
  if (ctx.captcha !== "solved") {
    return refuseFinish("M-CAPTCHA", strippedEvents, injectedFieldPresent);
  }

  // 4. The safety-check service must answer; an error fails closed with no account or session (0118).
  if (ctx.safetyService === "error") {
    return refuseFinish(
      "M-SERVER-ERROR",
      [...strippedEvents, "safety_check_error"],
      injectedFieldPresent
    );
  }

  // 5. Sanctions and age fail CLOSED — only `clear` + `ok` pass (D-57/D-58; 0123/0120/0180).
  if (ctx.sanctions !== "clear" || ctx.age !== "ok") {
    return refuseFinish(
      "M-SAFETY-BLOCK",
      [...strippedEvents, "safety_block"],
      injectedFieldPresent
    );
  }

  // 6. Clean pass: create the account + consent atomically, optionally subscribe marketing, start the session.
  const events: GoogleEvent[] = [
    ...strippedEvents,
    "account_created",
    "consent_recorded",
    ...(input.consent.marketing ? (["marketing_opt_in_recorded"] as GoogleEvent[]) : []),
    "session_started",
    "signup_google_completed",
  ];
  return {
    outcome: "created",
    message: null,
    events,
    reason: null,
    roleGranted: "member",
    startSession: true,
    injectedFieldDropped: injectedFieldPresent,
    actions: {
      createAccount: true,
      recordConsent: true,
      subscribeMarketing: input.consent.marketing,
      startSession: true,
    },
  };
}
