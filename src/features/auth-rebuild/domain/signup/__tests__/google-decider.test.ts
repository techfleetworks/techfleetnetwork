/**
 * Unit proofs for the Google sign-up decider (Feature 2.3 + 2.4 Google-path; ADR 20261213). The SAME pure
 * functions the BDD steps drive — proven here first at the unit layer (comprehensive-test-strategy: the unit
 * floor under the behavioural scenarios). Security-first, first-fail ordering; no I/O; injected `now`.
 */
import { describe, it, expect } from "vitest";
import { AUTH_SETTINGS, OAUTH_ATTEMPT_LIFETIME_MS } from "../../settings/auth-settings.registry";
import type { SignupConsent } from "../signup-rules";
import {
  decideGoogleReturn,
  decideGoogleFinishJoining,
  type GoogleReturnContext,
  type GoogleFinishContext,
} from "../google-decider";

const T0 = 1_000_000;
const LIFETIME = OAUTH_ATTEMPT_LIFETIME_MS; // from the ONE registry

/** A clean, fresh, valid return context — tests override one field to drive a single branch. */
function returnCtx(over: Partial<GoogleReturnContext> = {}): GoogleReturnContext {
  return {
    returnGuard: "ok",
    attemptStartedAt: T0,
    exchange: "ok",
    identity: { hasEmail: true, emailVerified: true },
    resolution: "new",
    now: T0 + 60_000,
    requestId: "rid-return",
    ...over,
  };
}

/** A clean finish context (all safety checks pass) — tests override one field to drive a single branch. */
function finishCtx(over: Partial<GoogleFinishContext> = {}): GoogleFinishContext {
  return {
    captcha: "solved",
    sanctions: "clear",
    age: "ok",
    safetyService: "ok",
    now: T0,
    noticeVersion: AUTH_SETTINGS.consent.noticeVersion,
    requestId: "rid-finish",
    ...over,
  };
}

const fullConsent: SignupConsent = { ageAttested: true, privacyTerms: true, marketing: false };

describe("decideGoogleReturn — OAuth/CSRF defenses (D-46)", () => {
  it("refuses an empty return (no code, no error) without touching the engine — 1005", () => {
    const d = decideGoogleReturn({ hasCode: false, providerError: null }, returnCtx());
    expect(d.outcome).toBe("refused");
    expect(d.message).toBe("M-LINK-INVALID");
    expect(d.event).toBe("oauth_return_empty");
    expect(d.sessionStarted).toBe(false);
  });

  it("refuses a cancelled return with M-GOOGLE-CANCEL / google_canceled — 1004", () => {
    const d = decideGoogleReturn({ hasCode: false, providerError: "access_denied" }, returnCtx());
    expect(d.message).toBe("M-GOOGLE-CANCEL");
    expect(d.event).toBe("google_canceled");
  });

  it.each(["server_error", "invalid_scope"] as const)(
    "refuses a provider error (%s) with M-GOOGLE-ERROR / google_error — 1004",
    (providerError) => {
      const d = decideGoogleReturn({ hasCode: false, providerError }, returnCtx());
      expect(d.message).toBe("M-GOOGLE-ERROR");
      expect(d.event).toBe("google_error");
    }
  );

  it("refuses a return after the attempt lifetime expired — 0475", () => {
    const d = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({ attemptStartedAt: T0, now: T0 + LIFETIME + 60_000 })
    );
    expect(d.message).toBe("M-LINK-INVALID");
    expect(d.event).toBe("oauth_attempt_expired");
  });

  it("works at the fresh edge and fails one minute past it — 0474 boundary", () => {
    const justFresh = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({
        attemptStartedAt: T0,
        now: T0 + LIFETIME - 60_000,
        resolution: "existing_confirmed",
      })
    );
    expect(justFresh.outcome).toBe("signed_in");
    const justStale = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({ attemptStartedAt: T0, now: T0 + LIFETIME + 60_000 })
    );
    expect(justStale.event).toBe("oauth_attempt_expired");
  });

  it.each([
    ["state_mismatch", "oauth_state_mismatch"],
    ["code_used", "oauth_code_used"],
    ["verifier_missing", "oauth_verifier_missing"],
  ] as const)("refuses guard=%s with M-LINK-INVALID / %s — 0126/0127/0471/0999", (guard, event) => {
    const d = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({ returnGuard: guard })
    );
    expect(d.message).toBe("M-LINK-INVALID");
    expect(d.event).toBe(event);
    expect(d.sessionStarted).toBe(false);
  });

  it("refuses an exchange failure with M-GOOGLE-ERROR / oauth_exchange_failed — 0116/0477", () => {
    const d = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({ exchange: "error" })
    );
    expect(d.message).toBe("M-GOOGLE-ERROR");
    expect(d.event).toBe("oauth_exchange_failed");
  });

  it("refuses when Google shared no email — 0138", () => {
    const d = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({ identity: { hasEmail: false, emailVerified: false } })
    );
    expect(d.event).toBe("google_no_email");
    expect(d.outcome).toBe("refused");
  });

  it("refuses an unverified Google email and makes no account — 0125", () => {
    const d = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({ identity: { hasEmail: true, emailVerified: false } })
    );
    expect(d.event).toBe("google_email_unverified");
    expect(d.outcome).toBe("refused");
    expect(d.sessionStarted).toBe(false);
  });

  it.each(["new", "existing_unfinished"] as const)(
    "sends a %s member to the joining questions with NO session — 0103/0172",
    (resolution) => {
      const d = decideGoogleReturn(
        { hasCode: true, providerError: null },
        returnCtx({ resolution })
      );
      expect(d.outcome).toBe("start_joining");
      expect(d.sessionStarted).toBe(false);
      expect(d.message).toBeNull();
    }
  );

  it("signs an existing confirmed member in with google_signin_succeeded — 0996", () => {
    const d = decideGoogleReturn(
      { hasCode: true, providerError: null },
      returnCtx({ resolution: "existing_confirmed" })
    );
    expect(d.outcome).toBe("signed_in");
    expect(d.sessionStarted).toBe(true);
    expect(d.event).toBe("google_signin_succeeded");
  });
});

