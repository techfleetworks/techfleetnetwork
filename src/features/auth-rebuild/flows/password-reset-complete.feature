# @auth @pending — completing a password reset (saving the new password) in the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the reset slice lands, D-5).
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
@auth @pending
Feature: Complete a password reset (D-26 / D-24 / D-29)
  A reset does NOT sign the member in — it takes them to the login page to sign in fresh (D-26,
  replacing the old auto-sign-in and the ineffective best-effort revocation). Saving a new password
  ends all other sessions server-side. The password rule and leaked-password check (D-24/D-31/D-62)
  apply here too.

  @audience:anonymous @usecase:reset-complete-happy @category:happy @quality:functional @severity:high
  Scenario: Saving a new password sends the member to log in fresh (AUTH-BDD-0222, D-26)
    Given a valid reset link and a rule-passing new password
    When the member saves it
    Then they see "M-RESET-DONE" on the login screen with their email prefilled — they are NOT signed in

  @audience:authenticated @usecase:reset-complete-ends-sessions @category:adverse @quality:security @severity:critical
  Scenario: Saving a new password ends all other sessions (AUTH-BDD-0223)
    Given the member has another active session on a second device
    When they complete the reset
    Then the second device's next request is refused with "M-SIGNED-OUT", reason "session_revoked_password_reset"

  @audience:anonymous @usecase:reset-complete-password-rule @category:boundary @quality:security @severity:high
  Scenario: A rule-breaking new password keeps the link alive and changes nothing (AUTH-BDD-0245 / 0238)
    Given a reset form
    When a password that breaks the 12/4-kind/72-byte rule (or 73 bytes) is saved
    Then "M-PASSWORD-RULE" shows, the link still works, and the old password is unchanged, reason "reset_password_rule"

  @audience:anonymous @usecase:reset-complete-leaked @category:adverse @quality:security @severity:high
  Scenario: A breached new password is refused and the old one stays (AUTH-BDD-0246)
    Given the leaked-password check
    When a known-breached password is saved
    Then "M-PASSWORD-RULE" shows with the "not in a known data leak" rule and the old password is unchanged

  @audience:anonymous @usecase:reset-complete-link-single-use @category:concurrency @quality:security @severity:high
  Scenario: The reset link is single-use across tabs (AUTH-BDD-0252)
    Given the reset link opened in two tabs
    When the first tab saves a new password
    Then the second tab shows "M-LINK-USED"

  @audience:authenticated @usecase:reset-complete-other-account @category:edge @quality:security @severity:high
  Scenario: A link used while signed in to a different account does not change that account (AUTH-BDD-0254)
    Given a member is signed in to account B and opens a reset link for account A
    When the page loads
    Then "M-OTHER-ACCOUNT" shows with "Sign out and continue"; account B's password is not changed
    And pressing the button ends account B's session on the server

  @audience:anonymous @usecase:reset-complete-wrong-session @category:adverse @quality:security @severity:high
  Scenario: A normal session cannot be used as a reset session (AUTH-BDD-0255)
    Given a normal (non-reset) session
    When it tries to use the reset step
    Then it is refused, reason "reset_not_reset_session"

  @audience:admin @usecase:reset-complete-admin @category:permission @quality:security @severity:critical
  Scenario: An admin reset ends all other sessions and re-requires two-step (AUTH-BDD-0263 / 0264)
    Given an admin completing a password reset
    When the new password is saved
    Then all other admin sessions end and admin actions require the two-step check again
    And an attacker who reset via a stolen email still cannot act, seeing "M-TWO-STEP-ASK", reason "admin_reset_needs_two_step"
