# @auth @pending — registration (email sign-up) behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the sign-up slice lands, D-5).
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
#
# OPEN (NOT encoded; digest section M):
#   - D-64 (consent wording, news-email box defaults are build-time).
#   - Google sign-up captcha requirement (0130 "owner to confirm; safe default yes") — lives in google-oauth.feature.
#   - D-68: guardian / 13-17 scenarios in old drafts are RETIRED by D-57 and deliberately absent here.
@auth @pending
Feature: Sign up with email and password (D-45 / D-18 / D-57 / D-24 / D-73)
  Sign-up is ONE all-or-nothing command owned by the auth service (D-45): validate first (consent,
  age 18+, sanctions — all fail closed), create through the admin API, write consent atomically, and
  delete the just-created account if any later required step fails ("a mid-flow failure leaves no
  account"). The confirmation email is sent synchronously — an account never exists without its
  email having been sent (D-73).

  @audience:anonymous @usecase:signup-happy @category:happy @quality:functional @severity:high
  Scenario: A valid sign-up creates the account and sends one 8-digit code (AUTH-BDD-0034 / 0036)
    Given a valid email, a rule-passing password, ticked consent, and a solved captcha
    When the person signs up
    Then they see "M-CHECK-EMAIL" and receive one email with an 8-digit code and a "Confirm my email" button
    And the consent with its notice version is saved atomically with the account, news-email unticked by default
    And confirming leads to signed in with reason "signup_confirmed"

  @audience:anonymous @usecase:signup-atomic-rollback @category:error @quality:reliability @severity:critical
  Scenario: A mid-flow failure leaves no account (AUTH-BDD-0055 / 0097 / 0098, D-45)
    Given a sign-up where a required step fails after the account row is created
    When the command cannot complete
    Then the just-created account is compensated (deleted) and no half-made account remains

  @audience:anonymous @usecase:signup-email-send-down @category:error @quality:reliability @severity:critical
  Scenario: If the confirmation email cannot be sent, no account is left behind (AUTH-BDD-0053, D-73)
    Given the email sender is down
    When a sign-up is attempted for any account state
    Then the person sees "M-SEND-DOWN", no new account is created, existing accounts are untouched, reason "email_send_failed"

  @audience:anonymous @usecase:signup-age-sanctions-fail-closed @category:adverse @quality:security @severity:critical
  Scenario: A failed age or sanctions check refuses the sign-up with no account (AUTH-BDD-0077, D-57 / D-58 / D-31)
    Given a sign-up that fails the 18+ age check or the sanctions check (which fails closed)
    When it is submitted
    Then the person sees "M-SAFETY-BLOCK", no account and no session are created, reason "safety_block"

  @audience:anonymous @usecase:signup-password-rule @category:boundary @quality:security @severity:high
  Scenario: The password rule is enforced server-side at the exact boundary (AUTH-BDD-0065 / 0074, D-24)
    Given the 12-character / 4-kind / max-72-byte password rule
    When a password one short of the minimum, or 73 bytes, is submitted
    Then the server (not just the screen) refuses with "M-PASSWORD-RULE", reason "password_rule"
    But the minimum-length password and an exactly-72-byte password are accepted

  @audience:anonymous @usecase:signup-leaked-password @category:adverse @quality:security @severity:high
  Scenario: A password found in a known breach is refused, failing closed (D-31 / D-62)
    Given the leaked-password (k-anonymity) check
    When a known-breached password is submitted at sign-up
    Then it is refused with "M-PASSWORD-RULE" and, if the check cannot run, the sign-up fails closed

  @audience:anonymous @usecase:signup-repeat-unconfirmed @category:edge @quality:security @severity:high
  Scenario: Repeat sign-up on an unconfirmed email asks for a new password at confirmation (AUTH-BDD-0056, D-56)
    Given an email with an existing UNCONFIRMED account
    When the person signs up again
    Then they are asked to set the password at confirmation time ("M-SET-NEW-PASSWORD"), never silently kept or overwritten

  @audience:anonymous @usecase:signup-rate-limited @category:adverse @quality:security @severity:medium
  Scenario: Sign-up is rate-limited per IP without affecting other sources (AUTH-BDD-0084)
    Given 5 sign-ups in one hour from one IP (the decided signup limit)
    When a sixth is attempted from that IP
    Then it is refused with "M-TOO-MANY" and other IPs are unaffected

  @audience:anonymous @usecase:signup-ignores-injected-role @category:adverse @quality:security @severity:critical
  Scenario: An injected privileged field is ignored (AUTH-BDD-0085)
    Given a sign-up payload that includes "role":"admin"
    When it is processed
    Then the role is ignored, no privilege is granted, reason "unexpected_field"

  @audience:anonymous @usecase:signup-double-submit @category:concurrency @quality:reliability @severity:high
  Scenario: A double submit creates one account and one email (AUTH-BDD-0086 / 0087)
    Given a sign-up submitted twice (double-press, or the same email in two tabs)
    When both requests arrive
    Then exactly one account and one email result, the captcha token is checked once, and only the newest code works

  @audience:anonymous @usecase:signup-events-no-secrets @category:adverse @quality:security @severity:critical
  Scenario: Sign-up logs never carry a secret (AUTH-BDD-0091)
    Given any sign-up attempt
    When its events are written
    Then no log holds the password, code, token, or plain email