describe("decideGoogleFinishJoining — the joining questions (reuses the email safety gates)", () => {
  it("creates the account + consent + session and records signup_google_completed — 0103", () => {
    const d = decideGoogleFinishJoining(
      {
        consent: fullConsent,
        safetyAnswersPresent: true,
        rawFieldKeys: ["consent", "safetyAnswers", "captchaToken"],
      },
      finishCtx()
    );
    expect(d.outcome).toBe("created");
    expect(d.roleGranted).toBe("member");
    expect(d.startSession).toBe(true);
    expect(d.actions).toEqual({
      createAccount: true,
      recordConsent: true,
      subscribeMarketing: false,
      startSession: true,
    });
    expect(d.events).toContain("account_created");
    expect(d.events).toContain("consent_recorded");
    expect(d.events).toContain("session_started");
    expect(d.events).toContain("signup_google_completed");
  });

  it("subscribes marketing only when the member ticked the box — 0104", () => {
    const d = decideGoogleFinishJoining(
      {
        consent: { ...fullConsent, marketing: true },
        safetyAnswersPresent: true,
        rawFieldKeys: ["consent"],
      },
      finishCtx()
    );
    expect(d.actions.subscribeMarketing).toBe(true);
    expect(d.events).toContain("marketing_opt_in_recorded");
  });

  it("drops an injected role field, still grants only member — 0131/0662", () => {
    const d = decideGoogleFinishJoining(
      {
        consent: fullConsent,
        safetyAnswersPresent: true,
        rawFieldKeys: ["consent", "safetyAnswers", "captchaToken", "role"],
      },
      finishCtx()
    );
    expect(d.injectedFieldDropped).toBe(true);
    expect(d.events).toContain("unexpected_field");
    expect(d.roleGranted).toBe("member");
    expect(d.outcome).toBe("created");
  });

  it("refuses a request that skipped the joining questions — 0129", () => {
    const d = decideGoogleFinishJoining(
      { consent: fullConsent, safetyAnswersPresent: false, rawFieldKeys: ["consent"] },
      finishCtx()
    );
    expect(d.outcome).toBe("refused");
    expect(d.events).toContain("checks_missing");
    expect(d.startSession).toBe(false);
    expect(d.actions.createAccount).toBe(false);
  });

  it("refuses when the agree box is not ticked — 0124", () => {
    const d = decideGoogleFinishJoining(
      {
        consent: { ...fullConsent, privacyTerms: false },
        safetyAnswersPresent: true,
        rawFieldKeys: ["consent"],
      },
      finishCtx()
    );
    expect(d.message).toBe("M-CONSENT-NEEDED");
    expect(d.outcome).toBe("refused");
    expect(d.actions.createAccount).toBe(false);
  });

  it("requires the person check", () => {
    const d = decideGoogleFinishJoining(
      { consent: fullConsent, safetyAnswersPresent: true, rawFieldKeys: ["consent"] },
      finishCtx({ captcha: "missing" })
    );
    expect(d.message).toBe("M-CAPTCHA");
    expect(d.outcome).toBe("refused");
  });

  it("fails closed with M-SERVER-ERROR when the safety service errors — 0118", () => {
    const d = decideGoogleFinishJoining(
      { consent: fullConsent, safetyAnswersPresent: true, rawFieldKeys: ["consent"] },
      finishCtx({ safetyService: "error" })
    );
    expect(d.message).toBe("M-SERVER-ERROR");
    expect(d.events).toContain("safety_check_error");
    expect(d.actions.createAccount).toBe(false);
    expect(d.startSession).toBe(false);
  });

  it.each([
    ["sanctions hit", { sanctions: "hit" } as Partial<GoogleFinishContext>],
    [
      "sanctions unavailable (fail closed)",
      { sanctions: "unavailable" } as Partial<GoogleFinishContext>,
    ],
    ["under age", { age: "under" } as Partial<GoogleFinishContext>],
    ["age unknown (fail closed)", { age: "unknown" } as Partial<GoogleFinishContext>],
  ])("blocks on %s with M-SAFETY-BLOCK / safety_block — 0120/0123/0180", (_label, over) => {
    const d = decideGoogleFinishJoining(
      { consent: fullConsent, safetyAnswersPresent: true, rawFieldKeys: ["consent"] },
      finishCtx(over)
    );
    expect(d.message).toBe("M-SAFETY-BLOCK");
    expect(d.events).toContain("safety_block");
    expect(d.actions.createAccount).toBe(false);
    expect(d.startSession).toBe(false);
  });
});
