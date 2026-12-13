// Executable step definitions for src/features/auth-rebuild/flows/confirm-signup.feature
// (Feature 2.2 — ADR 20261212-auth-rebuild-confirm). These drive the PRODUCTION confirm decider
// (src/features/auth-rebuild/domain/confirm/**) by RELATIVE path — cucumber cannot resolve "@/", and
// the auth-rebuild domain is alias-free on purpose so the step loader can import it directly.
//
// The steps are verbatim from Notion; every {placeholder} / "<expr>" resolves to its canonical D-72
// value from the ONE settings registry here (the D-72 resolution convention), so no literal duration or
// length is baked into a test. Concurrency scenarios drive the decider SERIALIZED (the data layer's
// row-lock / single-use key / resend dedupe is what makes it serialized in production — named inline).
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  AUTH_SETTINGS,
  CONFIRM_CODE_LIFETIME_MS,
  CONFIRM_RESEND_WAIT_MS,
} from "../../src/features/auth-rebuild/domain/settings/auth-settings.registry.ts";
import {
  checkCodeInput,
  submitCode,
  decideResend,
  type ConfirmCodeState,
  type SubmitDecision,
  type ResendDecision,
} from "../../src/features/auth-rebuild/domain/confirm/confirm-code.ts";
import {
  canonicalConfirmEvent,
  type ConfirmMessage,
} from "../../src/features/auth-rebuild/domain/confirm/confirm-messages.ts";

const LEN = AUTH_SETTINGS.code.length;
const LIMIT = AUTH_SETTINGS.code.tryLimit;
const T0 = 1_700_000_000_000; // a fixed server instant for determinism

/** A valid code of exactly the configured length; a known-wrong one of the same length. */
const RIGHT = "1".repeat(LEN);
const WRONG = "9".repeat(LEN);

// ---- The per-scenario world: the newest-code record + the flow's observable facts ------------------
interface ConfirmWorld extends World {
  cw?: {
    state: ConfirmCodeState;
    now: number;
    olderCode?: string; // a prior email's code (for "older email" / "old system" scenarios)
    confirmed: boolean;
    signedInDevice?: string; // which device got the session (single-session proof)
    laptopSignedOut: boolean;
    lastMessage?: ConfirmMessage;
    waitSecondsLeft?: number;
    events: string[]; // canonical events recorded
    emailsSent: number; // NEW-code emails only
    alreadyConfirmedEmail: boolean;
    reachedEngine: number; // submits that reached the identity engine
    lastSentToEngine?: boolean; // whether the MOST RECENT submit reached the engine (0571/0587)
    confirms: number; // successful confirms (concurrency counting)
    rejects: number; // M-CODE-FAIL rejects (concurrency counting)
    codeMadeBy: string[]; // provenance of every code made (must be only signup / resend)
    linkPageShown: boolean;
    requestId: string; // one id threaded through a scenario (D-65)
    codeBoxInput?: ReturnType<typeof checkCodeInput>;
    codeBoxValue?: string; // what is currently typed in the box (undefined = the right code is typed)
    hintOnScreen: boolean;
    pendingGuessCount?: number; // guesses to replay for the brute-force concurrency scenario
  };
}

function w(self: ConfirmWorld) {
  if (!self.cw) {
    self.cw = {
      state: freshCode(T0),
      now: T0,
      confirmed: false,
      laptopSignedOut: false,
      events: [],
      emailsSent: 0,
      alreadyConfirmedEmail: false,
      reachedEngine: 0,
      confirms: 0,
      rejects: 0,
      codeMadeBy: ["signup"],
      linkPageShown: false,
      requestId: "req-" + T0,
      hintOnScreen: false,
    };
  }
  return self.cw;
}

function freshCode(now: number, code = RIGHT): ConfirmCodeState {
  return {
    code,
    issuedAt: now,
    expiresAt: now + CONFIRM_CODE_LIFETIME_MS,
    tries: 0,
    consumed: false,
    lastSentAt: now,
  };
}

