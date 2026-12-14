// Executable step definitions for the DESTRUCTIVE cleanup + bot scenarios of
// src/features/auth-rebuild/flows/finish-joining.feature (Feature 2.5 Tasks 5 + 7; D-21-C + the reminder
// cadence, owner 2026-12-13; ADR 20261213-auth-rebuild-cleanup). These drive the PRODUCTION cleanup deciders
// (cleanup-decider.ts + cleanup-accounts.ts) by RELATIVE path — cucumber cannot resolve "@/", and the
// auth-rebuild domain is alias-free on purpose.
//
// The cleanup world lives on `this.clw`, distinct from the finish-joining routing world (`this.fjw`), the email
// flow's `this.sw`, the Google flow's `this.gw`, and the confirm flow's `this.cw`. The glue wording is
// cleanup-scoped ("the cleanup job", "the keep time") so it never clashes with the routing glue in the same
// run. Each emitted event is built into a REAL activity-log request and validated through the production
// contract (authActivityRequestSchema), so a malformed or secret-bearing event fails the scenario.
//
// Durations come from the ONE settings home (auth-settings.registry) so a setup like "the keep time plus one
// hour" tracks the decided value automatically.
import assert from "node:assert/strict";
import { Given, When, Then, World } from "@cucumber/cucumber";

import {
  decideCleanupEligibility,
  type CleanupAccountFacts,
  type CleanupDecision,
} from "../../src/features/auth-rebuild/domain/signup/cleanup-decider.ts";
import {
  planCleanupBatch,
  summarizeCleanupHealth,
  type CleanupCandidate,
  type CleanupBatchPlan,
  type CleanupHealth,
} from "../../src/features/auth-rebuild/domain/signup/cleanup-accounts.ts";
import {
  decideStuckEntry,
  decideStuckConfirmed,
  type StuckEntryDecision,
  type StuckConfirmedResult,
} from "../../src/features/auth-rebuild/domain/signup/finish-joining-decider.ts";
import { canonicalFinishJoiningEvent } from "../../src/features/auth-rebuild/domain/signup/finish-joining-messages.ts";
import {
  CLEANUP_KEEP_WINDOW_MS,
  CONFIRM_CODE_LIFETIME_MS,
} from "../../src/features/auth-rebuild/domain/settings/auth-settings.registry.ts";
import {
  toAuthActivityRequest,
  authActivityRequestSchema,
} from "../../src/features/auth-rebuild/domain/activity-log/auth-activity.schema.ts";

const NOW = 1_800_000_000_000;
const HOUR_MS = 60 * 60 * 1000;

interface CleanupWorld extends World {
  clw?: {
    account?: CleanupAccountFacts;
    decision?: CleanupDecision;
    candidates?: CleanupCandidate[];
    batch?: CleanupBatchPlan;
    routing?: StuckEntryDecision; // 0016: the bot's sign-in routing
    confirmed?: StuckConfirmedResult; // 0637: the member finishing mid-cleanup
    health?: CleanupHealth;
    events: string[];
  };
}

function cl(self: CleanupWorld): NonNullable<CleanupWorld["clw"]> {
  if (!self.clw) self.clw = { events: [] };
  return self.clw;
}
function decision(self: CleanupWorld): CleanupDecision {
  const d = cl(self).decision;
  assert.ok(d, "no cleanup decision — a cleanup When must run first");
  return d;
}
function batch(self: CleanupWorld): CleanupBatchPlan {
  const b = cl(self).batch;
  assert.ok(b, "no cleanup batch plan — a batch When must run first");
  return b;
}
function health(self: CleanupWorld): CleanupHealth {
  const h = cl(self).health;
  assert.ok(h, "no cleanup health view — the health When must run first");
  return h;
}
/** A never-confirmed, never-signed-in account whose finish-joining email was sent `agoMs` before NOW. */
function unconfirmed(agoMs: number, over: Partial<CleanupAccountFacts> = {}): CleanupAccountFacts {
  return {
    confirmed: false,
    everSignedIn: false,
    finishJoiningEmailSentAt: NOW - agoMs,
    lastCodeSentAt: null,
    ...over,
  };
}
/** Build a real activity request from each event and validate it through the production contract. */
function assertValidActivity(events: readonly string[]): void {
  for (const ev of events) {
    authActivityRequestSchema.parse(
      toAuthActivityRequest({ flow: "email_confirmation", event: ev })
    );
  }
}

