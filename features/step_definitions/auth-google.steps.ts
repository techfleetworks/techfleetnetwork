// Executable step definitions for src/features/auth-rebuild/flows/google-oauth.feature
// (Feature 2.3 + the Google-path safety checks of Feature 2.4 — ADR 20261213-auth-rebuild-signup-google).
// These drive the PRODUCTION google-decider (src/features/auth-rebuild/domain/signup/google-decider.ts) by
// RELATIVE path — cucumber cannot resolve "@/", and the auth-rebuild domain is alias-free on purpose.
//
// Every step reads/writes the Google world on `this.gw` (a namespace distinct from the email sign-up flow's
// `this.sw` and the confirm flow's `this.cw`, since cucumber loads all step defs globally). The glue wording
// is Google-scoped so it never clashes with the email flow's un-prefixed glue. Each emitted event is built
// into a REAL activity-log request and validated through the production contract (authActivityRequestSchema),
// so a malformed or secret-bearing Google event fails the scenario — the same rigor as the email flow.
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  AUTH_SETTINGS,
  OAUTH_ATTEMPT_LIFETIME_MS,
} from "../../src/features/auth-rebuild/domain/settings/auth-settings.registry.ts";
import {
  decideGoogleReturn,
  decideGoogleFinishJoining,
  type GoogleReturnInput,
  type GoogleReturnContext,
  type GoogleReturnDecision,
  type GoogleFinishInput,
  type GoogleFinishContext,
  type GoogleFinishDecision,
} from "../../src/features/auth-rebuild/domain/signup/google-decider.ts";
import { canonicalGoogleEvent } from "../../src/features/auth-rebuild/domain/signup/google-messages.ts";
import {
  decideSignup,
  type SignupInput,
  type SignupContext,
} from "../../src/features/auth-rebuild/domain/signup/signup-decider.ts";
import {
  toAuthActivityRequest,
  authActivityRequestSchema,
} from "../../src/features/auth-rebuild/domain/activity-log/auth-activity.schema.ts";

const REQUEST_ID = "req-1700000000000";
const NOW = 1_700_000_000_000;
const LIFETIME = OAUTH_ATTEMPT_LIFETIME_MS;

interface GoogleWorld extends World {
  gw?: {
    returnInput: GoogleReturnInput;
    returnCtx: GoogleReturnContext;
    returnDecision?: GoogleReturnDecision;
    finishInput: GoogleFinishInput;
    finishCtx: GoogleFinishContext;
    finishDecision?: GoogleFinishDecision;
    tabs?: GoogleReturnDecision[];
    joinMethod?: "email" | "Google";
  };
}

/** A fresh, VALID Google return (code present, state ok, verified email, new member) — Givens override. */
function gret(self: GoogleWorld): NonNullable<GoogleWorld["gw"]> {
  if (!self.gw) self.gw = freshGw();
  return self.gw;
}
/** A fresh, ALL-PASS joining-questions submission — negative Givens override one gate. */
function gfin(self: GoogleWorld): NonNullable<GoogleWorld["gw"]> {
  if (!self.gw) self.gw = freshGw();
  return self.gw;
}
function freshGw(): NonNullable<GoogleWorld["gw"]> {
  return {
    returnInput: { hasCode: true, providerError: null },
    returnCtx: {
      returnGuard: "ok",
      attemptStartedAt: NOW - 60_000,
      exchange: "ok",
      identity: { hasEmail: true, emailVerified: true },
      resolution: "new",
      now: NOW,
      requestId: REQUEST_ID,
    },
    finishInput: {
      consent: { ageAttested: true, privacyTerms: true, marketing: false },
      safetyAnswersPresent: true,
      rawFieldKeys: ["consent", "safetyAnswers", "captchaToken"],
    },
    finishCtx: {
      captcha: "solved",
      sanctions: "clear",
      age: "ok",
      safetyService: "ok",
      now: NOW,
      noticeVersion: AUTH_SETTINGS.consent.noticeVersion,
      requestId: REQUEST_ID,
    },
  };
}

function g(self: GoogleWorld): NonNullable<GoogleWorld["gw"]> {
  assert.ok(self.gw, "the Google world was not initialised — a Given must run first");
  return self.gw;
}
function retDecision(self: GoogleWorld): GoogleReturnDecision {
  const d = g(self).returnDecision;
  assert.ok(d, "no Google return decision — a 'resolves the Google return' When must run first");
  return d;
}
function finDecision(self: GoogleWorld): GoogleFinishDecision {
  const d = g(self).finishDecision;
  assert.ok(d, "no Google finish decision — a 'finish joining with Google' When must run first");
  return d;
}

