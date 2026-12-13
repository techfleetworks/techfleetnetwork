/**
 * signup-decider — the PURE decision logic of the email sign-up command (Feature 2.1 + the server safety
 * checks of Feature 2.4; ADR 20261212-auth-rebuild-signup). ONE all-or-nothing decision (D-45) over the
 * submitted values and the OUTCOMES of the sign-up ports (captcha, sanctions, age, leaked-password,
 * identity engine, email sender), taken at an injected server time `now`.
 *
 * WHY A PURE DECIDER. The edge orchestrator (the realization slice) is a thin shell: it resolves each port
 * to an OUTCOME, calls decideSignup, then performs exactly the `actions` the decision returns (create,
 * record consent, send the email, compensate-delete, subscribe to marketing). Every rule — the security
 * gate ORDER, fail-closed on sanctions/age/leak, the D-30 one-neutral-answer for every account state, the
 * D-56 set-password-at-confirm on a repeat unconfirmed sign-up, the privileged-field strip — is proven here
 * at the vitest unit layer and re-run identically in the BDD steps. No wall clock, no I/O, no request/response.
 *
 * WHAT THIS LAYER PROVES vs WHAT THE INFRA ENFORCES. The decider is a pure function of ONE request against
 * the CURRENT account state for its email. True concurrency (two sign-ups for one email at the same instant,
 * a double submit) is serialized at the data layer by the email's UNIQUE key + a single-use captcha token
 * (see the Feature 2.1 migration / edge). The domain proves the SERIALIZED outcome: applying the decider in
 * sequence to the evolving account state yields "exactly one account", "the captcha token is spent once",
 * and "only the newest code works" — which is what a serialized transaction produces. The BDD concurrency
 * scenarios drive the decider that way and the step comments name the infra guarantee.
 *
 * SCOPE BOUNDARY (recorded in the ADR). This decides the SIGN-UP command. The confirm-screen display of
 * D-56 ("M-SET-NEW-PASSWORD", shown when the member types the code) is the confirm flow's enforcement of
 * the guarantee this command sets: `actions.setPasswordAtConfirm` + `actions.invalidatesEarlierPasswords`.
 * The Google sign-up path is PR 11. Login and reset behaviours (an attacker LOGGING IN or asking for a
 * RESET) are their own flows, not this command.
 *
 * Layer: domain — pure values, Result-shaped outcomes, no throw across a boundary. Alias-free relative
 * imports keep it loadable by the cucumber step-def runner.
 */
import { AUTH_SETTINGS } from "../settings/auth-settings.registry";
import type { AuthSettings } from "../settings/auth-settings.schema";
import {
  classifyEmail,
  checkPassword,
  normalizeEmail,
  requiredConsentMet,
  stripPrivilegedFields,
  type SignupConsent,
} from "./signup-rules";
import type { SignupEvent, SignupMessage } from "./signup-messages";

// ---- Account state the command decides against -----------------------------------------------------

/**
 * The state of the account that already uses this email, as the identity engine reports it. `none` = the
 * email is free. The confirmed variants drive the D-30 "one neutral answer, a per-state email" rule; the
 * exact providers never leak to the screen (the member always sees M-CHECK-EMAIL), only the EMAIL differs.
 */
export type AccountState =
  | "none" // no account uses this email — create one (AUTH-BDD-0034)
  | "unconfirmed" // an account exists but was never confirmed — repeat sign-up, D-56 (0158/0159/0625/0628)
  | "confirmed_password" // a confirmed password account (0144/0147/0161/0164)
  | "confirmed_google" // a confirmed Google-only account (0168/0178)
  | "confirmed_both" // a confirmed account with BOTH password and Google (0149)
  | "deleting"; // an account mid-deletion — treated like an occupied email (D-30)

// ---- Port outcomes the orchestrator resolves before calling the decider ----------------------------

/** The server-verified human-check outcome (D-8). Only `solved` proceeds; the rest refuse with M-CAPTCHA. */
export type CaptchaOutcome = "solved" | "missing" | "expired" | "refused" | "load_failed";
/**
 * The sanctions screen result, FLATTENED for the decider (D-57/D-58). `clear` is the ONLY pass;
 * `unavailable` fails closed like a `hit`. Distinct from the port's object-shaped `SanctionsOutcome`
 * (sanctions-screen.port.ts): the orchestrator resolves that port result down to this enum (one name
 * per concept, D-6 — the realization slice does the collapse, so an auto-import cannot grab the wrong one).
 */