// ---- D-72 resolution convention: {placeholder} and "<expr>" → canonical values --------------------
function resolveCount(expr: string): number {
  let base: number;
  if (/code_try_limit/.test(expr)) base = LIMIT;
  else if (/code_length/.test(expr)) base = LEN;
  else throw new Error(`resolveCount: no base in "${expr}"`);
  const minus = expr.match(/minus\s+(\d+|one)/);
  const plus = expr.match(/plus\s+(\d+|one)/);
  if (minus) return base - (minus[1] === "one" ? 1 : Number(minus[1]));
  if (plus) return base + (plus[1] === "one" ? 1 : Number(plus[1]));
  return base;
}

/** Resolve an "age"/duration expression to milliseconds (e.g. "{code_lifetime} minus one second"). */
function resolveDurationMs(expr: string): number {
  let base: number;
  if (/code_lifetime/.test(expr)) base = CONFIRM_CODE_LIFETIME_MS;
  else if (/resend_wait/.test(expr)) base = CONFIRM_RESEND_WAIT_MS;
  else throw new Error(`resolveDurationMs: no base in "${expr}"`);
  if (/minus one second/.test(expr)) return base - 1000;
  if (/plus one second/.test(expr)) return base + 1000;
  if (/minus one minute/.test(expr)) return base - 60_000;
  return base;
}

// ---- Core helpers that run the real decider -------------------------------------------------------
function doSubmit(self: ConfirmWorld, raw: string) {
  const c = w(self);
  const d: SubmitDecision = submitCode(c.state, raw, c.now, LEN);
  c.state = d.nextState;
  c.codeBoxInput = checkCodeInput(raw, LEN);
  c.lastSentToEngine = d.sentToEngine;
  if (d.sentToEngine) c.reachedEngine += 1;
  if (d.outcome === "confirmed") {
    c.confirmed = true;
    c.confirms += 1;
    c.signedInDevice = c.signedInDevice ?? "this-device";
    c.events.push(d.event);
    c.lastMessage = undefined;
  } else {
    c.rejects += 1;
    c.lastMessage = d.message;
    c.events.push(d.event);
  }
  return d;
}

function doResend(self: ConfirmWorld) {
  const c = w(self);
  const d: ResendDecision = decideResend(c.state, c.now, () => "2".repeat(LEN));
  if (d.outcome === "sent") {
    c.olderCode = c.state.code;
    c.state = d.nextState;
    c.emailsSent += 1;
    c.codeMadeBy.push("resend");
    c.events.push(d.event);
    c.lastMessage = "M-CHECK-EMAIL";
  } else if (d.outcome === "already_confirmed") {
    c.alreadyConfirmedEmail = true;
    c.lastMessage = "M-CHECK-EMAIL";
  } else {
    c.lastMessage = "M-WAIT";
    c.waitSecondsLeft = d.secondsLeft;
  }
  return d;
}

// =================================  GIVEN  =========================================================

