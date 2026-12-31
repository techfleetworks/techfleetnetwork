// Executable step definitions for src/features/auth-rebuild/flows/finish-joining.feature
// (Feature 2.5 — ADR 20261213-auth-rebuild-finish-joining). These drive the PRODUCTION finish-joining
// deciders (finish-joining-decider.ts + stuck-accounts.ts) by RELATIVE path — cucumber cannot resolve "@/",
// and the auth-rebuild domain is alias-free on purpose.
//
// Every step reads/writes the finish-joining world on `this.fjw` (a namespace distinct from the email flow's
// `this.sw`, the Google flow's `this.gw`, and the confirm flow's `this.cw`, since cucumber loads all step
// defs globally). The glue wording is finish-joining-scoped ("stuck", "finish-joining", "the resend") so it
// never clashes with the other flows' glue. Each emitted event is built into a REAL activity-log request and
// validated through the production contract (authActivityRequestSchema), so a malformed or secret-bearing
// event fails the scenario.
//
// SCOPE: only the DECIDED Tasks 1–4 scenarios are executable here; the @pending:D-21 cleanup scenarios are
// committed spec that cucumber does not run (not @pending), so they need no step glue.
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  decideStuckEntry,
  decideStuckConfirmed,
  decideAdminResend,
  type StuckEntryPath,
  type StuckEntryDecision,
  type AdminResendDecision,
} from "../../src/features/auth-rebuild/domain/signup/finish-joining-decider.ts";
import {
  summarizeStuck,
  planFinishJoiningBatch,
  type StuckSnapshot,
  type StuckSummary,
  type BatchPlan,
} from "../../src/features/auth-rebuild/domain/signup/stuck-accounts.ts";
import { canonicalFinishJoiningEvent } from "../../src/features/auth-rebuild/domain/signup/finish-joining-messages.ts";
import {
  toAuthActivityRequest,
  authActivityRequestSchema,
} from "../../src/features/auth-rebuild/domain/activity-log/auth-activity.schema.ts";

const NOW = 1_700_000_000_000;
const REQUEST_ID = "req-1700000000000";

interface FinishJoiningWorld extends World {
  fjw?: {
    accountStatus: "stuck" | "confirmed" | "none";
    entry?: StuckEntryPath;
    entryDecision?: StuckEntryDecision;
    confirmed?: ReturnType<typeof decideStuckConfirmed>;
    events: string[];
    // admin resend
    resendFirst?: AdminResendDecision; // the first (not-in-flight) press, for the "at most one" invariant
    resendDecision?: AdminResendDecision; // the press under test
    alreadyInFlight?: boolean;
    // health view
    snapshot?: StuckSnapshot;
    summary?: StuckSummary;
    summaryBefore?: StuckSummary;
    // batch plan
    batch?: BatchPlan;
    supportNote?: string;
  };
}

function fj(self: FinishJoiningWorld): NonNullable<FinishJoiningWorld["fjw"]> {
  if (!self.fjw) self.fjw = { accountStatus: "stuck", events: [] };
  return self.fjw;
}
function entryDecision(self: FinishJoiningWorld): StuckEntryDecision {
  const d = fj(self).entryDecision;
  assert.ok(d, "no finish-joining entry decision — a stuck entry When must run first");
  return d;
}
function resendDecision(self: FinishJoiningWorld): AdminResendDecision {
  const d = fj(self).resendDecision;
  assert.ok(d, "no resend decision — an admin resend When must run first");
  return d;
}
function summary(self: FinishJoiningWorld): StuckSummary {
  const s = fj(self).summary;
  assert.ok(s, "no stuck summary — a health-view When must run first");
  return s;
}
/** Build a real activity request from each event and validate it through the production contract. */
function assertValidActivity(events: readonly string[]): void {
  for (const ev of events) {
    if (ev === "cross-flow") continue;
    authActivityRequestSchema.parse(
      toAuthActivityRequest({ flow: "email_confirmation", event: ev })
    );
  }
}

// =================================  GIVEN  =========================================================

