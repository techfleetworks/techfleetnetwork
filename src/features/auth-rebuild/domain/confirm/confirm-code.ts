/**
 * confirm-code — the PURE decision logic of the confirm-email flow (Feature 2.2), the single tested
 * path that typing a code and clicking a link both share (D-11, D-21, D-25; ADR 20261212-auth-rebuild-confirm).
 *
 * Pure and deterministic: every time-dependent decision takes an injected `now` (ms epoch), so expiry,
 * the resend wait, and the try limit are proven at the vitest unit layer and re-run identically in the
 * BDD steps — no wall clock, no I/O, no request/response. The code length, lifetime, try limit, and
 * resend wait all come from the ONE settings registry (never a literal), so the 8-vs-6 drift class
 * (HB-3) cannot recur for any of them.
 *
 * WHAT THIS LAYER PROVES vs. WHAT THE DB ENFORCES. The decider is a state transition over one account's
 * newest-code record. True concurrency (two requests at the same instant) is enforced by SERIALIZATION
 * at the data layer — the confirm-attempts row is updated under a lock / single-use unique key / resend
 * dedupe window (see the Feature 2.2 migration). The domain proves the SERIALIZED outcome: applying the
 * decider in sequence to the evolving state yields "exactly one confirm", "at most try-limit reach the
 * engine", and "one email, the rest wait" — which is precisely what a serialized transaction produces.
 * The BDD concurrency scenarios drive the decider that way, and the step comments name the DB guarantee.
 *
 * Layer: domain — pure values, Result-returning, no throw across a boundary.
 */
import {
  AUTH_SETTINGS,
  CONFIRM_CODE_LIFETIME_MS,
  CONFIRM_RESEND_WAIT_MS,
} from "../settings/auth-settings.registry";
import type { ConfirmEvent, ConfirmMessage } from "./confirm-messages";

/** The server-side record for one account's NEWEST confirmation code (D-21: only the newest works). */
export interface ConfirmCodeState {
  /** The newest issued code (digits). A resend replaces this, so an older email's code stops matching. */
  code: string;
  /** ms epoch the code was issued. */
  issuedAt: number;
  /** ms epoch the code expires (issuedAt + code lifetime). */
  expiresAt: number;
  /** Wrong tries recorded against THIS code so far. */
  tries: number;
  /** Single-use: true once this code has confirmed the account (D-11/TOCTTOU). */
  consumed: boolean;
  /** ms epoch of the last confirmation email sent for this account (drives the resend wait). */
  lastSentAt: number;
}

/** How a raw code-box value classifies before any server check (client echoes this to disable Confirm). */
export type InputCheck =
  | { status: "empty" } // nothing typed — no request, no try (AUTH-BDD-0095 / 0586)
  | { status: "incomplete" } // fewer than code_length digits — Confirm stays off, no request (AUTH-BDD-0063)
  | { status: "ready"; digits: string } // exactly code_length digits — submit
  | { status: "overflow"; digits: string }; // more than code_length — submitted as-is, counts as a wrong try (0064 / 0587)

/**
 * Classify a raw code-box value against the ONE configured code length. Non-digits make it fail-shaped
 * (treated as not-ready) without throwing. A too-long paste is NOT truncated (AUTH-BDD-0064): every
 * digit is kept and the value classifies as `overflow`, which the server then counts as one wrong try.
 */
export function checkCodeInput(
  raw: string,
  codeLength: number = AUTH_SETTINGS.code.length
): InputCheck {
  const value = raw.trim();
  if (value.length === 0) return { status: "empty" };
  const digitsOnly = /^[0-9]+$/.test(value);
  if (!digitsOnly || value.length < codeLength) return { status: "incomplete" };
  if (value.length === codeLength) return { status: "ready", digits: value };
  return { status: "overflow", digits: value };
}

