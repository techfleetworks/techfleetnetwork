# @auth @pending — the email+password sign-in behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (goes executable when the login slice lands,
# D-5 build order). Tracked in features/bdd-index.json; skipped by the cucumber default via `not @pending`.
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 value registry. Decisions cited inline.
#
# OPEN (NOT encoded — no settled decision to assert; digest section M):
#   - 0771: whether a RIGHT password on an UNCONFIRMED account may show "M-CONFIRM-FIRST" (owner to
#     confirm; it conflicts with the same-response/enumeration invariant in enumeration-resistance.feature).
#   - D-61 disposable-domain refusal AT login (D-68: scenarios not yet written).
@auth @pending
Feature: Sign in with email and password (D-13 / D-19 / D-24 / D-79 / D-80)
  A correct password with a solved captcha is never hard-locked — the limiter only slows down
  (D-19). Only the server writes rate-limit state; the lockout identity is derived server-side,
  never from a client parameter. Rate-limit numbers are the decided D-72 values.

  @audience:anonymous @usecase:login-success @category:happy @quality:functional @severity:high
  Scenario: A valid member signs in and is recorded (AUTH-BDD-0753)
    Given a confirmed member with the correct password and a solved captcha
    When they sign in
    Then a session starts and the event kind "login_succeeded" is recorded
    And they are returned to their saved return page if one is valid, else the dashboard (D-79 / D-80)

  @audience:anonymous @usecase:login-wrong-password @category:negative @quality:functional @severity:high
  Scenario: A wrong password fails and counts exactly one failed try (AUTH-BDD-0769 / 0773)
    Given a confirmed member
    When they submit a wrong password
    Then they see "M-LOGIN-FAIL" with reason "login_wrong_password"
    And exactly one failed try is counted
    But an engine error, timeout, missing/expired captcha, or empty password counts no failed try

  @audience:anonymous @usecase:login-no-account @category:adverse @quality:security @severity:critical
  Scenario: An email with no account gets the same answer and timing as a wrong password (AUTH-BDD-0770)
    Given an email that belongs to no account
    When a sign-in is attempted
    Then the reply is "M-LOGIN-FAIL", padded to the 500 ms minimum response, identical to a real account's wrong password

  @audience:anonymous @usecase:login-captcha-after-fails @category:boundary @quality:security @severity:high
  Scenario: After 5 wrong tries the next sign-in must pass a captcha first (AUTH-BDD-0765)
    Given a member who has failed 5 times within the 15-minute window
    When they attempt to sign in again
    Then they must pass "M-CAPTCHA" before the password is checked, reason "captcha_required"
    And the account is NOT locked

  @audience:anonymous @usecase:login-correct-password-never-locked @category:boundary @quality:security @severity:critical
  Scenario: A correct password with a solved captcha signs in even after 5 fails (AUTH-BDD-1197, D-19)
    Given a member who has already failed 5 times
    When they submit the correct password with a solved captcha
    Then they are signed in — a correct password is never hard-locked, only slowed

  @audience:anonymous @usecase:login-rate-limited @category:adverse @quality:security @severity:high
  Scenario: 10 attempts in 15 minutes from one source is throttled without touching the account (AUTH-BDD-0776)
    Given 10 sign-in attempts in 15 minutes from one IP/device source
    When another attempt is made from that source
    Then it is refused with "M-TOO-MANY", reason "rate_limited_address", and the identity engine is not asked
    And the throttle counts the real source, not the server address

  @audience:anonymous @usecase:login-engine-error @category:error @quality:reliability @severity:high
  Scenario: An engine 5xx shows a service error, not a login failure, and counts no failed try (AUTH-BDD-0762)
    Given the identity engine returns a 5xx
    When a sign-in is attempted
    Then the member sees "M-SERVICE-DOWN" (not "M-LOGIN-FAIL"), reason "login_engine_error", and no failed try is counted

  @audience:anonymous @usecase:login-open-redirect @category:adverse @quality:security @severity:critical
  Scenario: A hostile return path is refused and the default page is used (AUTH-BDD-0778)
    Given a return path of "/\evil.example", "//evil.example", "https://evil.example/login", or "javascript:alert(1)"
    When sign-in succeeds
    Then the member lands on the default page, stays on-site, and reason "redirect_refused" is recorded

  @audience:anonymous @usecase:login-events-no-secrets @category:adverse @quality:security @severity:critical
  Scenario: Sign-in events never carry a secret (AUTH-BDD-0775)
    Given any sign-in attempt
    When its events are written
    Then no event holds the password, captcha token, session token, or plain email

  @audience:admin @usecase:login-admin-two-step @category:permission @quality:security @severity:critical
  Scenario: An admin cannot reach an admin page until the enforced two-step passes (AUTH-BDD-0789 / 0791)
    Given an admin who has entered the correct password
    When the password is accepted
    Then they see "M-TWO-STEP-ASK" and no admin page loads until two-step passes
    And a session without two-step is refused by the server and the database for any admin action, reason "admin_two_step_missing"