Given("a stuck account from the old system", function (this: FinishJoiningWorld) {
  fj(this).accountStatus = "stuck";
});
Given(
  "a stuck account from the old system that was not emailed yet",
  function (this: FinishJoiningWorld) {
    fj(this).accountStatus = "stuck";
  }
);
Given(
  "a stuck account from the old system that is 14 months old",
  function (this: FinishJoiningWorld) {
    fj(this).accountStatus = "stuck";
  }
);
Given("no owner rule removes old stuck accounts", function (this: FinishJoiningWorld) {
  // The decider never removes an account (D-21-B); the removal rule is the OPEN D-21-C cleanup scope.
  fj(this);
});
Given("a stuck account that has a support note", function (this: FinishJoiningWorld) {
  const w = fj(this);
  w.accountStatus = "stuck";
  w.entry = "sign_in";
  w.supportNote = "member asked for help 2026-12-01";
});
Given(
  "a two step admin and a stuck member who asked for help",
  function (this: FinishJoiningWorld) {
    fj(this).alreadyInFlight = false;
  }
);
Given(
  "a two step admin and a stuck member, with another resend already in flight",
  function (this: FinishJoiningWorld) {
    const w = fj(this);
    // The FIRST admin's press (nothing in flight) is what actually sends; this admin's is the second.
    w.resendFirst = decideAdminResend({
      adminTwoStep: true,
      targetStuck: true,
      alreadyInFlight: false,
    });
    w.alreadyInFlight = true;
  }
);
Given(
  "a stuck-account snapshot with counts by age and resolved per day",
  function (this: FinishJoiningWorld) {
    fj(this).snapshot = {
      byAge: { "0-30d": 5, "1-3m": 10, "12m+": 3 },
      resolvedPerDay: { "2026-12-12": 4, "2026-12-13": 7 },
      countedAt: NOW,
      freshCountRunning: false,
    };
  }
);
Given("a stuck-account snapshot an admin is viewing", function (this: FinishJoiningWorld) {
  const w = fj(this);
  w.snapshot = {
    byAge: { "0-30d": 6, "1-3m": 10 },
    resolvedPerDay: { "2026-12-13": 2 },
    countedAt: NOW,
    freshCountRunning: false,
  };
  w.summaryBefore = summarizeStuck(w.snapshot);
});
Given("an empty stuck-account snapshot", function (this: FinishJoiningWorld) {
  fj(this).snapshot = {
    byAge: {},
    resolvedPerDay: {},
    countedAt: NOW,
    freshCountRunning: false,
  };
});
Given(
  "a stuck-account snapshot with a fresh count still running",
  function (this: FinishJoiningWorld) {
    fj(this).snapshot = {
      byAge: { "0-30d": 5, "1-3m": 10, "12m+": 3 },
      resolvedPerDay: { "2026-12-13": 1 },
      countedAt: NOW - 60_000,
      freshCountRunning: true,
    };
  }
);
Given("40 stuck accounts and 20 were already emailed once", function (this: FinishJoiningWorld) {
  const candidates = Array.from({ length: 40 }, (_, i) => `u${i}`);
  const alreadyEmailed = candidates.slice(0, 20);
  fj(this).batch = planFinishJoiningBatch({
    candidates,
    alreadyEmailed,
    hourlyEmailLimit: 1000,
    sentThisHour: 0,
    liveHeadroom: 0,
  });
});
Given(
  "an hourly email limit with headroom reserved for live email",
  function (this: FinishJoiningWorld) {
    // limit 10, 3 sent this hour, reserve 2 for live sign-up/reset → budget 5.
    fj(this).batch = planFinishJoiningBatch({
      candidates: Array.from({ length: 9 }, (_, i) => `u${i}`),
      alreadyEmailed: [],
      hourlyEmailLimit: 10,
      sentThisHour: 3,
      liveHeadroom: 2,
    });
  }
);

// =================================  WHEN  ==========================================================