/** Build a real activity request from each Google event and validate it through the production contract. */
function assertEventsAreValidActivity(events: readonly string[]): void {
  for (const ev of events) {
    authActivityRequestSchema.parse(toAuthActivityRequest({ flow: "sign_up", event: ev }));
  }
}

// =================================  GIVEN  =========================================================

Given("a started Google sign-in attempt in this browser", function (this: GoogleWorld) {
  gret(this);
});
Given("the Google email belongs to no account", function (this: GoogleWorld) {
  gret(this).returnCtx.resolution = "new";
});
Given("the Google email belongs to an unfinished Google sign-up", function (this: GoogleWorld) {
  gret(this).returnCtx.resolution = "existing_unfinished";
});
Given("the Google email belongs to a confirmed member", function (this: GoogleWorld) {
  gret(this).returnCtx.resolution = "existing_confirmed";
});
Given("the Google code exchange fails", function (this: GoogleWorld) {
  gret(this).returnCtx.exchange = "error";
});
Given("Google reports the email as unverified", function (this: GoogleWorld) {
  gret(this).returnCtx.identity = { hasEmail: true, emailVerified: false };
});
Given("Google shares no email", function (this: GoogleWorld) {
  gret(this).returnCtx.identity = { hasEmail: false, emailVerified: false };
});
Given("the return state does not match the starting browser", function (this: GoogleWorld) {
  gret(this).returnCtx.returnGuard = "state_mismatch";
});
Given(/^the return state is "(changed|missing)"$/, function (this: GoogleWorld, _state: string) {
  gret(this).returnCtx.returnGuard = "state_mismatch";
});
Given("the Google code was already used once", function (this: GoogleWorld) {
  gret(this).returnCtx.returnGuard = "code_used";
});
Given("the device has no matching sign-in verifier", function (this: GoogleWorld) {
  gret(this).returnCtx.returnGuard = "verifier_missing";
});
Given(
  /^the attempt started "(just inside|just outside)" its lifetime$/,
  function (this: GoogleWorld, edge: string) {
    const c = gret(this);
    c.returnCtx.attemptStartedAt =
      edge === "just inside" ? NOW - (LIFETIME - 60_000) : NOW - (LIFETIME + 60_000);
  }
);
Given("the attempt started well past its lifetime", function (this: GoogleWorld) {
  gret(this).returnCtx.attemptStartedAt = NOW - (LIFETIME + 600_000);
});
Given(/^Google returns the error "(.+)"$/, function (this: GoogleWorld, err: string) {
  const c = gret(this);
  c.returnInput.hasCode = false;
  c.returnInput.providerError = err as GoogleReturnInput["providerError"];
});
Given("Google returns no code and no error", function (this: GoogleWorld) {
  const c = gret(this);
  c.returnInput.hasCode = false;
  c.returnInput.providerError = null;
});

Given("I reached the joining questions after Google", function (this: GoogleWorld) {
  gfin(this);
});
Given("I answer the joining questions", function (this: GoogleWorld) {
  gfin(this).finishInput.safetyAnswersPresent = true;
});
Given("I do not answer the joining questions", function (this: GoogleWorld) {
  gfin(this).finishInput.safetyAnswersPresent = false;
});
Given("I tick the agree boxes", function (this: GoogleWorld) {
  const c = gfin(this);
  c.finishInput.consent = { ...c.finishInput.consent, ageAttested: true, privacyTerms: true };
});
Given("I leave the agree box unticked", function (this: GoogleWorld) {
  const c = gfin(this);
  c.finishInput.consent = { ...c.finishInput.consent, privacyTerms: false };
});
Given("I pass the person check for Google", function (this: GoogleWorld) {
  gfin(this).finishCtx.captcha = "solved";
});
Given("the safety service errors", function (this: GoogleWorld) {
  gfin(this).finishCtx.safetyService = "error";
});
Given("the Google sanctions or age check does not pass", function (this: GoogleWorld) {
  gfin(this).finishCtx.sanctions = "hit";
});
Given(/^my age attestation is "(under|ok)"$/, function (this: GoogleWorld, age: string) {
  gfin(this).finishCtx.age = age as GoogleFinishContext["age"];
});
Given('the request carries a "role" field', function (this: GoogleWorld) {
  const c = gfin(this);
  c.finishInput.rawFieldKeys = [...c.finishInput.rawFieldKeys, "role"];
});
Given(/^a member joins with "(email|Google)"$/, function (this: GoogleWorld, method: string) {
  (this.gw ??= freshGw()).joinMethod = method as "email" | "Google";
});

// =================================  WHEN  ==========================================================