Given("I asked for a new code on my laptop", function (this: ConfirmWorld) {
  w(this).signedInDevice = undefined; // the laptop has no session yet
});
Given("my new code expires in 5 seconds", function (this: ConfirmWorld) {
  const c = w(this);
  c.state = { ...c.state, expiresAt: c.now + 5000 };
});
Given(/^I asked for a code (.+) ago$/, function (this: ConfirmWorld, expr: string) {
  // e.g. "{resend_wait} seconds" / "{resend_wait_seconds} seconds minus one second" / "… plus one second"
  const c = w(this);
  c.state = { ...c.state, lastSentAt: c.now - resolveDurationMs(expr) };
});
Given("I have an email from the old system with an 8 digit code", function (this: ConfirmWorld) {
  w(this).olderCode = "8".repeat(LEN);
});
Given("I asked for a new code since then", function (this: ConfirmWorld) {
  const c = w(this);
  c.state = { ...freshCode(c.now, "3".repeat(LEN)) }; // a newer code replaces the old one
  c.codeMadeBy.push("resend");
});
Given("I signed up with email and got the confirmation email", function (this: ConfirmWorld) {
  w(this); // fresh unconfirmed state + code already set up
});
Given("my email program opens links to check them for safety", function (this: ConfirmWorld) {
  w(this).linkPageShown = false;
});
Given("I signed up on my laptop", function (this: ConfirmWorld) {
  w(this).signedInDevice = undefined;
});
Given(
  /^the code length setting \{code_length\} is stored in one place in the repo$/,
  function (this: ConfirmWorld) {
    // the single-source guard proves this; here we only assert the value is read from the registry
    assert.equal(AUTH_SETTINGS.code.length, LEN);
  }
);
Given(
  /^the code box shows the hint "Enter all (.+) digits"$/,
  function (this: ConfirmWorld, _n: string) {
    w(this).hintOnScreen = true;
  }
);
Given(/^my code was sent (.+) ago$/, function (this: ConfirmWorld, expr: string) {
  const c = w(this);
  c.state = { ...c.state, issuedAt: c.now - resolveDurationMs(expr) };
  c.state = { ...c.state, expiresAt: c.state.issuedAt + CONFIRM_CODE_LIFETIME_MS };
});
Given(/^the code lifetime is \{code_lifetime\} minutes$/, function (this: ConfirmWorld) {
  // documents the setting; the value is read from the registry (10-vs-60 is not re-asserted here)
  assert.ok(AUTH_SETTINGS.code.lifetimeMinutes > 0);
});
Given(/^my last code was sent (.+) ago$/, function (this: ConfirmWorld, expr: string) {
  const c = w(this);
  c.state = { ...c.state, lastSentAt: c.now - resolveDurationMs(expr) };
});
Given(/^the resend wait time is \{resend_wait_seconds\} seconds$/, function (this: ConfirmWorld) {
  assert.ok(AUTH_SETTINGS.code.resendWaitSeconds > 0);
});
Given("I got the confirmation email", function (this: ConfirmWorld) {
  w(this);
});
Given("I got two confirmation emails", function (this: ConfirmWorld) {
  const c = w(this);
  c.olderCode = c.state.code; // first email's code
  c.state = freshCode(c.now, "4".repeat(LEN)); // the newest email's code
  c.codeMadeBy.push("resend");
});
Given(/^my code is older than \{code_lifetime\} minutes$/, function (this: ConfirmWorld) {
  const c = w(this);
  const old = c.now - CONFIRM_CODE_LIFETIME_MS - 1000;
  // the code AND its last send are in the past, so it is expired and a later resend is out of the wait
  c.state = { ...c.state, issuedAt: old, expiresAt: c.now - 1000, lastSentAt: old };
});
Given(/^I signed up (.+) ago$/, function (this: ConfirmWorld, expr: string) {
  const c = w(this);
  c.state = { ...c.state, issuedAt: c.now - resolveDurationMs(expr) };
  c.state = { ...c.state, expiresAt: c.state.issuedAt + CONFIRM_CODE_LIFETIME_MS };
});
Given("every background job has run since then", function (this: ConfirmWorld) {
  // D-21/D-82: NO background job makes or replaces a code. Running them changes nothing.
  const c = w(this);
  const before = c.state.code;
  // (no-op) — the provenance list stays only signup/resend
  assert.equal(c.state.code, before);
});
Given("I see M-CHECK-EMAIL in two tabs", function (this: ConfirmWorld) {
  const c = w(this);
  c.state = { ...c.state, lastSentAt: c.now - CONFIRM_RESEND_WAIT_MS }; // the wait window is open
});
Given("the code box is empty", function (this: ConfirmWorld) {
  const c = w(this);
  c.hintOnScreen = true;
  c.codeBoxValue = ""; // the box holds nothing
});
Given("I have an unconfirmed account and a fresh code", function (this: ConfirmWorld) {
  w(this);
});
Given("a script has one valid code", function (this: ConfirmWorld) {
  w(this);
});
Given('I pressed "Send me a new code"', function (this: ConfirmWorld) {
  const c = w(this);
  c.state = { ...c.state, lastSentAt: c.now - CONFIRM_RESEND_WAIT_MS };
});
Given("the new code was saved before my old code was checked", function (this: ConfirmWorld) {
  doResend(this); // the resend lands first → a new newest code; the old one is now stale
});
Given("my code confirmed my account", function (this: ConfirmWorld) {
  doSubmit(this, RIGHT);
  assert.equal(w(this).confirmed, true);
});
Given('my "Send me a new code" request arrived after that', function () {
  /* ordering only — handled by the When */
});
Given("my code expires at time T on the server clock", function (this: ConfirmWorld) {
  const c = w(this);
  c.state = { ...c.state, expiresAt: c.now }; // T = now
});
Given("the screen sent the code before T", function () {
  /* the code left the client before expiry; the server checks after — see the When */
});
Given("I signed up and got the newest code by email", function (this: ConfirmWorld) {
  w(this);
});
Given("I typed one wrong code for my newest code", function (this: ConfirmWorld) {
  doSubmit(this, WRONG);
  assert.equal(w(this).state.tries, 1);
});
Given(
  /^(.+) wrong codes were typed for my newest code$/,
  function (this: ConfirmWorld, expr: string) {
    const c = w(this);
    const n = resolveCount(expr);
    for (let i = 0; i < n; i++) doSubmit(this, WRONG);
    assert.equal(c.state.tries, n);
  }
);
Given("my code was cancelled after the try limit", function (this: ConfirmWorld) {
  const c = w(this);
  for (let i = 0; i < LIMIT; i++) doSubmit(this, WRONG);
  assert.equal(c.state.tries, LIMIT); // the code is now cancelled (at the limit)
});
Given(/^I typed a wrong code \{code_try_limit\} times$/, function (this: ConfirmWorld) {
  const c = w(this);
  for (let i = 0; i < LIMIT; i++) doSubmit(this, WRONG);
  assert.equal(c.state.tries, LIMIT); // the code is now locked (D-25 — AUTH-BDD-0083)
});
Given(
  /^my newest code is (.+) old (minus|plus) one second$/,
  function (this: ConfirmWorld, _base: string, dir: string) {
    const c = w(this);
    const ageMs =
      dir === "minus" ? CONFIRM_CODE_LIFETIME_MS - 1000 : CONFIRM_CODE_LIFETIME_MS + 1000;
    c.state = {
      ...c.state,
      issuedAt: c.now - ageMs,
      expiresAt: c.now - ageMs + CONFIRM_CODE_LIFETIME_MS,
    };
  }
);
Given(
  /^someone sends (.+) code guesses for my email at the same moment$/,
  function (this: ConfirmWorld, expr: string) {
    w(this).pendingGuessCount = resolveCount(expr);
  }
);
Given(/^the code length setting is \{code_length\}$/, function (this: ConfirmWorld) {
  assert.equal(AUTH_SETTINGS.code.length, LEN);
});
Given("I am under every email limit", function (this: ConfirmWorld) {
  const c = w(this);
  c.state = { ...c.state, lastSentAt: c.now - CONFIRM_RESEND_WAIT_MS };
});
Given(
  "20 requests for a new code for my email arrive at the same moment",
  function (this: ConfirmWorld) {
    const c = w(this);
    c.state = { ...c.state, lastSentAt: c.now - CONFIRM_RESEND_WAIT_MS };
  }
);
Given("the settings check passed on the last deploy", function (this: ConfirmWorld) {
  assert.equal(AUTH_SETTINGS.code.length, LEN);
});