When("the stuck member signs in with the correct password", function (this: FinishJoiningWorld) {
  const w = fj(this);
  w.entry = "sign_in";
  w.entryDecision = decideStuckEntry(
    { entry: "sign_in", passwordMatches: true },
    { accountStatus: w.accountStatus, now: NOW, requestId: REQUEST_ID }
  );
  w.events.push(...w.entryDecision.events);
});
When("the stuck member signs up again with the same email", function (this: FinishJoiningWorld) {
  const w = fj(this);
  w.entry = "sign_up_again";
  w.entryDecision = decideStuckEntry(
    { entry: "sign_up_again", priorSignupCount: 1 },
    { accountStatus: w.accountStatus, now: NOW, requestId: REQUEST_ID }
  );
  w.events.push(...w.entryDecision.events);
});
When("the stuck member asks to reset the password", function (this: FinishJoiningWorld) {
  const w = fj(this);
  w.entry = "forgot_password";
  w.entryDecision = decideStuckEntry(
    { entry: "forgot_password" },
    { accountStatus: w.accountStatus, now: NOW, requestId: REQUEST_ID }
  );
  w.events.push(...w.entryDecision.events);
});
When(
  "the one-time finish-joining email is sent to the account",
  function (this: FinishJoiningWorld) {
    const w = fj(this);
    w.entry = "finish_joining_email";
    w.entryDecision = decideStuckEntry(
      { entry: "finish_joining_email", alreadyEmailedOnce: false },
      { accountStatus: w.accountStatus, now: NOW, requestId: REQUEST_ID }
    );
    w.events.push(...w.entryDecision.events);
  }
);
When("the stuck member confirms with the new code", function (this: FinishJoiningWorld) {
  const w = fj(this);
  w.confirmed = decideStuckConfirmed(w.entry ?? "sign_in");
  w.events.push(w.confirmed.event);
});
When("the stuck member confirms from the email", function (this: FinishJoiningWorld) {
  const w = fj(this);
  w.confirmed = decideStuckConfirmed(w.entry ?? "finish_joining_email");
  w.events.push(w.confirmed.event);
});
When(
  "the admin sends a confirmation email to that stuck member",
  function (this: FinishJoiningWorld) {
    const w = fj(this);
    w.resendDecision = decideAdminResend({
      adminTwoStep: true,
      targetStuck: true,
      alreadyInFlight: w.alreadyInFlight ?? false,
    });
    if (w.resendDecision.event) w.events.push(w.resendDecision.event);
  }
);
When("an admin opens the stuck-account health view", function (this: FinishJoiningWorld) {
  const w = fj(this);
  assert.ok(w.snapshot, "no snapshot — a snapshot Given must run first");
  w.summary = summarizeStuck(w.snapshot);
});
When("a member confirms and the snapshot is recomputed", function (this: FinishJoiningWorld) {
  const w = fj(this);
  assert.ok(w.snapshot, "no snapshot — a snapshot Given must run first");
  // One member confirmed: one fewer stuck in the first bucket, a newer counted-at time.
  const nextByAge = { ...w.snapshot.byAge, "0-30d": w.snapshot.byAge["0-30d"] - 1 };
  w.summary = summarizeStuck({
    ...w.snapshot,
    byAge: nextByAge,
    countedAt: w.snapshot.countedAt + 30_000,
  });
});
When("the one-time email job plans its next run", function (this: FinishJoiningWorld) {
  // The plan was computed in the Given (resume / cap inputs). Nothing to do here; the Thens read it.
  assert.ok(fj(this).batch, "no batch plan — a batch Given must run first");
});

// =================================  THEN  ==========================================================

Then(
  /^the finish-joining decision is "(.+)"$/,
  function (this: FinishJoiningWorld, outcome: string) {
    assert.equal(entryDecision(this).outcome, outcome);
  }
);
Then(/^the stuck member sees "(.+)"$/, function (this: FinishJoiningWorld, m: string) {
  assert.equal(entryDecision(this).message, m);
});
Then(/^the stuck member does not see "(.+)"$/, function (this: FinishJoiningWorld, m: string) {
  assert.notEqual(entryDecision(this).message, m);
});
Then("a fresh finish-joining code is issued", function (this: FinishJoiningWorld) {
  assert.equal(entryDecision(this).issueNewCode, true);
});
Then("a finish-joining reset link is issued", function (this: FinishJoiningWorld) {
  assert.equal(entryDecision(this).issueResetLink, true);
});
Then("the stuck account is kept", function (this: FinishJoiningWorld) {
  assert.equal(entryDecision(this).keepAccount, true);
});
Then("the stuck member keeps the password they first set", function (this: FinishJoiningWorld) {
  assert.equal(entryDecision(this).requiresNewPasswordAtConfirm, false);
});
Then("finishing a stuck reset does not sign the member in", function (this: FinishJoiningWorld) {
  assert.equal(entryDecision(this).signsInOnConfirm, false);
});
Then(
  "the stuck account is confirmed and the stuck member is signed in",
  function (this: FinishJoiningWorld) {
    const c = fj(this).confirmed;
    assert.ok(c, "no confirm result — a confirm When must run first");
    assert.equal(c.event, "stuck_account_confirmed");
    assert.equal(c.signedIn, true);
    assertValidActivity([c.event]);
  }
);
Then("the support note is kept", function (this: FinishJoiningWorld) {
  const c = fj(this).confirmed;
  assert.ok(c, "no confirm result — a confirm When must run first");
  assert.equal(c.supportNoteKept, true);
  assert.ok(fj(this).supportNote, "the scenario set a support note");
});
Then(
  /^a finish-joining event "(.+)" is recorded$/,
  function (this: FinishJoiningWorld, name: string) {
    const canonical = canonicalFinishJoiningEvent(name);
    assert.ok(
      fj(this).events.includes(canonical as string),
      `events ${JSON.stringify(fj(this).events)} missing ${String(canonical)}`
    );
    assertValidActivity([canonical]);
  }
);