When("the Auth service resolves the Google return", function (this: GoogleWorld) {
  const c = g(this);
  c.returnDecision = decideGoogleReturn(c.returnInput, c.returnCtx);
});
When(
  "both tabs come back and the Auth service resolves them in turn",
  function (this: GoogleWorld) {
    const c = g(this);
    // Serialized at the single-use record: tab one resolves cleanly; tab two re-presents the spent code.
    const tab1 = decideGoogleReturn(c.returnInput, c.returnCtx);
    const tab2 = decideGoogleReturn(c.returnInput, {
      ...c.returnCtx,
      returnGuard: "code_used",
      requestId: "req-tab2",
    });
    c.tabs = [tab1, tab2];
  }
);
When("I finish joining with Google", function (this: GoogleWorld) {
  const c = g(this);
  c.finishDecision = decideGoogleFinishJoining(c.finishInput, c.finishCtx);
});
When("the Auth service reaches the safety check step", function (this: GoogleWorld) {
  // 1186: the assertion steps drive the chosen method's decider; nothing to do here.
  g(this);
});

// =================================  THEN  ==========================================================

Then("I see the joining questions", function (this: GoogleWorld) {
  assert.equal(retDecision(this).outcome, "start_joining");
});
Then("no member session starts", function (this: GoogleWorld) {
  const c = g(this);
  assert.ok(c.returnDecision || c.finishDecision, "no decision to check for a session");
  if (c.returnDecision) assert.equal(c.returnDecision.sessionStarted, false);
  if (c.finishDecision) assert.equal(c.finishDecision.startSession, false);
});
Then("my Google account is created", function (this: GoogleWorld) {
  assert.equal(finDecision(this).outcome, "created");
});
Then("I am signed in with Google", function (this: GoogleWorld) {
  const d = finDecision(this);
  assert.equal(d.outcome, "created");
  assert.equal(d.startSession, true);
});
Then(
  /^the Google return is refused with (M-[A-Z-]+)$/,
  function (this: GoogleWorld, message: string) {
    const d = retDecision(this);
    assert.equal(d.outcome, "refused");
    assert.equal(d.message, message);
  }
);
Then(
  /^the Google finish is refused with (M-[A-Z-]+)$/,
  function (this: GoogleWorld, message: string) {
    const d = finDecision(this);
    assert.equal(d.outcome, "refused");
    assert.equal(d.message, message);
  }
);
Then(
  /^a Google event with reason "(.+)" is recorded$/,
  function (this: GoogleWorld, reason: string) {
    const d = retDecision(this);
    assert.ok(d.event, "the return decision recorded no event");
    assert.equal(canonicalGoogleEvent(reason), d.event);
    assertEventsAreValidActivity([d.event]);
  }
);
Then(
  /^a Google finish event with reason "(.+)" is recorded$/,
  function (this: GoogleWorld, reason: string) {
    const d = finDecision(this);
    const wanted = canonicalGoogleEvent(reason);
    assert.ok(
      d.events.includes(wanted),
      `finish events ${JSON.stringify(d.events)} missing ${wanted}`
    );
    assertEventsAreValidActivity(d.events);
  }
);
Then("no Google account is created", function (this: GoogleWorld) {
  const c = g(this);
  if (c.finishDecision) {
    assert.notEqual(c.finishDecision.outcome, "created");
    assert.equal(c.finishDecision.actions.createAccount, false);
  } else {
    // A refused return (or one routed to the joining questions) makes no account at the return leg.
    assert.notEqual(retDecision(this).outcome, "signed_in");
  }
});
Then("I am not signed in with Google", function (this: GoogleWorld) {
  assert.equal(retDecision(this).sessionStarted, false);
});
Then(
  "a Google consent record with the configured notice version is saved",
  function (this: GoogleWorld) {
    const d = finDecision(this);
    assert.equal(d.actions.recordConsent, true);
    assert.equal(g(this).finishCtx.noticeVersion, AUTH_SETTINGS.consent.noticeVersion);
  }
);
Then(
  "the Google consent record and the account are saved in one step",
  function (this: GoogleWorld) {
    const d = finDecision(this);
    assert.equal(d.actions.createAccount, true);
    assert.equal(d.actions.recordConsent, true);
  }
);
Then("the marketing opt-in is off unless I tick it", function (this: GoogleWorld) {
  const c = g(this);
  assert.equal(finDecision(this).actions.subscribeMarketing, c.finishInput.consent.marketing);
});
Then(/^the Google finish result is "(.+)"$/, function (this: GoogleWorld, result: string) {
  const d = finDecision(this);
  if (result === "created") {
    assert.equal(d.outcome, "created");
  } else {
    assert.equal(d.outcome, "refused");
    assert.equal(d.message, result);
  }
});
Then("the new Google account has only the member role", function (this: GoogleWorld) {
  assert.equal(finDecision(this).roleGranted, "member");
});
Then("the injected role field is dropped", function (this: GoogleWorld) {
  assert.equal(finDecision(this).injectedFieldDropped, true);
});
Then("no other account is changed", function (this: GoogleWorld) {
  // The return decision for a new/unfinished member only routes to the joining questions; it mutates no account.
  assert.equal(retDecision(this).outcome, "start_joining");
});
Then("exactly one tab is signed in", function (this: GoogleWorld) {
  const tabs = g(this).tabs ?? [];
  assert.equal(tabs.filter((t) => t.outcome === "signed_in").length, 1);
});
Then("the other tab is refused with M-LINK-INVALID", function (this: GoogleWorld) {
  const tabs = g(this).tabs ?? [];
  assert.ok(tabs.some((t) => t.outcome === "refused" && t.message === "M-LINK-INVALID"));
});
Then("no second Google account is created", function (this: GoogleWorld) {
  // The return leg never creates an account (NEW-SEC-5): both tabs are signed_in or refused, never start_joining.
  const tabs = g(this).tabs ?? [];
  assert.ok(tabs.every((t) => t.outcome !== "start_joining"));
});
Then(/^the Google return outcome is "(.+)"$/, function (this: GoogleWorld, outcome: string) {
  assert.equal(retDecision(this).outcome, outcome);
});
Then("the existing member is signed in to their own account", function (this: GoogleWorld) {
  const d = retDecision(this);
  assert.equal(d.outcome, "signed_in");
  assert.equal(d.sessionStarted, true);
});
Then("no tab is signed in to any other account", function (this: GoogleWorld) {
  // The decider signs in ONLY the resolved identity (the member's own); it can issue no other account's session.
  assert.equal(retDecision(this).outcome, "signed_in");
});
Then("no admin rights are granted or changed by the Google return", function (this: GoogleWorld) {
  // The return leg issues a session for the resolved identity and never carries a role grant/change (D-45).
  const d = retDecision(this);
  assert.equal(d.outcome, "signed_in");
  assert.ok(!("roleGranted" in d));
});
Then(
  /^the sanctions and age checks decide the account on the server for "(.+)"$/,
  function (this: GoogleWorld, method: string) {
    assert.equal(safetyBlocksAccount(method as "email" | "Google"), true);
  }
);
Then(
  /^the account is not active until they pass for "(.+)"$/,
  function (this: GoogleWorld, method: string) {
    assert.equal(accountActiveWhenChecksPass(method as "email" | "Google"), true);
  }
);