/** The decision a submit produced. `confirmed` consumes the code; every reject names its message + event. */
export type SubmitDecision =
  | {
      outcome: "confirmed";
      message: "M-CHECK-EMAIL" | null;
      event: ConfirmEvent; // "signup_confirmed"
      nextState: ConfirmCodeState;
      sentToEngine: true;
    }
  | {
      outcome: "rejected";
      message: ConfirmMessage; // M-CODE-FAIL, or M-TOO-MANY once the try limit locks the code (D-25)
      event: ConfirmEvent;
      reason: RejectReason;
      nextState: ConfirmCodeState;
      /** Whether the code reached the identity engine. False when refused earlier (empty, overflow,
       * over the try limit, already used) — the invariant AUTH-BDD-0571/0581/0587 assert. */
      sentToEngine: boolean;
    };

/** Why a submit was refused — a precise, closed set (distinct from the member-facing message). */
export type RejectReason =
  | "empty"
  | "incomplete"
  | "overflow"
  | "already_used"
  | "try_limit_reached"
  | "expired"
  | "wrong_code";

/**
 * Decide one code submission against the newest-code record, at server time `now`. Pure: returns the
 * decision AND the next state (tries/consumed updated); the caller persists `nextState` under the row
 * lock. Order matters and is security-first:
 *   1. empty / incomplete  → refuse, DO NOT count, DO NOT reach the engine (0586/0095).
 *   2. already consumed     → refuse single-use (0528/0529/0537) — one code confirms once.
 *   3. over the try limit    → refuse before the engine, the code is LOCKED → M-TOO-MANY (0083/0571/0581).
 *   4. overflow (too long)   → refuse before the engine, count as ONE wrong try (0064/0587).
 *   5. expired               → refuse (0072/0574/0540); not counted as a guess.
 *   6. wrong code            → refuse, count one wrong try (0070/0569).
 *   7. correct code          → confirm + consume (0527/0568/0570).
 * D-25 ruling (2026-12-12 — "lock the code, not the member"): the try limit locks the CODE (M-TOO-MANY,
 * even for the right code — the decider refuses before the engine, so it cannot reveal correctness), but
 * never the member: a resend always issues a fresh code (decideResend, tries reset) — 0083/0572.
 */
export function submitCode(
  state: ConfirmCodeState,
  raw: string,
  now: number,
  codeLength: number = AUTH_SETTINGS.code.length,
  tryLimit: number = AUTH_SETTINGS.code.tryLimit
): SubmitDecision {
  const input = checkCodeInput(raw, codeLength);

  // 1. Empty / incomplete never leave the client; if one still arrives, refuse WITHOUT counting.
  if (input.status === "empty" || input.status === "incomplete") {
    return reject(state, input.status, "M-CODE-FAIL", "code_wrong_or_expired", false, state.tries);
  }

  // 2. Single-use: a code that already confirmed cannot confirm again (TOCTTOU).
  if (state.consumed) {
    return reject(
      state,
      "already_used",
      "M-CODE-FAIL",
      "code_wrong_or_expired",
      false,
      state.tries
    );
  }

  // 3. Over the try limit: the CODE is locked (M-TOO-MANY); the submit never reaches the engine. The
  // member is NOT locked out — a resend always issues a fresh code (see decideResend). D-25 ruling
  // 2026-12-12: "lock the code, not the member". M-TOO-MANY maps to the existing account_locked reason.
  if (state.tries >= tryLimit) {
    return reject(
      state,
      "try_limit_reached",
      "M-TOO-MANY",
      "code_try_limit_reached",
      false,
      state.tries
    );
  }

  // 4. Too long: counts as one wrong try, but is never sent to the engine (0587).
  if (input.status === "overflow") {
    return reject(
      state,
      "overflow",
      "M-CODE-FAIL",
      "code_wrong_or_expired",
      false,
      state.tries + 1
    );
  }

  // 5. Expired: refuse; an expired code is not a guess, so the try count is unchanged.
  if (now >= state.expiresAt) {
    return reject(state, "expired", "M-CODE-FAIL", "code_wrong_or_expired", false, state.tries);
  }

  // 6. Wrong: one wrong try. (Constant-time compare is not required — the code is server-side state,
  // not a secret compared against attacker input over a timing channel; the try limit is the control.)
  if (input.digits !== state.code) {
    return reject(
      state,
      "wrong_code",
      "M-CODE-FAIL",
      "code_wrong_or_expired",
      true,
      state.tries + 1
    );
  }

  // 7. Correct: confirm + consume.
  return {
    outcome: "confirmed",
    message: null,
    event: "signup_confirmed",
    sentToEngine: true,
    nextState: { ...state, consumed: true },
  };
}