// --- admin resend (0023/0029) ---
Then(/^the resend decision is "(.+)"$/, function (this: FinishJoiningWorld, outcome: string) {
  assert.equal(resendDecision(this).outcome, outcome);
});
Then(
  "one standard confirmation email goes to the stuck member",
  function (this: FinishJoiningWorld) {
    assert.equal(resendDecision(this).sendEmail, true);
  }
);
Then("the admin never sees the finish-joining code", function (this: FinishJoiningWorld) {
  assert.equal(resendDecision(this).adminSeesCode, false);
});
Then("an audit record of the resend is written", function (this: FinishJoiningWorld) {
  assert.equal(resendDecision(this).auditRecord, true);
});
Then(
  "at most one confirmation email is sent to the stuck member",
  function (this: FinishJoiningWorld) {
    const w = fj(this);
    const first = w.resendFirst;
    const second = resendDecision(this);
    assert.ok(first, "no first resend recorded");
    const sends = [first.sendEmail, second.sendEmail].filter(Boolean).length;
    assert.equal(sends, 1, `expected exactly one email sent, got ${sends}`);
  }
);

// --- health view (0022/0027/0031/0033) ---
Then("the view shows the number of stuck accounts by age", function (this: FinishJoiningWorld) {
  assert.ok(Object.keys(summary(this).byAge).length > 0);
});
Then("the view shows how many were confirmed each day", function (this: FinishJoiningWorld) {
  assert.ok(Object.keys(summary(this).resolvedPerDay).length > 0);
});
Then("the stuck-account view shows no email address", function (this: FinishJoiningWorld) {
  assert.ok(!JSON.stringify(summary(this)).includes("@"));
});
Then("the refreshed view shows the new stuck count", function (this: FinishJoiningWorld) {
  const w = fj(this);
  assert.ok(w.summaryBefore, "no before-summary");
  assert.equal(summary(this).totalStuck, w.summaryBefore.totalStuck - 1);
});
Then("the view shows the time it was last counted", function (this: FinishJoiningWorld) {
  assert.equal(typeof summary(this).countedAt, "number");
});
Then("the stuck count is 0", function (this: FinishJoiningWorld) {
  assert.equal(summary(this).totalStuck, 0);
  assert.equal(summary(this).empty, true);
});
Then("the one-time email job sends nothing", function (this: FinishJoiningWorld) {
  const plan = planFinishJoiningBatch({
    candidates: [],
    alreadyEmailed: [],
    hourlyEmailLimit: 1000,
    sentThisHour: 0,
    liveHeadroom: 0,
  });
  assert.deepEqual(plan.toSend, []);
});
Then("the view shows the last saved stuck count and its time", function (this: FinishJoiningWorld) {
  assert.equal(summary(this).stale, true);
  assert.ok(summary(this).totalStuck > 0);
  assert.equal(typeof summary(this).countedAt, "number");
});
Then("the view shows that a fresh count is still running", function (this: FinishJoiningWorld) {
  assert.equal(summary(this).stale, true);
});

// --- one-time email batch (0025/0026) ---
Then("it sends only the 20 that were not emailed", function (this: FinishJoiningWorld) {
  const b = fj(this).batch;
  assert.ok(b);
  assert.equal(b.toSend.length, 20);
  assert.equal(b.skippedAlreadyEmailed, 20);
});
Then("no stuck account is emailed twice", function (this: FinishJoiningWorld) {
  const b = fj(this).batch;
  assert.ok(b);
  // the sent ids are exactly the second half (u20..u39); none overlaps the already-emailed first half
  assert.ok(b.toSend.every((id) => Number(id.slice(1)) >= 20));
});
Then("the plan reports how many remain", function (this: FinishJoiningWorld) {
  const b = fj(this).batch;
  assert.ok(b);
  assert.equal(typeof b.deferredForCap, "number");
});
Then("it sends at most the limit minus the live headroom", function (this: FinishJoiningWorld) {
  const b = fj(this).batch;
  assert.ok(b);
  assert.equal(b.sendBudgetThisRun, 5);
  assert.ok(b.toSend.length <= b.sendBudgetThisRun);
});
Then(
  "live sign-up and reset email are never blocked by the batch",
  function (this: FinishJoiningWorld) {
    const b = fj(this).batch;
    assert.ok(b);
    // the batch only ever claims budget AFTER reserving the live headroom, so headroom is untouched
    assert.ok(b.toSend.length <= b.sendBudgetThisRun);
  }
);