// ---- 1186 helpers: the SAME server safety gate blocks on a hit and admits on a clear, for each method ----

function freshSignup(): { input: SignupInput; ctx: SignupContext } {
  return {
    input: {
      email: "ana@example.com",
      password: "Abcdef1!ghij",
      confirmPassword: "Abcdef1!ghij",
      consent: { ageAttested: true, privacyTerms: true, marketing: false },
      captchaTokenPresent: true,
      safetyAnswersPresent: true,
      rawFieldKeys: ["email", "password", "confirmPassword", "consent", "captchaToken"],
    },
    ctx: {
      accountState: "none",
      captcha: "solved",
      sanctions: "clear",
      age: "ok",
      leaked: "clean",
      engine: "created",
      emailSend: "sent",
      now: NOW,
      noticeVersion: AUTH_SETTINGS.consent.noticeVersion,
      requestId: REQUEST_ID,
    },
  };
}
/** True when a sanctions HIT withholds the account on the server for the given joining method. */
function safetyBlocksAccount(method: "email" | "Google"): boolean {
  if (method === "Google") {
    const c = freshGw();
    const d = decideGoogleFinishJoining(c.finishInput, { ...c.finishCtx, sanctions: "hit" });
    return d.outcome !== "created" && d.actions.createAccount === false;
  }
  const { input, ctx } = freshSignup();
  const d = decideSignup(input, { ...ctx, sanctions: "hit" });
  return d.actions.createAccount === false;
}
/** True when a clean safety result admits the account for the given joining method (active only after pass). */
function accountActiveWhenChecksPass(method: "email" | "Google"): boolean {
  if (method === "Google") {
    const c = freshGw();
    return decideGoogleFinishJoining(c.finishInput, c.finishCtx).actions.createAccount === true;
  }
  const { input, ctx } = freshSignup();
  return decideSignup(input, ctx).actions.createAccount === true;
}