function reject(
  state: ConfirmCodeState,
  reason: RejectReason,
  message: ConfirmMessage,
  event: ConfirmEvent,
  sentToEngine: boolean,
  nextTries: number
): SubmitDecision {
  return {
    outcome: "rejected",
    message,
    event,
    reason,
    sentToEngine,
    nextState: { ...state, tries: nextTries },
  };
}

/** The decision a resend produced. `sent` issues a fresh code (tries reset); `wait` keeps the old one. */
export type ResendDecision =
  | {
      outcome: "sent";
      message: "M-CHECK-EMAIL";
      event: ConfirmEvent; // "email_sent"
      nextState: ConfirmCodeState;
    }
  | {
      outcome: "wait";
      message: "M-WAIT";
      /** Whole seconds the member must still wait (ceil), surfaced as "M-WAIT with n = …" (0068). */
      secondsLeft: number;
      /** The old code is kept (0692 "my current code still works"). */
      nextState: ConfirmCodeState;
    }
  | {
      /**
       * The account is already confirmed (a resend arrived after a confirm — AUTH-BDD-0537). No new
       * code is made; the screen shows the SAME neutral M-CHECK-EMAIL (D-30 anti-enumeration) and the
       * email says the account is already confirmed and to sign in. The code state is untouched.
       */
      outcome: "already_confirmed";
      message: "M-CHECK-EMAIL";
      nextState: ConfirmCodeState;
    };

/**
 * Decide a "Send me a new code" press at server time `now`. Inside the resend wait window → M-WAIT, the
 * current code kept. At/after the window → issue a NEW code (tries reset to 0, newest-only), send one
 * email. Serialized concurrency (two tabs / N requests): the FIRST press advances `lastSentAt` to `now`,
 * so every other press in the same window then sees elapsed 0 and gets M-WAIT — "at most one new email"
 * (0018/0088/0702). The DB enforces that serialization via the resend dedupe window.
 */
export function decideResend(
  state: ConfirmCodeState,
  now: number,
  issueCode: () => string,
  waitMs: number = CONFIRM_RESEND_WAIT_MS,
  lifetimeMs: number = CONFIRM_CODE_LIFETIME_MS,
  tryLimit: number = AUTH_SETTINGS.code.tryLimit
): ResendDecision {
  // A resend after the account is already confirmed makes no new code and shows the same neutral
  // M-CHECK-EMAIL (AUTH-BDD-0537 / D-30): the "already confirmed, please sign in" email is sent instead.
  if (state.consumed) {
    return { outcome: "already_confirmed", message: "M-CHECK-EMAIL", nextState: state };
  }
  // A code LOCKED by the try limit lets the member resend immediately — the wait window guards against
  // email flooding, not against a member recovering a locked code (AUTH-BDD-0572). D-25 ruling
  // 2026-12-12 ("lock the code, not the member"): the lock is on the code, never the member, so a
  // stranger can never deny service by burning a member's tries; the resend is bounded only by this
  // wait + the per-address caps (D-51), never by the lock. AUTH-BDD-0083 is executable under this.
  const cancelled = state.tries >= tryLimit;
  const elapsed = now - state.lastSentAt;
  if (!cancelled && elapsed < waitMs) {
    return {
      outcome: "wait",
      message: "M-WAIT",
      secondsLeft: Math.ceil((waitMs - elapsed) / 1000),
      nextState: state,
    };
  }
  return {
    outcome: "sent",
    message: "M-CHECK-EMAIL",
    event: "email_sent",
    nextState: {
      code: issueCode(),
      issuedAt: now,
      expiresAt: now + lifetimeMs,
      tries: 0,
      consumed: false,
      lastSentAt: now,
    },
  };
}