export type ResolvedSanctions = "clear" | "hit" | "unavailable";
/** The 18+ age gate (D-57) — the required attestation box. `unknown` fails closed. */
export type AgeOutcome = "ok" | "under" | "unknown";
/** The leaked-password (k-anonymity) check (D-62). `unavailable` fails closed (D-31). */
export type LeakedOutcome = "clean" | "breached" | "unavailable";
/** The identity engine's account-creation outcome. Anything but `created` leaves no account. */
export type EngineOutcome = "created" | "error" | "timeout";
/** The synchronous confirmation-email send (D-73). Anything but `sent` compensates the new account. */
export type EmailSendOutcome = "sent" | "failed" | "timeout" | "budget";

/** The full input to one sign-up command (the only fields the client may set, plus the raw key list). */
export interface SignupInput {
  /** The raw email as typed (normalized inside the decider). */
  email: string;
  password: string;
  confirmPassword: string;
  consent: SignupConsent;
  /** Whether a human-check token was supplied at all (the token VALUE is verified by the captcha port). */
  captchaTokenPresent: boolean;
  /** Whether the request carried the safety-check answers the screen collects (0079 bypass detection). */
  safetyAnswersPresent: boolean;
  /** Every top-level key the request carried — used to drop privileged extras, never to read their value. */
  rawFieldKeys: readonly string[];
}

/** Everything the decider needs that is NOT the member's input: the account state + each port's outcome. */
export interface SignupContext {
  accountState: AccountState;
  /** The existing account's shape, for the repeat-sign-up email + invariants (undefined when state=none). */
  existing?: {
    hasPassword: boolean;
    hasGoogle: boolean;
    isAdmin: boolean;
  };
  captcha: CaptchaOutcome;
  sanctions: ResolvedSanctions;
  age: AgeOutcome;
  leaked: LeakedOutcome;
  /** The engine outcome, read only when the decider has decided to CREATE (state=none). */
  engine: EngineOutcome;
  /** The email-send outcome, read only after a successful create (D-73 synchronous send). */
  emailSend: EmailSendOutcome;
  now: number;
  /** The privacy-notice version stored with consent (from the ONE registry — D-81). */
  noticeVersion: string;
  /** The one correlation id threaded through every event of this request (D-65). */
  requestId: string;
}

// ---- The decision --------------------------------------------------------------------------------

/** Which pre-composed email (if any) the command sends. One descriptor per account state (D-30). */
export type SignupEmailKind =
  | "confirm_code" // a fresh confirmation CODE email (new or repeat-unconfirmed sign-up)
  | "already_confirmed_password" // "you already have an account" — Sign in + Reset password (0144/0147)
  | "already_has_google"; // "your account uses Google" — Continue with Google (+ Sign in if both) (0149/0168/0178)

/** A button a sent email may carry. The "already have an account" emails carry NO code (0156). */
export type SignupEmailButton =
  "confirm_my_email" | "sign_in" | "reset_password" | "continue_with_google";

/** The side effects the orchestrator must perform. A pure description — the decider performs none of them. */
export interface SignupActions {
  /** Create the (unconfirmed) account through the admin API — only ever true when state=none. */
  createAccount: boolean;
  /** Write the two required consents atomically with the account (D-18, same step as create — 0036). */
  recordConsent: boolean;
  /** Fire the optional EmailOctopus subscribe — true ONLY when the member ticked the marketing box. */
  subscribeMarketing: boolean;
  /** Send the per-state email (kind in `email`). */
  sendEmail: boolean;
  /** Delete the just-created account because a later required step failed (D-45 compensation). */
  compensateDelete: boolean;
  /** D-56: the member must set the password at confirmation (repeat sign-up to an unconfirmed email). */
  setPasswordAtConfirm: boolean;
  /** D-56: every password submitted before confirmation is void (closes pre-account-takeover). */
  invalidatesEarlierPasswords: boolean;
}

/** The closed-list KPI reason a refusal maps to, or null when a refusal has no honest fit (see messages). */
export interface SignupReason {
  reasonCode: import("../reason-codes/reason-codes.schema").ReasonCode;
  cause: import("../reason-codes/reason-codes.schema").CauseTag;
}

