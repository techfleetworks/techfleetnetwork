# @auth — Finish joining for stuck members (Feature 2.5). Executable contract-first slice
# (ADR 20261213-auth-rebuild-finish-joining), driven by the pure finish-joining-decider (stuck-account
# routing + admin resend) and stuck-accounts (the health-view count + the one-time-email batch plan). The
# confirm leg itself is the already-built confirm flow (Feature 2.2, confirm-code.ts) — this flow decides
# only the routing into it. INERT: the deciders are imported by no production module; a stuck member has no
# live finish-joining flow yet. Rides the existing cutover flags auth_signin / auth_signup / auth_confirm /
# auth_reset, all default OFF (cutover-flags.ts) — this slice adds no new flag and no flag row.
#
# AUTHORITY: Notion ticket 2.5 "Finish joining for stuck members" (Build Order 22), reconciled in
# features/auth-rebuild/requirement-map.json + requirements-snapshot.json. Decisions cited inline:
# D-21-A (one finish-joining email, once), D-21-B (never delete a human account before that email),
# D-20 (admin may resend confirmation, per-action, step-up-gated), D-26 (a reset never signs the member in),
# D-56 (set a new password at confirm after more than one sign-up), D-30 (one neutral sign-up message).
#
# SCOPE SPLIT (owner-decided 2026-12-13 — see the ADR). All of Feature 2.5 is owner-decided (D-21 parts A/B/C
# and the Task-7 reminders decision). PR 12 shipped the member-routing slice (Tasks 1–4). THIS PR (12b) ships
# the DESTRUCTIVE cleanup + bot slice (Tasks 5 + 7) EXECUTABLE: the 7 cleanup/bot scenarios below (0016,
# 0634–0637, 0639, 0640) are now driven by the pure cleanup-decider (eligibility) + cleanup-accounts (batch +
# health) under auth-cleanup.steps.ts. D-21-C: hard-delete a never-confirmed, never-signed-in account 30 days
# after the finish-joining email; audited, idempotent, dry-run-first, FAIL-CLOSED; INERT (no production
# importer). The reminder series (Task 7, day 3/7/14) and the extra deletion GUARDS the owner did not author a
# Use-Cases scenario for (never deletes a SIGNED-IN account; never deletes BEFORE the email; a mis-set cap
# deletes nothing) are proven at the UNIT layer (cleanup-decider.test.ts / cleanup-accounts.test.ts) and the
# cadence is settings-as-code; executable @auth BDD for them awaits owner-assigned AUTH-BDD ids and is flagged.
# Two ticket IDs (0032 "hundreds stuck"; 0641 "cleanup-fail alert", decision/D-15 alerting) still have NO
# scenario authored on the Use Cases page; they are not invented here and remain flagged to the owner.
@auth
Feature: Finish joining for stuck members (D-21 / D-20 / D-26)
  People who got stuck unconfirmed in the OLD system had no way to finish: sign-in said the password was
  wrong and sign-up said the account already exists. Feature 2.5 turns sign-in, sign-up-again, forgot-
  password, and a one-time "finish joining" email into a path that issues a FRESH confirmation code while
  KEEPING the account and the password (D-21 A + B). A stuck account is NEVER deleted here. Admins with two
  step login may resend one confirmation email for a member who asks (D-20), and the stuck population is
  counted daily for the health view (M-K23) with no address ever shown.

  # ---- Use Case: Resolving members stuck unconfirmed in the old system (Tasks 1–4, DECIDED) ----------

  @audience:member @usecase:stuck-unconfirmed @category:happy @quality:functional @severity:critical
  Scenario: A stuck member signs in with the old password and finishes joining (AUTH-BDD-0001)
    Given a stuck account from the old system
    When the stuck member signs in with the correct password
    Then the finish-joining decision is "recode_issued"
    And the stuck member sees "M-CONFIRM-FIRST"
    And the stuck member does not see "M-LOGIN-FAIL"
    And a fresh finish-joining code is issued
    And the stuck account is kept
    When the stuck member confirms with the new code
    Then the stuck account is confirmed and the stuck member is signed in
    And a finish-joining event "stuck_account_confirmed" is recorded

  @audience:member @usecase:stuck-unconfirmed @category:happy @quality:functional @severity:critical
  Scenario: A stuck member signs up again and keeps their password (AUTH-BDD-0002)
    Given a stuck account from the old system
    When the stuck member signs up again with the same email
    Then the finish-joining decision is "recode_issued"
    And the stuck member sees "M-CHECK-EMAIL"
    And a fresh finish-joining code is issued
    And the stuck account is kept
    And the stuck member keeps the password they first set

  @audience:member @usecase:stuck-unconfirmed @category:happy @quality:functional @severity:high
  Scenario: A stuck member finishes joining through Forgot password (AUTH-BDD-0003)
    Given a stuck account from the old system
    When the stuck member asks to reset the password
    Then the finish-joining decision is "reset_link_sent"
    And the stuck member sees "M-RESET-SENT"
    And a finish-joining reset link is issued
    And the stuck account is kept
    And finishing a stuck reset does not sign the member in

  @audience:member @usecase:stuck-unconfirmed @category:happy @quality:functional @severity:high
  Scenario: A stuck member confirms from the one-time finish-joining email (AUTH-BDD-0004)
    Given a stuck account from the old system that was not emailed yet
    When the one-time finish-joining email is sent to the account
    Then the finish-joining decision is "email_sent"
    And a fresh finish-joining code is issued
    And a finish-joining event "finish_joining_email_sent" is recorded
    When the stuck member confirms from the email
    Then the stuck account is confirmed and the stuck member is signed in

  @audience:member @usecase:stuck-unconfirmed @category:edge @quality:functional @severity:medium
  Scenario: A stuck member returns after many months (AUTH-BDD-0006)
    Given a stuck account from the old system that is 14 months old
    And no owner rule removes old stuck accounts
    When the stuck member signs in with the correct password
    Then the stuck member sees "M-CONFIRM-FIRST"
    And the stuck account is kept
    And a fresh finish-joining code is issued

  @audience:admin @usecase:stuck-unconfirmed @category:happy @quality:reliability @severity:high
  Scenario: An admin sees how many accounts are stuck and resolved (AUTH-BDD-0022)
    Given a stuck-account snapshot with counts by age and resolved per day
    When an admin opens the stuck-account health view
    Then the view shows the number of stuck accounts by age
    And the view shows how many were confirmed each day
    And the stuck-account view shows no email address

  @audience:admin @usecase:stuck-unconfirmed @category:happy @quality:functional @severity:medium
  Scenario: An admin resends a confirmation email to a stuck member (AUTH-BDD-0023)
    Given a two step admin and a stuck member who asked for help
    When the admin sends a confirmation email to that stuck member
    Then the resend decision is "sent"
    And one standard confirmation email goes to the stuck member
    And the admin never sees the finish-joining code
    And an audit record of the resend is written

  @audience:admin @usecase:stuck-unconfirmed @category:edge @quality:functional @severity:low
  Scenario: A stuck account with a support note stays noted after confirming (AUTH-BDD-0024)
    Given a stuck account that has a support note
    When the stuck member confirms with the new code
    Then the support note is kept
    And the stuck account is confirmed and the stuck member is signed in

  @audience:admin @usecase:stuck-unconfirmed @category:error @quality:reliability @severity:high
  Scenario: The one-time email job resumes without sending duplicates (AUTH-BDD-0025)
    Given 40 stuck accounts and 20 were already emailed once
    When the one-time email job plans its next run
    Then it sends only the 20 that were not emailed
    And no stuck account is emailed twice
    And the plan reports how many remain

  @audience:admin @usecase:stuck-unconfirmed @category:boundary @quality:reliability @severity:high
  Scenario: The one-time email batch stays under the email limit (AUTH-BDD-0026)
    Given an hourly email limit with headroom reserved for live email
    When the one-time email job plans its next run
    Then it sends at most the limit minus the live headroom
    And live sign-up and reset email are never blocked by the batch

  @audience:admin @usecase:stuck-unconfirmed @category:boundary @quality:functional @severity:low
  Scenario: The stuck count updates on the next refresh (AUTH-BDD-0027)
    Given a stuck-account snapshot an admin is viewing
    When a member confirms and the snapshot is recomputed
    Then the refreshed view shows the new stuck count
    And the view shows the time it was last counted

  @audience:admin @usecase:stuck-unconfirmed @category:concurrency @quality:reliability @severity:low
  Scenario: Two admins resend to the same member at once (AUTH-BDD-0029)
    Given a two step admin and a stuck member, with another resend already in flight
    When the admin sends a confirmation email to that stuck member
    Then the resend decision is "deduped"
    And at most one confirmation email is sent to the stuck member

  @audience:admin @usecase:stuck-unconfirmed @category:empty-overflow @quality:functional @severity:low
  Scenario: No stuck accounts remain (AUTH-BDD-0031)
    Given an empty stuck-account snapshot
    When an admin opens the stuck-account health view
    Then the stuck count is 0
    And the one-time email job sends nothing

  @audience:admin @usecase:stuck-unconfirmed @category:timeout @quality:reliability @severity:low
  Scenario: The stuck count is slow to compute (AUTH-BDD-0033)
    Given a stuck-account snapshot with a fresh count still running
    When an admin opens the stuck-account health view
    Then the view shows the last saved stuck count and its time
    And the view shows that a fresh count is still running

  # ---- EXECUTABLE (PR 12b) — the DESTRUCTIVE cleanup/deletion job + the bot case (Tasks 5 + 7, D-21-C) -----
  # Driven by the pure cleanup-decider (delete/keep eligibility, fail-closed) + cleanup-accounts (bounded batch
  # + PII-free health view) under auth-cleanup.steps.ts. 0636 is the critical security guard (a confirmed member
  # is NEVER deleted); 0634/0635 are the retention boundary (data-lifecycle); 0637 the mid-confirmation skip.
  # The job is INERT (no production importer) until a later flagged realization slice performs the delete and
  # propagates it across the primary store, caches, indexes, and the documented backup-expiry window.

  @audience:member @usecase:stuck-unconfirmed @category:adverse @quality:security @severity:high
  Scenario: A bot account is stuck (AUTH-BDD-0016)
    Given a stuck account that was made by a bot
    When the bot tries to sign in with the password it set
    Then the account can never sign in without confirming
    And the account is handled by the owner's bot rule

  @audience:member @usecase:pre-account-takeover @category:boundary @quality:compliance @severity:medium
  Scenario: An unconfirmed account is kept until the cleanup time (AUTH-BDD-0634)
    Given an account unconfirmed for the keep time minus one hour
    When the cleanup job runs
    Then the account still exists

  @audience:member @usecase:pre-account-takeover @category:boundary @quality:compliance @severity:high
  Scenario: An unconfirmed account past the cleanup time is removed (AUTH-BDD-0635)
    Given an account unconfirmed for the keep time plus one hour
    When the cleanup job runs
    Then the account is removed
    And an event with reason "unconfirmed_removed" is recorded
    And the email can sign up again

  @audience:member @usecase:pre-account-takeover @category:negative @quality:security @severity:critical
  Scenario: Cleanup never removes a confirmed account (AUTH-BDD-0636)
    Given a confirmed account made past the keep time
    When the cleanup job runs
    Then the account still exists

  @audience:member @usecase:pre-account-takeover @category:concurrency @quality:reliability @severity:high
  Scenario: Cleanup skips an account that is being confirmed (AUTH-BDD-0637)
    Given an account past the cleanup time with a code sent within the code lifetime
    When the cleanup job runs at the same moment the member types the code
    Then the account is confirmed
    And the cleanup job skips the account

  @audience:member @usecase:pre-account-takeover @category:empty-overflow @quality:reliability @severity:medium
  Scenario: Many unconfirmed accounts are cleaned up in one run (AUTH-BDD-0639)
    Given 10000 accounts past the cleanup time
    When the cleanup job runs
    Then all 10000 are removed within the cleanup run budget
    And no confirmed account is removed

  @audience:admin @usecase:pre-account-takeover @category:happy @quality:compliance @severity:medium
  Scenario: Admins see unconfirmed and removed counts (AUTH-BDD-0640)
    Given a cleanup snapshot with unconfirmed-now and removed-last-day counts
    When an admin opens the auth health page
    Then the view shows how many accounts are unconfirmed now
    And the view shows how many unconfirmed accounts were removed in the last day
    And no email address is shown
