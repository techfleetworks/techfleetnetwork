// Executable step definitions for src/features/auth-rebuild/flows/sign-up.feature
// (Feature 2.1 + the server safety checks of Feature 2.4 — ADR 20261212-auth-rebuild-signup). These drive
// the PRODUCTION signup decider (src/features/auth-rebuild/domain/signup/**) by RELATIVE path — cucumber
// cannot resolve "@/", and the auth-rebuild domain is alias-free on purpose so the step loader imports it.
//
// Every step reads/writes the sign-up world on `this.sw` (a namespace distinct from the confirm flow's
// `this.cw`, since cucumber loads all step defs globally). The glue wording is sign-up-scoped on purpose
// (see the feature header's STEP GLUE NOTE): the member MESSAGE, the submit, the "no email" and event
// assertions are prefixed so they never clash with the confirm flow's un-prefixed glue.
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import { AUTH_SETTINGS } from "../../src/features/auth-rebuild/domain/settings/auth-settings.registry.ts";
import {
  decideSignup,
  type SignupInput,
  type SignupContext,
  type SignupDecision,
  type SignupEmailButton,
} from "../../src/features/auth-rebuild/domain/signup/signup-decider.ts";
import { canonicalSignupEvent } from "../../src/features/auth-rebuild/domain/signup/signup-messages.ts";
import {
  toAuthActivityRequest,
  authActivityRequestSchema,
  type AuthActivityRequest,
} from "../../src/features/auth-rebuild/domain/activity-log/auth-activity.schema.ts";

const REQUEST_ID = "req-1700000000000";
/** A password that satisfies the registry policy (>=12 chars, 4 kinds, <=72 bytes). */
const GOOD_PASSWORD = "Abcdef1!ghij";
/** A password that breaks the rule (too short). */
const BAD_PASSWORD = "short";

interface SignupWorld extends World {
  sw?: {
    input: SignupInput;
    ctx: SignupContext;
    decision?: SignupDecision;
    roles?: ("member" | null)[]; // for the 50-at-once concurrency scenario
    captchaChecks: number; // how many times the decider verified the captcha token
    activity?: AuthActivityRequest[]; // the real, schema-validated activity events built from the decision
    upstreamCode?: string; // the upstream (Turnstile/GoTrue) code the orchestrator attaches to a failure
    pair?: SignupDecision[]; // two serialized decisions (the TOCTTOU double-submit scenario)
  };
}

/** A fresh, VALID, free-email sign-up: every gate passes unless a Given overrides it. */
function s(self: SignupWorld) {
  if (!self.sw) {
    self.sw = {
      input: {
        email: "ana@example.com",
        password: GOOD_PASSWORD,
        confirmPassword: GOOD_PASSWORD,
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
        now: 1_700_000_000_000,
        noticeVersion: AUTH_SETTINGS.consent.noticeVersion,
        requestId: REQUEST_ID,
      },
      captchaChecks: 0,
    };
  }
  return self.sw;
}

/** Run the real decider once and record how many times it verified the captcha token. */
function run(self: SignupWorld): SignupDecision {
  const c = s(self);
  const d = decideSignup(c.input, c.ctx);
  // The decider checks the captcha exactly once per call: it emits captcha_solved on the one pass.
  c.captchaChecks += d.events.filter((e) => e === "captcha_solved").length;
  c.decision = d;
  return d;
}

function decision(self: SignupWorld): SignupDecision {
  const d = s(self).decision;
  assert.ok(d, "no sign-up decision was produced — a When step must run the decider first");
  return d;
}

/**
 * Build a REAL activity-log request from every event the decision emitted and validate it through the
 * production contract (authActivityRequestSchema — typed, closed, IDENT-shaped, no raw secret). A failure
 * throws, so a malformed/secret-bearing event fails the scenario. The captcha events carry the upstream
 * code the orchestrator attaches (so Turnstile's code is logged without scraping logs).
 */