export interface SignupDecision {
  /**
   * `created` — a new account was made (state=none, all gates passed, engine + email ok).
   * `same_response` — an occupied email: no account change, the one neutral M-CHECK-EMAIL + a per-state email.
   * `refused` — a gate failed: no account made/changed, a specific message.
   */
  outcome: "created" | "same_response" | "refused";
  /** The member-facing message key (the UI renders copy from SIGNUP_MESSAGE_TEXT). */
  message: SignupMessage;
  /** The email the command sends, or null (a refused request sends nothing). */
  email: SignupEmailKind | null;
  /** The buttons on that email; empty when no email is sent. */
  emailButtons: readonly SignupEmailButton[];
  /** Whether the sent email carries a confirmation code. The "already have an account" emails do NOT (0156). */
  emailHasCode: boolean;
  /** The canonical activity events to write for this request (D-65), in order. */
  events: readonly SignupEvent[];
  /** The closed-list reason for a refusal, or null (policy/validation refusals have no honest KPI fit). */
  reason: SignupReason | null;
  /** The only role a new account ever gets. Never admin, whatever the request carried (0085/0660/0661). */
  roleGranted: "member" | null;
  /** True when the request carried a privileged/unknown field that was dropped (0085/0661). */
  injectedFieldDropped: boolean;
  /** The side effects for the orchestrator to perform. */
  actions: SignupActions;
}

// ---- Helpers --------------------------------------------------------------------------------------

const NO_ACTIONS: SignupActions = Object.freeze({
  createAccount: false,
  recordConsent: false,
  subscribeMarketing: false,
  sendEmail: false,
  compensateDelete: false,
  setPasswordAtConfirm: false,
  invalidatesEarlierPasswords: false,
});

/** A refused decision: no account made or changed, no email, a specific message + optional reason. */
function refuse(
  message: SignupMessage,
  events: SignupEvent[],
  reason: SignupReason | null,
  injectedFieldDropped: boolean
): SignupDecision {
  return {
    outcome: "refused",
    message,
    email: null,
    emailButtons: [],
    emailHasCode: false,
    events,
    reason,
    roleGranted: null,
    injectedFieldDropped,
    actions: { ...NO_ACTIONS },
  };
}

/** Is a captcha outcome a load failure (the widget never loaded) vs a token problem? Drives the event. */
function captchaEvent(c: Exclude<CaptchaOutcome, "solved">): SignupEvent {
  switch (c) {
    case "missing":
      return "captcha_missing";
    case "expired":
      return "captcha_expired";
    case "refused":
      return "captcha_refused";
    case "load_failed":
      return "captcha_load_failed";
  }
}

/** The email descriptor for an OCCUPIED email, by state (D-30). Never leaks which, only differs the email. */
function occupiedEmail(ctx: SignupContext): {
  email: SignupEmailKind;
  buttons: SignupEmailButton[];
  event: SignupEvent;
} {
  const hasGoogle = ctx.existing?.hasGoogle ?? ctx.accountState === "confirmed_google";
  const hasPassword = ctx.existing?.hasPassword ?? ctx.accountState !== "confirmed_google";
  if (hasGoogle && hasPassword) {
    // Both linked (D-12): the email offers BOTH ways back in (0149).
    return {
      email: "already_has_google",
      buttons: ["sign_in", "continue_with_google"],
      event: "signup_existing_confirmed",
    };
  }
  if (hasGoogle) {
    // Google-only (D-75): never add a password; the email routes back to Google (0168/0178).
    return {
      email: "already_has_google",
      buttons: ["continue_with_google"],
      event: "signup_existing_confirmed",
    };
  }
  // Password account: the email offers Sign in + Reset password (0144/0147).
  return {
    email: "already_confirmed_password",
    buttons: ["sign_in", "reset_password"],
    event: "signup_existing_confirmed",
  };
}

// ---- The decision ---------------------------------------------------------------------------------

/**
 * Decide one sign-up command. Pure. The GATE ORDER is security-first and total — the FIRST failing gate
 * returns, so nothing downstream runs on bad input, and a bypass can never reach account creation:
 *
 *   0. Strip privileged fields (always): the role is dropped and recorded, never read. A new account is
 *      ALWAYS the member role only (0085/0660/0661) — this never, by itself, refuses the request.
 *   1. Bypass guard (0079): a request with NO captcha token AND NO safety answers skipped the screen →
 *      refuse, no account, no email, `checks_missing`.
 *   2. Shape of the input (server re-checks the screen, D-24): email format → M-EMAIL-FORMAT; password
 *      rule → M-PASSWORD-RULE + `password_rule` (0073/0074); confirm mismatch → M-PASSWORD-RULE.
 *   3. Required consent (0075): the two required boxes must be ticked → else M-CONSENT-NEEDED, no account.
 *   4. Captcha (D-8): not `solved` → M-CAPTCHA + the matching captcha event (0057/0076/0078).
 *   5. Safety, FAIL CLOSED (D-57/D-58): sanctions must be `clear` AND age must be `ok`; a hit, a `under`,
 *      or ANY unavailable/unknown → M-SAFETY-BLOCK + `safety_block`, no account, no session (0077/1186).
 *   6. Leaked password, FAIL CLOSED (D-62/D-31): breached or unavailable → M-PASSWORD-RULE.
 *   7. Account state (D-30): an OCCUPIED email never changes — M-CHECK-EMAIL + a per-state email, no
 *      account change (0144/0147/0149/0161/0164/0168/0178). An UNCONFIRMED email re-issues the newest code
 *      and sets password-at-confirm (D-56 — 0158/0159/0625/0628). A FREE email creates the account:
 *      engine + synchronous email, compensate-deleting on any failure (D-45/D-73 — 0034/0036/0055/0053).
 */