// =================================  GIVEN  =========================================================

Given("a stuck account that was made by a bot", function (this: CleanupWorld) {
  // A bot's abandoned account is just an unconfirmed, never-signed-in account, emailed and past the window —
  // the owner's bot rule is exactly D-21-C, with no special-case code path (one rule, no second cleanup).
  cl(this).account = unconfirmed(CLEANUP_KEEP_WINDOW_MS + HOUR_MS);
});
Given("an account unconfirmed for the keep time minus one hour", function (this: CleanupWorld) {
  cl(this).account = unconfirmed(CLEANUP_KEEP_WINDOW_MS - HOUR_MS);
});
Given("an account unconfirmed for the keep time plus one hour", function (this: CleanupWorld) {
  cl(this).account = unconfirmed(CLEANUP_KEEP_WINDOW_MS + HOUR_MS);
});
Given("a confirmed account made past the keep time", function (this: CleanupWorld) {
  cl(this).account = unconfirmed(CLEANUP_KEEP_WINDOW_MS + HOUR_MS, { confirmed: true });
});
Given(
  "an account past the cleanup time with a code sent within the code lifetime",
  function (this: CleanupWorld) {
    cl(this).account = unconfirmed(CLEANUP_KEEP_WINDOW_MS + HOUR_MS, {
      lastCodeSentAt: NOW - Math.trunc(CONFIRM_CODE_LIFETIME_MS / 2),
    });
  }
);
Given("10000 accounts past the cleanup time", function (this: CleanupWorld) {
  const candidates: CleanupCandidate[] = [];
  for (let i = 0; i < 10_000; i++) {
    candidates.push({ id: `stuck-${i}`, facts: unconfirmed(CLEANUP_KEEP_WINDOW_MS + HOUR_MS) });
  }
  // Mix in confirmed members to prove the batch never touches a joined account.
  for (let i = 0; i < 100; i++) {
    candidates.push({
      id: `member-${i}`,
      facts: unconfirmed(CLEANUP_KEEP_WINDOW_MS + HOUR_MS, { confirmed: true }),
    });
  }
  cl(this).candidates = candidates;
});
Given(
  "a cleanup snapshot with unconfirmed-now and removed-last-day counts",
  function (this: CleanupWorld) {
    cl(this).health = summarizeCleanupHealth({
      eligibleNow: 12,
      removedInLastDay: 3,
      removedPerDay: { "2026-12-12": 5, "2026-12-13": 3 },
      countedAt: NOW,
      freshCountRunning: false,
    });
  }
);

// =================================  WHEN  ==========================================================

/** The cleanup job runs: a batch when a candidate list was set up (0639), else one account (0634–0636). */
When("the cleanup job runs", function (this: CleanupWorld) {
  const w = cl(this);
  if (w.candidates) {
    w.batch = planCleanupBatch(
      { candidates: w.candidates, maxDeletesPerRun: 50_000 },
      { now: NOW }
    );
    return;
  }
  assert.ok(w.account, "no account — a cleanup Given must run first");
  w.decision = decideCleanupEligibility(w.account, { now: NOW });
  if (w.decision.event) w.events.push(w.decision.event);
});
When(
  "the cleanup job runs at the same moment the member types the code",
  function (this: CleanupWorld) {
    const w = cl(this);
    assert.ok(w.account, "no account — a cleanup Given must run first");
    // Two things race: the cleanup evaluates eligibility (and skips, a code is live), and the member finishes.
    w.decision = decideCleanupEligibility(w.account, { now: NOW });
    if (w.decision.event) w.events.push(w.decision.event);
    w.confirmed = decideStuckConfirmed("sign_up_again");
    w.events.push(w.confirmed.event);
  }
);
When("the bot tries to sign in with the password it set", function (this: CleanupWorld) {
  const w = cl(this);
  // The stuck routing: even the right password does not sign a stuck account in — it must confirm first.
  w.routing = decideStuckEntry(
    { entry: "sign_in", passwordMatches: true },
    { accountStatus: "stuck", now: NOW, requestId: "req-bot" }
  );
});
When("an admin opens the auth health page", function (this: CleanupWorld) {
  assert.ok(cl(this).health, "no health snapshot — a snapshot Given must run first");
});