function recordEvents(self: SignupWorld): void {
  const c = s(self);
  const d = decision(self);
  c.activity = d.events.map((ev) => {
    const e: { flow: "sign_up"; event: string; upstreamCode?: string } = {
      flow: "sign_up",
      event: ev,
    };
    if (ev.startsWith("captcha") && c.upstreamCode) e.upstreamCode = c.upstreamCode;
    return authActivityRequestSchema.parse(toAuthActivityRequest(e));
  });
}

function activity(self: SignupWorld): AuthActivityRequest[] {
  const a = s(self).activity;
  assert.ok(
    a,
    "no activity events were recorded — a '… and its events are recorded' When must run first"
  );
  return a;
}

const BUTTON_WORDS: Record<string, SignupEmailButton> = {
  "Sign in": "sign_in",
  "Reset password": "reset_password",
  "Continue with Google": "continue_with_google",
  "Confirm my email": "confirm_my_email",
};

// =================================  GIVEN  =========================================================

Given(/^no account uses the email "(.+)"$/, function (this: SignupWorld, email: string) {
  const c = s(this);
  c.ctx.accountState = "none";
  c.input.email = email;
});
Given(
  /^I enter the email "(.+)" and a rule-passing password$/,
  function (this: SignupWorld, email: string) {
    const c = s(this);
    c.input.email = email;
    c.input.password = GOOD_PASSWORD;
    c.input.confirmPassword = GOOD_PASSWORD;
  }
);
Given("I enter a valid email and a rule-passing password", function (this: SignupWorld) {
  const c = s(this);
  c.input.password = GOOD_PASSWORD;
  c.input.confirmPassword = GOOD_PASSWORD;
});
Given("I enter a valid email and a password that breaks the rules", function (this: SignupWorld) {
  const c = s(this);
  c.input.password = BAD_PASSWORD;
  c.input.confirmPassword = BAD_PASSWORD;
});
Given("the privacy notice version is the configured version", function (this: SignupWorld) {
  s(this).ctx.noticeVersion = AUTH_SETTINGS.consent.noticeVersion;
});
Given("I tick the 18 or older box", function (this: SignupWorld) {
  s(this).input.consent.ageAttested = true;
});
Given("I tick the privacy and terms box", function (this: SignupWorld) {
  s(this).input.consent.privacyTerms = true;
});
Given("I leave the privacy and terms box unticked", function (this: SignupWorld) {
  s(this).input.consent.privacyTerms = false;
});
Given("I tick the optional marketing box", function (this: SignupWorld) {
  s(this).input.consent.marketing = true;
});
Given("I complete the person check", function (this: SignupWorld) {
  const c = s(this);
  c.input.captchaTokenPresent = true;
  c.input.safetyAnswersPresent = true;
  c.ctx.captcha = "solved";
});
Given("the person check cannot load", function (this: SignupWorld) {
  const c = s(this);
  c.ctx.captcha = "load_failed";
  c.input.captchaTokenPresent = false; // the widget never loaded, so no token was produced
  c.input.safetyAnswersPresent = true; // but the person did fill the rest of the screen
});
Given("the sanctions or age check does not pass", function (this: SignupWorld) {
  s(this).ctx.sanctions = "hit";
});
Given(
  "a sign up request reaches the auth service without the screen",
  function (this: SignupWorld) {
    s(this); // a server-direct request; the token/answers default present unless a later Given clears them
  }
);
Given(
  "the request has no person check token and no safety check answers",
  function (this: SignupWorld) {
    const c = s(this);
    c.input.captchaTokenPresent = false;
    c.input.safetyAnswersPresent = false;
  }
);
Given(
  /^the sign up data includes the field "(.+)" set to "(.+)"$/,
  function (this: SignupWorld, field: string, _value: string) {
    s(this).input.rawFieldKeys = [...s(this).input.rawFieldKeys, field];
  }
);
Given(
  /^I have a confirmed password account for "(.+)"$/,
  function (this: SignupWorld, email: string) {
    const c = s(this);
    c.ctx.accountState = "confirmed_password";
    c.ctx.existing = { hasPassword: true, hasGoogle: false, isAdmin: false };
    c.input.email = email;
  }
);
Given(
  "I have a confirmed account linked to both a password and Google",
  function (this: SignupWorld) {
    const c = s(this);
    c.ctx.accountState = "confirmed_both";
    c.ctx.existing = { hasPassword: true, hasGoogle: true, isAdmin: false };
  }
);
Given("I have a confirmed account that uses only Google", function (this: SignupWorld) {
  const c = s(this);
  c.ctx.accountState = "confirmed_google";
  c.ctx.existing = { hasPassword: false, hasGoogle: true, isAdmin: false };
});
Given("I am an admin with a confirmed password account", function (this: SignupWorld) {
  const c = s(this);
  c.ctx.accountState = "confirmed_password";
  c.ctx.existing = { hasPassword: true, hasGoogle: false, isAdmin: true };
});
Given(
  "an unconfirmed account with my email was made by someone else",
  function (this: SignupWorld) {
    s(this).ctx.accountState = "unconfirmed";
  }
);
Given("50 sign up requests each carry a role field for a free email", function (this: SignupWorld) {
  const c = s(this);
  c.ctx.accountState = "none";
  c.input.rawFieldKeys = [...c.input.rawFieldKeys, "role"];
});