export function decideSignup(
  input: SignupInput,
  ctx: SignupContext,
  policy: AuthSettings["password"] = AUTH_SETTINGS.password
): SignupDecision {
  const events: SignupEvent[] = ["signup_requested"];

  // 0. Strip privileged fields — the role is always member; a dropped field is recorded, never read.
  const { injectedFieldPresent } = stripPrivilegedFields(input.rawFieldKeys);
  if (injectedFieldPresent) events.push("unexpected_field");

  // 1. Bypass guard: a script that skipped the screen carries neither a captcha token nor safety answers.
  if (!input.captchaTokenPresent && !input.safetyAnswersPresent) {
    return refuse("M-FIELD-NEEDED", [...events, "checks_missing"], null, injectedFieldPresent);
  }

  // 2. Input shape — the server re-enforces the screen's rules (D-24), never trusting the client.
  const email = normalizeEmail(input.email);
  if (classifyEmail(email) !== "ok") {
    return refuse("M-EMAIL-FORMAT", events, null, injectedFieldPresent);
  }
  const pw = checkPassword(input.password, policy);
  if (!pw.ok) {
    return refuse(
      "M-PASSWORD-RULE",
      [...events, "password_rule"],
      { reasonCode: "weak_password", cause: "person" },
      injectedFieldPresent
    );
  }
  if (input.password !== input.confirmPassword) {
    // The confirm-password field must match (a mis-type, not a policy break) — same member message, so the
    // screen never reveals which of the two fields differs. Recorded as a password rule refusal.
    return refuse(
      "M-PASSWORD-RULE",
      [...events, "password_rule"],
      { reasonCode: "weak_password", cause: "person" },
      injectedFieldPresent
    );
  }

  // 3. Required consent (D-18 + D-57): both the 18+ and the privacy/terms boxes must be ticked.
  if (!requiredConsentMet(input.consent)) {
    return refuse("M-CONSENT-NEEDED", events, null, injectedFieldPresent);
  }

  // 4. Captcha (D-8): only a server-verified `solved` proceeds.
  if (ctx.captcha !== "solved") {
    return refuse(
      "M-CAPTCHA",
      [...events, captchaEvent(ctx.captcha)],
      { reasonCode: "captcha_required", cause: "system" },
      injectedFieldPresent
    );
  }
  events.push("captcha_solved");

  // 5. Safety checks, FAIL CLOSED (D-57/D-58): sanctions clear AND age ok; anything else refuses. This is
  // the one place where an unreachable dependency must NOT let the member through — the opposite of the
  // old empty-catch that failed open.
  const sanctionsOk = ctx.sanctions === "clear";
  const ageOk = ctx.age === "ok";
  if (!sanctionsOk || !ageOk) {
    return refuse("M-SAFETY-BLOCK", [...events, "safety_block"], null, injectedFieldPresent);
  }
  events.push("safety_checks_passed");

  // 6. Leaked-password check, FAIL CLOSED (D-62/D-31): a breached password, or a check that cannot run,
  // refuses — a password rule refusal, same member message as a weak password.
  if (ctx.leaked !== "clean") {
    return refuse(
      "M-PASSWORD-RULE",
      [...events, "password_rule"],
      { reasonCode: "weak_password", cause: "person" },
      injectedFieldPresent
    );
  }

  // 7. Account state (D-30): the member always sees the SAME M-CHECK-EMAIL; only the account change and the
  // email differ by state. The exact state never leaks to the screen.
  switch (ctx.accountState) {
    case "confirmed_password":
    case "confirmed_google":
    case "confirmed_both":
    case "deleting": {
      // An occupied, confirmed (or deleting) email: NOTHING on the account changes — not the password, not
      // the name, not the role, not two-step (0147/0161/0164/0178). The per-state email routes the real
      // owner back in. D-75: a Google-only account never gets a password added.
      const { email: emailKind, buttons, event } = occupiedEmail(ctx);
      return {
        outcome: "same_response",
        message: "M-CHECK-EMAIL",
        email: emailKind,
        emailButtons: buttons,
        emailHasCode: false, // the "already have an account" emails carry NO code and change nothing (0156)
        events: [...events, event],
        reason: null,
        roleGranted: null, // no new account — the existing role is untouched
        injectedFieldDropped: injectedFieldPresent,
        actions: {
          ...NO_ACTIONS,
          sendEmail: true,
          // The optional marketing opt-in is honoured even for an existing member who re-ticks it.
          subscribeMarketing: input.consent.marketing,
        },
      };
    }

    case "unconfirmed": {
      // Repeat sign-up to an UNCONFIRMED email (D-56): re-issue the newest confirmation code (the earlier
      // email's code stops working — infra newest-only), and GUARANTEE the member sets the password at
      // confirmation so the earlier submitter's password never works. This closes pre-account-takeover
      // (0158/0159/0625/0628). The confirm-screen display of M-SET-NEW-PASSWORD is the confirm flow's
      // enforcement of these two flags.
      return {
        outcome: "same_response",
        message: "M-CHECK-EMAIL",
        email: "confirm_code",
        emailButtons: ["confirm_my_email"],
        emailHasCode: true,
        events: [...events, "repeat_unconfirmed_signup", "signup_email_sent"],
        reason: null,
        roleGranted: null, // the account already exists; its (member) role is unchanged
        injectedFieldDropped: injectedFieldPresent,
        actions: {
          ...NO_ACTIONS,
          sendEmail: true,
          setPasswordAtConfirm: true,
          invalidatesEarlierPasswords: true,
          subscribeMarketing: input.consent.marketing,
        },
      };
    }

    case "none": {
      // A FREE email: create the account. All-or-nothing (D-45) — if the engine fails, or the synchronous
      // confirmation email cannot be sent (D-73), the just-created account is compensated (deleted) so no
      // half-made account is left behind (0055/0097/0053/0098/0054).
      if (ctx.engine === "error") {
        return refuse(
          "M-SERVER-ERROR",
          [...events, "identity_engine_error"],
          { reasonCode: "unexpected", cause: "system" },
          injectedFieldPresent
        );
      }
      if (ctx.engine === "timeout") {
        return refuse(
          "M-TIMEOUT",
          [...events, "identity_engine_timeout"],
          { reasonCode: "service_unavailable", cause: "external" },
          injectedFieldPresent
        );
      }
      // The account row + consent are written in ONE step (D-18 atomic — 0036). Now the email must send.
      const created: SignupEvent[] = [...events, "account_created", "consent_recorded"];
      if (input.consent.marketing) created.push("marketing_opt_in_recorded");

      if (ctx.emailSend !== "sent") {
        // The email could not be sent → compensate-delete the just-made account (D-45/D-73). No account
        // remains. The member-facing message and KPI reason depend on WHY the send failed.
        const failEvent: SignupEvent =
          ctx.emailSend === "timeout"
            ? "email_send_timeout"
            : ctx.emailSend === "budget"
              ? "email_budget_reached"
              : "email_send_failed";
        const message: SignupMessage =
          ctx.emailSend === "timeout"
            ? "M-TIMEOUT"
            : ctx.emailSend === "budget"
              ? "M-EMAIL-BUSY"
              : "M-SEND-DOWN";
        const reason: SignupReason =
          ctx.emailSend === "budget"
            ? { reasonCode: "rate_limited", cause: "system" }
            : { reasonCode: "service_unavailable", cause: "external" };
        return {
          outcome: "refused",
          message,
          email: null,
          emailButtons: [],
          emailHasCode: false,
          events: [...created, failEvent],
          reason,
          roleGranted: null, // the account is being deleted — no role stands
          injectedFieldDropped: injectedFieldPresent,
          actions: { ...NO_ACTIONS, compensateDelete: true },
        };
      }

      // Success: the unconfirmed account exists, consent is stored, ONE confirmation email was sent.
      return {
        outcome: "created",
        message: "M-CHECK-EMAIL",
        email: "confirm_code",
        emailButtons: ["confirm_my_email"],
        emailHasCode: true,
        events: [...created, "signup_email_sent"],
        reason: null,
        roleGranted: "member", // the ONLY role a new account gets (0660) — never admin (0085/0661)
        injectedFieldDropped: injectedFieldPresent,
        actions: {
          createAccount: true,
          recordConsent: true,
          subscribeMarketing: input.consent.marketing,
          sendEmail: true,
          compensateDelete: false,
          setPasswordAtConfirm: false,
          invalidatesEarlierPasswords: false,
        },
      };
    }
  }
}