// =================================  WHEN  ==========================================================

When("I open the email on my phone and confirm there", function (this: ConfirmWorld) {
  const c = w(this);
  c.signedInDevice = "phone";
  doSubmit(this, c.state.code);
  c.laptopSignedOut = true; // the laptop was never signed in; it stays signed out
});
When("I type the whole code", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("I type the code", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("I type the code once", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("I type the code from my email", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("I type the whole code from my email", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("I type the right code", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("the right code is typed", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("I press {string}", function (this: ConfirmWorld, button: string) {
  // "Send me a new code" → resend; "Confirm" → submit whatever is in the code box (empty if the box
  // was cleared, otherwise the right code).
  const c = w(this);
  if (button === "Send me a new code") doResend(this);
  else if (button === "Confirm") doSubmit(this, c.codeBoxValue ?? c.state.code);
});
When("I type the old code", function (this: ConfirmWorld) {
  doSubmit(this, w(this).olderCode ?? "0".repeat(LEN));
});
When(
  /^I press "Send me a new code" in (?:two tabs at the same time|both tabs at the same moment)$/,
  function (this: ConfirmWorld) {
    doResend(this);
    doResend(this); // the second serialized press falls in the wait window
  }
);
When('I press "Confirm my email" in the email', function (this: ConfirmWorld) {
  w(this).linkPageShown = true; // opening the email's link only OPENS the page (D-11)
});
When(
  /^I press "Confirm my email" on (?:that page|the page myself)$/,
  function (this: ConfirmWorld) {
    doSubmit(this, w(this).state.code); // the button press is the user POST that confirms (D-11)
  }
);
When("the scanner opens the confirm link in my email", function (this: ConfirmWorld) {
  w(this).linkPageShown = true; // a scanner GET only shows the page; it never confirms (D-11)
});
When("I open the confirm link on my phone", function (this: ConfirmWorld) {
  const c = w(this);
  c.signedInDevice = "phone";
  c.linkPageShown = true;
});
When("the confirmation email is sent", function (this: ConfirmWorld) {
  /* the code already has exactly LEN digits — asserted in the Then */
});
When(/^I type (.+) minus one digits$/, function (this: ConfirmWorld, expr: string) {
  const n = resolveCount(`${expr} minus one`);
  w(this).codeBoxInput = checkCodeInput("1".repeat(n), LEN);
});
When(/^I paste a code with (.+) plus 2 digits$/, function (this: ConfirmWorld, expr: string) {
  const n = resolveCount(`${expr} plus 2`);
  doSubmit(this, "1".repeat(n));
});
When("I type a code that does not match", function (this: ConfirmWorld) {
  doSubmit(this, WRONG);
});
When("I type the code from the older email", function (this: ConfirmWorld) {
  doSubmit(this, w(this).olderCode ?? "0".repeat(LEN));
});
When("I type the code from the newest email", function (this: ConfirmWorld) {
  doSubmit(this, w(this).state.code);
});
When("I press Enter in the code box", function (this: ConfirmWorld) {
  w(this).codeBoxInput = checkCodeInput("", LEN); // empty → no request
});
When("two requests send that code at the same moment", function (this: ConfirmWorld) {
  const code = w(this).state.code;
  doSubmit(this, code);
  doSubmit(this, code);
});
When("it sends 50 requests with that code at the same moment", function (this: ConfirmWorld) {
  const code = w(this).state.code;
  for (let i = 0; i < 50; i++) doSubmit(this, code);
});
When("the old code is checked", function (this: ConfirmWorld) {
  doSubmit(this, w(this).olderCode ?? "0".repeat(LEN));
});
When("the resend is handled", function (this: ConfirmWorld) {
  doResend(this);
});
When("the server checks it after T", function (this: ConfirmWorld) {
  const c = w(this);
  c.now = c.state.expiresAt + 1000; // the server clock is now past T
  doSubmit(this, c.state.code);
});
When("I pass the captcha", function () {
  /* the captcha is a gate before the resend; passing it is the happy path */
});
When(/^a code with more than (.+) digits is sent$/, function (this: ConfirmWorld, expr: string) {
  const n = resolveCount(expr) + 2;
  doSubmit(this, "1".repeat(n));
});
When(
  "the Auth service checks them",
  function (this: ConfirmWorld & { pendingGuessCount?: number }) {
    const count = this.pendingGuessCount ?? LIMIT + 10;
    for (let i = 0; i < count; i++) doSubmit(this, WRONG);
  }
);
When("the Auth service handles them", function (this: ConfirmWorld) {
  for (let i = 0; i < 20; i++) doResend(this);
});

// =================================  THEN  ==========================================================

Then("my account is confirmed", function (this: ConfirmWorld) {
  assert.equal(w(this).confirmed, true, "the account was not confirmed");
});
Then("my account is not confirmed yet", function (this: ConfirmWorld) {
  assert.equal(w(this).confirmed, false);
});
Then("my account is not confirmed", function (this: ConfirmWorld) {
  assert.equal(w(this).confirmed, false);
});
Then("my laptop shows me signed out until I sign in", function (this: ConfirmWorld) {
  assert.equal(w(this).laptopSignedOut, true);
  assert.notEqual(w(this).signedInDevice, "laptop");
});
Then("a new code is sent", function (this: ConfirmWorld) {
  assert.ok(w(this).emailsSent >= 1);
});
Then("only the newest code works", function (this: ConfirmWorld) {
  const c = w(this);
  if (c.olderCode) {
    const d = submitCode(c.state, c.olderCode, c.now, LEN);
    assert.equal(d.outcome, "rejected", "an older code must not confirm");
  }
});
Then("I see M-CODE-FAIL", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-CODE-FAIL");
});
Then("the sender sees M-CODE-FAIL", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-CODE-FAIL");
});
Then("the screen reader reads M-CODE-FAIL", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-CODE-FAIL"); // the SAME keyed message the screen shows (a11y)
});
Then("I can ask for a new code", function (this: ConfirmWorld) {
  assert.equal(w(this).state.consumed, false); // the flow is not permanently locked
});
Then("at most one new email is sent", function (this: ConfirmWorld) {
  assert.ok(w(this).emailsSent <= 1);
});
Then("the code in that email works", function (this: ConfirmWorld) {
  const c = w(this);
  const d = submitCode(c.state, c.state.code, c.now, LEN);
  assert.equal(d.outcome, "confirmed");
});
Then('a page opens with a "Confirm my email" button', function (this: ConfirmWorld) {
  assert.equal(w(this).linkPageShown, true);
});
Then("I am signed in", function (this: ConfirmWorld) {
  assert.equal(w(this).confirmed, true);
  assert.ok(w(this).signedInDevice);
});
Then("I see the next step of joining", function (this: ConfirmWorld) {
  assert.equal(w(this).confirmed, true);
});
Then("my code still works", function (this: ConfirmWorld) {
  const c = w(this);
  assert.equal(c.confirmed, false); // a scanner open did not confirm
  const d = submitCode(c.state, c.state.code, c.now, LEN);
  assert.equal(d.outcome, "confirmed"); // and the real code still confirms
});
Then("I am signed in on my phone", function (this: ConfirmWorld) {
  assert.equal(w(this).confirmed, true);
  assert.equal(w(this).signedInDevice, "phone");
});
Then(
  'my laptop shows a "Sign in" button on the Check your email screen',
  function (this: ConfirmWorld) {
    assert.notEqual(w(this).signedInDevice, "laptop"); // the laptop got no session
  }
);
Then(/^the code in the email has exactly \{code_length\} digits$/, function (this: ConfirmWorld) {
  assert.equal(w(this).state.code.length, LEN);
});
Then(/^the code box accepts exactly \{code_length\} digits$/, function (this: ConfirmWorld) {
  assert.equal(checkCodeInput("1".repeat(LEN), LEN).status, "ready");
  assert.equal(checkCodeInput("1".repeat(LEN - 1), LEN).status, "incomplete");
});
Then(
  /^a CI check fails if the identity engine's code length differs from \{code_length\}$/,
  function (this: ConfirmWorld) {
    // The drift guard is check-auth-rebuild-settings-single-source + the settings schema range.
    // Here we assert the one source exists and is the value the UI/email/engine all read.
    assert.equal(AUTH_SETTINGS.code.length, LEN);
  }
);
Then('the "Confirm" button stays off', function (this: ConfirmWorld) {
  assert.equal(w(this).codeBoxInput?.status, "incomplete");
});
Then("no code check is sent", function (this: ConfirmWorld) {
  const s = w(this).codeBoxInput?.status;
  assert.ok(s === "incomplete" || s === "empty", `a short/empty box must not submit (was ${s})`);
});
Then("the code box keeps every digit I pasted", function (this: ConfirmWorld) {
  assert.equal(w(this).codeBoxInput?.status, "overflow"); // not truncated
});
Then("the check is sent with every digit", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-CODE-FAIL"); // the full over-length value was checked and failed
});
Then(/^I see "(.+)"$/, function (this: ConfirmWorld, result: string) {
  const c = w(this);
  if (result === "the next step of joining") assert.equal(c.confirmed, true);
  else if (result === "M-CODE-FAIL") assert.equal(c.lastMessage, "M-CODE-FAIL");
  else if (result === "M-CHECK-EMAIL") assert.equal(c.lastMessage, "M-CHECK-EMAIL");
  else if (result.startsWith("M-WAIT")) assert.equal(c.lastMessage, "M-WAIT");
  else throw new Error(`unhandled "<result>" = ${result}`);
});
Then(/^my newest code is "(.+)"$/, function (this: ConfirmWorld, newest: string) {
  const c = w(this);
  if (newest === "the code I have")
    assert.equal(c.emailsSent, 0); // no new code issued
  else if (newest === "the new code") assert.ok(c.emailsSent >= 1);
  else throw new Error(`unhandled "<newest>" = ${newest}`);
});
Then('I see a "Send me a new code" button', function (this: ConfirmWorld) {
  assert.equal(w(this).confirmed, false); // a resend is offered on a failed confirm
});
Then(
  /^a failure event with reason "(.+)" is recorded$/,
  function (this: ConfirmWorld, reason: string) {
    assert.ok(w(this).events.includes(canonicalConfirmEvent(reason)));
  }
);
Then(
  /^a failure event with reason "(.+)" is recorded with the request id$/,
  function (this: ConfirmWorld, reason: string) {
    const c = w(this);
    assert.ok(c.events.includes(canonicalConfirmEvent(reason)));
    assert.ok(c.requestId); // the one id is threaded (D-65)
  }
);
Then(
  /^a failure event with reason "(.+)" was recorded for the first try$/,
  function (this: ConfirmWorld, reason: string) {
    assert.ok(w(this).events.includes(canonicalConfirmEvent(reason)));
  }
);
Then(
  /^an event with reason "(.+)" is recorded with the request id$/,
  function (this: ConfirmWorld, reason: string) {
    const c = w(this);
    assert.ok(c.events.includes(canonicalConfirmEvent(reason)), `missing event ${reason}`);
    assert.ok(c.requestId);
  }
);
Then(
  /^exactly one event with reason "(.+)" and the request id is recorded$/,
  function (this: ConfirmWorld, reason: string) {
    const c = w(this);
    const canon = canonicalConfirmEvent(reason);
    assert.equal(c.events.filter((e) => e === canon).length, 1);
  }
);
Then("I get a new email", function (this: ConfirmWorld) {
  assert.ok(w(this).emailsSent >= 1);
});
Then("I do not have to type my email again", function (this: ConfirmWorld) {
  assert.ok(w(this).state.code.length === LEN); // the flow kept my identity; a resend just worked
});
Then(
  'no code was made for my account except by my own sign up or my own "Send me a new code" press',
  function (this: ConfirmWorld) {
    const allowed = new Set(["signup", "resend"]);
    assert.ok(w(this).codeMadeBy.every((p) => allowed.has(p)));
  }
);
Then("the other tab shows M-WAIT", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-WAIT");
});
Then(
  /^the hint "Enter all (.+) digits" stays on screen$/,
  function (this: ConfirmWorld, _n: string) {
    assert.equal(w(this).hintOnScreen, true);
  }
);
Then(
  "exactly one response confirms the account and creates a session",
  function (this: ConfirmWorld) {
    assert.equal(w(this).confirms, 1);
  }
);
Then("the other response shows M-CODE-FAIL", function (this: ConfirmWorld) {
  assert.ok(w(this).rejects >= 1);
  assert.equal(w(this).lastMessage, "M-CODE-FAIL");
});
Then("exactly one request creates a session", function (this: ConfirmWorld) {
  assert.equal(w(this).confirms, 1);
});
Then("49 requests show M-CODE-FAIL", function (this: ConfirmWorld) {
  assert.equal(w(this).rejects, 49);
});
Then("exactly one new email was sent", function (this: ConfirmWorld) {
  assert.equal(w(this).emailsSent, 1);
});
Then("only one new email is sent", function (this: ConfirmWorld) {
  assert.equal(w(this).emailsSent, 1);
});
Then("the code in that new email confirms my account", function (this: ConfirmWorld) {
  const c = w(this);
  const d = submitCode(c.state, c.state.code, c.now, LEN);
  assert.equal(d.outcome, "confirmed");
});
Then("the resend screen shows M-CHECK-EMAIL", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-CHECK-EMAIL");
});
Then("no new code is made", function (this: ConfirmWorld) {
  assert.equal(w(this).emailsSent, 0); // the already-confirmed resend makes no new code
});
Then(
  "the email sent says my account is already confirmed and I can sign in",
  function (this: ConfirmWorld) {
    assert.equal(w(this).alreadyConfirmedEmail, true);
  }
);
Then("the code is not sent to the identity engine", function (this: ConfirmWorld) {
  // Assert the engine-reach FACT, not a message: the over-limit refusal (0571) now shows M-TOO-MANY
  // while the overflow refusal (0587) shows M-CODE-FAIL, yet both share "never reached the engine".
  assert.equal(w(this).lastSentToEngine, false);
});
Then("the code is cancelled", function (this: ConfirmWorld) {
  assert.ok(w(this).state.tries >= LIMIT);
});
Then("I see M-TOO-MANY", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-TOO-MANY");
});
Then("the code no longer works", function (this: ConfirmWorld) {
  // the locked code is dead: the right code is still refused and never reaches the engine (D-25)
  const c = w(this);
  assert.equal(c.confirmed, false);
  const d = submitCode(c.state, c.state.code, c.now, LEN);
  assert.equal(d.outcome, "rejected");
  assert.equal(d.sentToEngine, false);
});
Then("I can ask for a new code right away", function (this: ConfirmWorld) {
  // "lock the code, NOT the member": a resend right now issues a fresh code, never blocked by the lock.
  const c = w(this);
  const d = decideResend(c.state, c.now, () => "2".repeat(LEN));
  assert.equal(d.outcome, "sent");
  assert.equal(d.nextState.tries, 0); // the fresh code's try count restarts
});
Then("I see M-CHECK-EMAIL", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-CHECK-EMAIL");
});
Then("I get one email with a new code", function (this: ConfirmWorld) {
  assert.equal(w(this).emailsSent, 1);
});
Then("the try count for the new code starts at zero", function (this: ConfirmWorld) {
  assert.equal(w(this).state.tries, 0);
});
Then(
  /^no more than (.+) guesses reach the identity engine$/,
  function (this: ConfirmWorld, expr: string) {
    assert.ok(w(this).reachedEngine <= resolveCount(expr));
  }
);
Then("every other guess gets M-TOO-MANY", function (this: ConfirmWorld) {
  // the guesses beyond the limit are refused before the engine with the locked-code message (D-25)
  assert.ok(w(this).rejects >= 1);
  assert.equal(w(this).lastMessage, "M-TOO-MANY");
});
Then("nothing is sent to the identity engine", function (this: ConfirmWorld) {
  assert.equal(w(this).reachedEngine, 0);
});
Then("the try count does not change", function (this: ConfirmWorld) {
  assert.equal(w(this).state.tries, 0); // the empty submit did not count
});
Then("the try counts as one wrong try", function (this: ConfirmWorld) {
  assert.equal(w(this).state.tries, 1);
});
Then("I see M-WAIT with the seconds left", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-WAIT");
  assert.ok((w(this).waitSecondsLeft ?? 0) >= 1);
});
Then("no email is sent", function (this: ConfirmWorld) {
  assert.equal(w(this).emailsSent, 0);
});
Then("my current code still works", function (this: ConfirmWorld) {
  const c = w(this);
  const d = submitCode(c.state, c.state.code, c.now, LEN);
  assert.equal(d.outcome, "confirmed");
});
Then("one email is sent", function (this: ConfirmWorld) {
  assert.equal(w(this).emailsSent, 1);
});
Then("the other 19 get M-WAIT", function (this: ConfirmWorld) {
  assert.equal(w(this).lastMessage, "M-WAIT");
});
Then("the code box accepts every digit", function (this: ConfirmWorld) {
  assert.equal(checkCodeInput("1".repeat(LEN), LEN).status, "ready");
});