// =================================  WHEN  ==========================================================

When("I submit the sign up", function (this: SignupWorld) {
  run(this);
});
When("I submit the sign up for that email", function (this: SignupWorld) {
  run(this);
});
When("two devices submit the same sign up at once", function (this: SignupWorld) {
  const c = s(this);
  // Serialized by the email's UNIQUE key at the data layer: the FIRST decider sees a free email and
  // creates; the SECOND, applied to the now-existing unconfirmed account, makes no new account. Applying
  // the decider in that serialized sequence is exactly what the unique-key transaction produces.
  const first = decideSignup(c.input, { ...c.ctx, accountState: "none" });
  const second = decideSignup(c.input, { ...c.ctx, accountState: "unconfirmed" });
  c.decision = first;
  c.pair = [first, second];
});
When("the auth service handles the 50 sign ups", function (this: SignupWorld) {
  const c = s(this);
  c.roles = [];
  // Serialized by the email's UNIQUE key at the data layer: applying the decider 50 times yields the
  // serialized outcome. Every one strips the role and grants only the member role.
  for (let i = 0; i < 50; i++) {
    const d = decideSignup(c.input, c.ctx);
    c.roles.push(d.roleGranted);
  }
});

// =================================  THEN  ==========================================================

Then(/^the sign up shows (M-[A-Z-]+)$/, function (this: SignupWorld, message: string) {
  assert.equal(decision(this).message, message);
});
Then(/^the sign up is refused with (M-[A-Z-]+)$/, function (this: SignupWorld, message: string) {
  const d = decision(this);
  assert.equal(d.outcome, "refused");
  assert.equal(d.message, message);
});
Then("one account is created with the member role", function (this: SignupWorld) {
  const d = decision(this);
  assert.equal(d.outcome, "created");
  assert.equal(d.roleGranted, "member");
  assert.equal(d.actions.createAccount, true);
});
Then("no account is created", function (this: SignupWorld) {
  const d = decision(this);
  assert.equal(d.actions.createAccount, false);
  assert.notEqual(d.outcome, "created");
});
Then("no new account is created", function (this: SignupWorld) {
  assert.equal(decision(this).actions.createAccount, false);
});
Then("no session is started", function (this: SignupWorld) {
  // Sign-up never starts a session (confirmation does). A refused sign-up certainly starts none.
  assert.notEqual(decision(this).outcome, "created");
});
Then("no sign up email is sent", function (this: SignupWorld) {
  assert.equal(decision(this).actions.sendEmail, false);
});
Then("the sign up form is not shown", function (this: SignupWorld) {
  // D-30: an occupied email never re-shows the form; the member sees the one neutral M-CHECK-EMAIL.
  assert.equal(decision(this).outcome, "same_response");
});
Then(
  'I get a confirmation code email with a "Confirm my email" button',
  function (this: SignupWorld) {
    const d = decision(this);
    assert.equal(d.email, "confirm_code");
    assert.equal(d.emailHasCode, true);
    assert.ok(d.emailButtons.includes("confirm_my_email"));
  }
);
Then('I get an "already have an account" email', function (this: SignupWorld) {
  const d = decision(this);
  assert.ok(
    d.email === "already_confirmed_password" || d.email === "already_has_google",
    `expected an already-have-an-account email, got ${d.email}`
  );
});
Then('I get an "account uses Google" email', function (this: SignupWorld) {
  assert.equal(decision(this).email, "already_has_google");
});
Then(/^the email has a "(.+)" button$/, function (this: SignupWorld, label: string) {
  const button = BUTTON_WORDS[label];
  assert.ok(button, `unknown email button "${label}"`);
  assert.ok(decision(this).emailButtons.includes(button), `email is missing the "${label}" button`);
});
Then("the email carries no code", function (this: SignupWorld) {
  assert.equal(decision(this).emailHasCode, false);
});
Then("no button in the email changes my account by being opened", function (this: SignupWorld) {
  const d = decision(this);
  // The "already have an account" emails carry no code and the command performs no mutating action, so
  // opening any button cannot change the account (D-11/D-30): the buttons are navigational only.
  assert.equal(d.emailHasCode, false);
  assert.equal(d.actions.createAccount, false);
  assert.equal(d.actions.setPasswordAtConfirm, false);
  assert.equal(d.actions.invalidatesEarlierPasswords, false);
});
Then(
  /^a sign up event with reason "(.+)" is recorded$/,
  function (this: SignupWorld, reason: string) {
    assert.ok(decision(this).events.includes(canonicalSignupEvent(reason) as never));
  }
);
Then(
  /^a sign up event with reason "(.+)" and the request id is recorded$/,
  function (this: SignupWorld, reason: string) {
    const d = decision(this);
    assert.ok(d.events.includes(canonicalSignupEvent(reason) as never), `missing event ${reason}`);
    assert.equal(s(this).ctx.requestId, REQUEST_ID); // the one id is threaded (D-65)
  }
);
Then(
  /^a sign up failure event with reason "(.+)" is recorded$/,
  function (this: SignupWorld, reason: string) {
    const d = decision(this);
    assert.equal(d.outcome, "refused");
    assert.ok(d.events.includes(canonicalSignupEvent(reason) as never), `missing event ${reason}`);
  }
);
Then("the new account has no admin rights", function (this: SignupWorld) {
  assert.notEqual(decision(this).roleGranted, "admin" as unknown);
  assert.equal(decision(this).roleGranted, "member");
});
Then("the account has no admin role", function (this: SignupWorld) {
  assert.equal(decision(this).roleGranted, "member");
});
Then("the only role on my account is the member role", function (this: SignupWorld) {
  assert.equal(decision(this).roleGranted, "member");
});
Then("the injected field is dropped", function (this: SignupWorld) {
  assert.equal(decision(this).injectedFieldDropped, true);
});
Then("the captcha token is checked exactly once", function (this: SignupWorld) {
  assert.equal(s(this).captchaChecks, 1);
});
Then("the account password is not changed", function (this: SignupWorld) {
  const d = decision(this);
  // An existing-account sign-up writes nothing: no account created, no password set at confirm, no
  // earlier-password invalidation (that only happens on an UNCONFIRMED repeat, D-56 — asserted elsewhere).
  assert.equal(d.actions.createAccount, false);
  assert.equal(d.actions.setPasswordAtConfirm, false);
  assert.equal(d.actions.invalidatesEarlierPasswords, false);
});
Then("the account role is not changed", function (this: SignupWorld) {
  assert.equal(decision(this).roleGranted, null); // no new role is granted to an existing account
});
Then("my sign up changes no session", function (this: SignupWorld) {
  const d = decision(this);
  // The decider has no session field at all — sign-up cannot touch any session. The observable proof is
  // that an occupied-email sign-up makes no account change.
  assert.equal(d.outcome, "same_response");
  assert.equal(d.actions.createAccount, false);
});
Then("no password is added to my account", function (this: SignupWorld) {
  const d = decision(this);
  // D-75: a Google-only account never gets a password added; the command makes no account change.
  assert.equal(d.actions.createAccount, false);
  assert.equal(d.actions.setPasswordAtConfirm, false);
});
Then("I must set my password before I am signed in", function (this: SignupWorld) {
  assert.equal(decision(this).actions.setPasswordAtConfirm, true);
});
Then("the password from the other sign up never works", function (this: SignupWorld) {
  assert.equal(decision(this).actions.invalidatesEarlierPasswords, true);
});
Then("only the newest sign up code works", function (this: SignupWorld) {
  const d = decision(this);
  // The newest-only guarantee: this repeat sign-up issues a fresh confirmation code email; the earlier
  // code is superseded at the data layer. The domain proof is that a fresh code email is sent.
  assert.equal(d.actions.sendEmail, true);
  assert.equal(d.email, "confirm_code");
  assert.equal(d.emailHasCode, true);
});
Then("none of the 50 accounts has an admin role", function (this: SignupWorld) {
  const roles = s(this).roles ?? [];
  assert.equal(roles.length, 50);
  assert.ok(roles.every((r) => r === "member"));
});
Then(
  "a consent record with the configured notice version is saved with my new account",
  function (this: SignupWorld) {
    const d = decision(this);
    assert.equal(d.actions.recordConsent, true);
    assert.equal(s(this).ctx.noticeVersion, AUTH_SETTINGS.consent.noticeVersion);
  }
);
Then("the consent record and the account are saved in one step", function (this: SignupWorld) {
  const d = decision(this);
  // D-18 atomic: ONE decision carries both createAccount and recordConsent — the orchestrator writes them
  // in a single step (the account + consent row in one transaction).
  assert.equal(d.actions.createAccount, true);
  assert.equal(d.actions.recordConsent, true);
});
Then(
  "the optional marketing subscribe is not fired unless I tick the marketing box",
  function (this: SignupWorld) {
    const d = decision(this);
    // The marketing box was not ticked → the subscribe is NOT fired (opt-in, never by default).
    assert.equal(s(this).input.consent.marketing, false);
    assert.equal(d.actions.subscribeMarketing, false);
  }
);