// =================================  THEN  ==========================================================

Then("the account still exists", function (this: CleanupWorld) {
  assert.equal(decision(this).action, "keep");
});
Then("the account is removed", function (this: CleanupWorld) {
  assert.equal(decision(this).action, "delete");
  assert.equal(decision(this).disposition, "eligible_removed");
});
Then(/^an event with reason "(.+)" is recorded$/, function (this: CleanupWorld, name: string) {
  const canonical = canonicalFinishJoiningEvent(name) as string;
  assert.ok(
    cl(this).events.includes(canonical),
    `events ${JSON.stringify(cl(this).events)} missing ${canonical}`
  );
  assertValidActivity([canonical]);
});
Then("the email can sign up again", function (this: CleanupWorld) {
  // The account was hard-deleted, so its email is free — a fresh sign-up is a brand-new account.
  assert.equal(decision(this).action, "delete");
});
Then("the account can never sign in without confirming", function (this: CleanupWorld) {
  const r = cl(this).routing;
  assert.ok(r, "no routing decision — the bot sign-in When must run first");
  // Routed to confirm (a fresh code), NOT signed in — the session only exists after confirming.
  assert.equal(r.outcome, "recode_issued");
  assert.equal(r.message, "M-CONFIRM-FIRST");
});
Then("the account is handled by the owner's bot rule", function (this: CleanupWorld) {
  // The owner's bot rule IS D-21-C: a never-confirmed, never-signed-in, emailed, past-window account is
  // eligible for the hard-delete — no bot-specific branch.
  const d = decideCleanupEligibility(cl(this).account as CleanupAccountFacts, { now: NOW });
  assert.equal(d.action, "delete");
  assert.equal(d.event, "unconfirmed_removed");
});
Then("the account is confirmed", function (this: CleanupWorld) {
  const c = cl(this).confirmed;
  assert.ok(c, "no confirm result — the race When must run first");
  assert.equal(c.event, "stuck_account_confirmed");
});
Then("the cleanup job skips the account", function (this: CleanupWorld) {
  const d = decision(this);
  assert.equal(d.action, "keep");
  assert.equal(d.disposition, "confirmation_in_flight");
  assert.equal(d.event, "cleanup_skipped");
  assertValidActivity(["cleanup_skipped"]);
});
Then("all 10000 are removed within the cleanup run budget", function (this: CleanupWorld) {
  const b = batch(this);
  assert.equal(b.toDelete.length, 10_000);
  assert.equal(b.deferredForCap, 0);
});
Then("no confirmed account is removed", function (this: CleanupWorld) {
  const b = batch(this);
  assert.ok(
    b.toDelete.every((id) => id.startsWith("stuck-")),
    "a confirmed member id leaked into the delete list"
  );
  assert.equal(b.kept, 100);
});
Then("the view shows how many accounts are unconfirmed now", function (this: CleanupWorld) {
  assert.equal(typeof health(this).eligibleNow, "number");
  assert.ok(health(this).eligibleNow >= 0);
});
Then(
  "the view shows how many unconfirmed accounts were removed in the last day",
  function (this: CleanupWorld) {
    assert.equal(typeof health(this).removedInLastDay, "number");
  }
);
Then("no email address is shown", function (this: CleanupWorld) {
  assert.ok(!JSON.stringify(health(this)).includes("@"));
});
