# @auth @pending — two-step (TOTP) behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the two-step slice lands — D-5
# puts two-step last in build order). Tracked in the index; skipped by `not @pending`.
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
#
# SUPERSEDED DRAFTS (deliberately NOT encoded — the Decision Record overrides the older scenarios;
# D-68 sync owed):
#   - 0870 / 0881 "another admin RESETS the authenticator": contradicts D-67 — the decided recovery is
#     a SECOND ADMIN DELETING AND RE-CREATING the account (no factor-reset / break-glass path).
#   - 0845 "turn two-step off with a PASSWORD": contradicts D-63(d) — turn-off uses a FRESH CODE.
@auth @pending
Feature: Two-step login with TOTP (D-14 / D-55 / D-28 / D-67)
  Two-step is TOTP only — no SMS, no recovery or backup codes (D-14). Members are optional; admins
  are enforced (D-13). Five wrong codes lock the factor for 15 minutes, server-side (D-55). Losing
  the authenticator is recovered by an admin deleting and re-creating the account (D-14 / D-67), an
  audited admin action — there is no self-serve factor reset.

  @audience:authenticated @usecase:two-step-pass @category:happy @quality:security @severity:high
  Scenario: A correct code raises the session to the two-step level (AUTH-BDD-0841)
    Given a member with two-step enabled who entered the right password
    When they enter the correct 6-digit TOTP code
    Then the session reaches the two-step level, kind "two_step_passed"

  @audience:authenticated @usecase:two-step-window @category:boundary @quality:security @severity:medium
  Scenario: A code from the previous 30-second window works; a 70-second-old code does not (AUTH-BDD-0853 / 0854)
    Given the standard rotating TOTP window
    When a 20-second-old code is entered
    Then it works
    But a 70-second-old code is refused with "M-TWO-STEP-FAIL"

  @audience:authenticated @usecase:two-step-lockout @category:adverse @quality:security @severity:high
  Scenario: Five wrong codes lock the factor for 15 minutes (AUTH-BDD-0855 / 0860 / 0877, D-55)
    Given a member entering two-step codes
    When they enter 5 wrong codes
    Then they see "M-TOO-MANY" with a 15-minute wait, the code is not checked while locked, reason "two_step_try_limit_reached"

  @audience:authenticated @usecase:two-step-wrong-code @category:negative @quality:security @severity:medium
  Scenario: A single wrong code reports failure without a service error (AUTH-BDD-0856)
    Given a member on the two-step screen
    When they enter a wrong code
    Then they see "M-TWO-STEP-FAIL", reason "two_step_wrong_code"

  @audience:authenticated @usecase:two-step-reused-code @category:adverse @quality:security @severity:high
  Scenario: A reused code is refused and a double submit accepts only one (AUTH-BDD-0857 / 0862)
    Given a code that was just accepted
    When the same code is submitted again, including twice in the same second
    Then exactly one submission is accepted and the reuse is refused

  @audience:authenticated @usecase:two-step-engine-error @category:error @quality:reliability @severity:high
  Scenario: An engine error on the code check counts no wrong code (AUTH-BDD-0852)
    Given the engine returns a 5xx on the code check
    When a code is submitted
    Then the member sees "M-SERVICE-DOWN" and no wrong code is counted

  @audience:authenticated @usecase:two-step-input-hygiene @category:boundary @quality:functional @severity:low
  Scenario: Only the first 6 digits are kept and an empty code is not counted (AUTH-BDD-0865 / 0866)
    Given the two-step input
    When more than 6 digits are entered
    Then only the first 6 are kept
    And an empty code gives "M-FIELD-EMPTY" and is not counted as a wrong try

  @audience:admin @usecase:two-step-admin-enforced @category:permission @quality:security @severity:critical
  Scenario: An admin with no authenticator must enrol before reaching any admin page (AUTH-BDD-0864 / 0861)
    Given an admin with no authenticator set up
    When they sign in
    Then they see "M-TWO-STEP-NEEDED", no admin page loads until two-step is set up and verified, and they cannot turn two-step off

  @audience:authenticated @usecase:two-step-turn-off-fresh-code @category:edge @quality:security @severity:high
  Scenario: Turning two-step off needs a recent login and a fresh code, and removes all authenticators (AUTH-BDD-0863 / 0847, D-63d)
    Given a member turning two-step off
    When the last sign-in is older than 60 minutes
    Then "M-RECENT-LOGIN" is required first
    And turning it off requires a fresh code (not a password), removes ALL authenticators, and emails "M-FACTOR-CHANGED-EMAIL"

  @audience:admin @usecase:two-step-destructive-step-up @category:permission @quality:security @severity:critical
  Scenario: A destructive admin action requires a step-up code at the moment of the action (AUTH-BDD-0859, D-28)
    Given an admin performing an action that deletes data
    When the action is invoked
    Then the server requires a fresh step-up TOTP code, verified server-side, or refuses with reason "admin_two_step_missing"