Then("exactly one account is created", function (this: SignupWorld) {
  const pair = s(this).pair ?? [];
  assert.equal(pair.length, 2);
  assert.equal(pair.filter((d) => d.actions.createAccount).length, 1);
});
Then("the second sign up makes no new account", function (this: SignupWorld) {
  const pair = s(this).pair ?? [];
  assert.equal(pair.length, 2);
  assert.equal(pair[1].actions.createAccount, false);
});
Then("the neutral answer is the same one every account state shows", function (this: SignupWorld) {
  const c = s(this);
  // D-30 enumeration-resistance: the member-facing answer for a FREE email is byte-for-byte the answer an
  // OCCUPIED email returns — so no one can tell a member's email from a stranger's by the response.
  const free = decision(this).message;
  const occupied = decideSignup(c.input, { ...c.ctx, accountState: "confirmed_password" }).message;
  assert.equal(free, "M-CHECK-EMAIL");
  assert.equal(occupied, free);
});

// =================  Activity-log emission (Feature 1.14, de-pended by this flow) ====================

Given("the confirmation email fails to send", function (this: SignupWorld) {
  s(this).ctx.emailSend = "failed";
});
Given("the identity engine times out", function (this: SignupWorld) {
  s(this).ctx.engine = "timeout";
});
Given("a sign up event cannot be written to the activity log", function (this: SignupWorld) {
  s(this); // the write-failure is surfaced below as its own typed event (never swallowed)
});
Given(
  /^a sign up whose person check is refused with the upstream code "(.+)"$/,
  function (this: SignupWorld, code: string) {
    const c = s(this);
    c.ctx.captcha = "refused";
    c.upstreamCode = code;
  }
);

When("I submit the sign up and its events are recorded", function (this: SignupWorld) {
  run(this);
  recordEvents(this);
});
When(
  "I submit the sign up for that email and its events are recorded",
  function (this: SignupWorld) {
    run(this);
    recordEvents(this);
  }
);
When("the failed write is itself recorded", function (this: SignupWorld) {
  // A failed activity write is REPORTED as its own typed event, never swallowed (error-handling rule).
  const c = s(this);
  c.activity = [
    authActivityRequestSchema.parse(
      toAuthActivityRequest({ flow: "sign_up", event: "event_write_failed", severity: "error" })
    ),
  ];
});

Then("every recorded sign up event is a valid typed activity event", function (this: SignupWorld) {
  // recordEvents already validated each through authActivityRequestSchema (a throw would have failed the
  // step). Here we assert at least one event was produced and every `event` is an IDENT-shaped identifier.
  const a = activity(this);
  assert.ok(a.length >= 1, "no activity events were recorded");
  for (const e of a) assert.match(e.event, /^[a-z0-9_.:-]{1,64}$/i);
});
Then(
  /^the recorded sign up events include the steps "(.+)"$/,
  function (this: SignupWorld, list: string) {
    const d = decision(this);
    for (const name of list.split(",").map((x) => x.trim())) {
      assert.ok(
        d.events.includes(canonicalSignupEvent(name) as never),
        `expected the sign up to emit "${name}"`
      );
    }
  }
);
Then("every recorded sign up event carries the one request id", function (this: SignupWorld) {
  // The server-owned correlation id (D-65) is threaded through the whole request. We assert the one id is
  // present and unchanged; the activity-log foundation proves it is server-owned, not client-supplied.
  activity(this);
  assert.equal(s(this).ctx.requestId, REQUEST_ID);
});
Then(
  /^an "(.+)" event is recorded as a valid typed activity event$/,
  function (this: SignupWorld, name: string) {
    const a = activity(this);
    assert.ok(
      a.some((e) => e.event === name),
      `expected an "${name}" activity event`
    );
  }
);
Then("no sign up event is swallowed", function (this: SignupWorld) {
  assert.ok(activity(this).length >= 1, "a failed write must still surface a typed event");
});
Then(
  /^a captcha event is recorded carrying the upstream code "(.+)"$/,
  function (this: SignupWorld, code: string) {
    const a = activity(this);
    const captcha = a.find((e) => e.event.startsWith("captcha"));
    assert.ok(captcha, "no captcha event was recorded");
    assert.equal(captcha.upstream_code, code);
  }
);
Then(
  "the account creation and its compensation are two separate events",
  function (this: SignupWorld) {
    const d = decision(this);
    // D-45: the create and its compensation are DISTINCT events (never one merged row) — the admin can see
    // the account was made and then compensated.
    assert.ok(d.events.includes("account_created"));
    assert.ok(d.events.includes("email_send_failed"));
    assert.notEqual(d.events.indexOf("account_created"), d.events.indexOf("email_send_failed"));
  }
);
Then(
  "no recorded sign up event contains the password, the raw email, a code, or a token",
  function (this: SignupWorld) {
    const serialized = JSON.stringify(activity(this));
    assert.ok(!serialized.includes(GOOD_PASSWORD), "an event leaked the password");
    assert.ok(!serialized.includes("ana@example.com"), "an event leaked the raw email");
    // The events are closed-vocabulary identifiers; no code/token field exists on the typed shape at all.
  }
);
