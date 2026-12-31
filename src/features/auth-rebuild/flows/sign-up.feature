# @auth — registration (email sign-up) behaviour of the auth rebuild (Feature 2.1 + the server safety
# checks of Feature 2.4). PR 10 makes the sign-up COMMAND executable: the scenarios below drive the PURE
# signup decider (src/features/auth-rebuild/domain/signup/signup-decider.ts) through the real settings
# registry — no literal duration/length, no wall clock, no I/O (ADR 20261212-auth-rebuild-signup).
#
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + the 2026-12-12 owner build-time spec D-81
# (tickets 2.1 + 2.4, "Owner requirement update"): sign up collects ONLY email, password, and
# confirm-password; name and date of birth move to the profile. The server 18+ age check at the
# collection point is the REQUIRED "18 or older" attestation box (D-57). Three Agreements boxes, exact
# labels in src/features/auth-rebuild/domain/signup/signup-rules.ts: 18+ (required), Privacy/Terms
# (required), marketing (optional, EmailOctopus opt-in). The pre-D-81 "type my name" step is retired here.
#
# STEP GLUE NOTE (recorded in the ADR): the member-facing MESSAGE assertion, the "Create account" submit,
# the "no email" assertion, and the event assertions use sign-up-specific wording ("the sign up shows …",
# "I submit the sign up", "a sign up event/failure event with reason …"). That is BY DESIGN: cucumber step
# definitions are global, and the confirm flow already owns the un-prefixed "I see M-CHECK-EMAIL" / "I press
# {string}" / "no email is sent" / '… event with reason "…" is recorded' glue against its own world. The
# scenario IDENTITY (id, title, behaviour) matches Notion; only the glue phrasing is flow-scoped.
#
# STILL @pending (committed spec, enforced by another flow or a later slice, NOT this command):
#   - AUTH-BDD-0145 (the email's Sign-in button pre-fills the address) — email-template / UI nav slice.
#   - AUTH-BDD-0624 (an attacker LOGS IN before confirm) — sign-in flow (sign-in.feature).
#   - AUTH-BDD-0626 / 0627 (typing the code at confirm) — confirm flow (confirm-signup.feature) enforcement.
#   - AUTH-BDD-0638 (an attacker asks for a RESET) — password-reset-request flow.
#   - AUTH-BDD-1186 (safety runs for email AND Google) — the Google row lands with PR 11; executable then.
#   - AUTH-BDD-1187 (member pages refuse without consent) — authorization middleware slice, not sign-up.
@auth
Feature: Sign up with email and password (D-45 / D-18 / D-57 / D-24 / D-73 / D-81)
  Sign-up is ONE all-or-nothing command owned by the auth service (D-45): the server re-checks the screen
  (D-24), requires both the 18+ and privacy/terms boxes (D-18 / D-57), verifies the human check (D-8),
  runs sanctions + age FAIL CLOSED (D-57 / D-58) and the leaked-password check FAIL CLOSED (D-62), then
  creates the account through the admin API and writes consent atomically, sending the confirmation email
  synchronously (D-73) — an account never exists without its email having been sent, and any later failure
  deletes the just-created account. Every account state returns the SAME neutral M-CHECK-EMAIL (D-30); only
  the account change and the email differ. A new account is ALWAYS the member role only.

  # ---- New member signs up with email (ticket 2.1 core) -------------------------------------------

  @audience:member @usecase:signup-email @category:happy @quality:functional @severity:critical
  Scenario: I sign up with email and confirm with the code (AUTH-BDD-0034)
    Given no account uses the email "ana@example.com"
    And I enter the email "ana@example.com" and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up
    Then the sign up shows M-CHECK-EMAIL
    And one account is created with the member role
    And I get a confirmation code email with a "Confirm my email" button
    And a sign up event with reason "account_created" and the request id is recorded

  @audience:member @usecase:signup-email @category:happy @quality:compliance @severity:high
  Scenario: I agree to the privacy notice and terms when I sign up (AUTH-BDD-0036)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And the privacy notice version is the configured version
    And I tick the 18 or older box
    And I tick the privacy and terms box
    When I submit the sign up
    Then a consent record with the configured notice version is saved with my new account
    And the consent record and the account are saved in one step
    And the optional marketing subscribe is not fired unless I tick the marketing box

  @audience:member @usecase:signup-email @category:error @quality:reliability @severity:high
  Scenario: The person check fails to load (AUTH-BDD-0057)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And the person check cannot load
    When I submit the sign up
    Then the sign up shows M-CAPTCHA
    And no account is created
    And a sign up event with reason "captcha_load_failed" is recorded

  @audience:member @usecase:signup-email @category:negative @quality:functional @severity:high
  Scenario: My password does not meet the rules (AUTH-BDD-0073)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a password that breaks the rules
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up
    Then the sign up shows M-PASSWORD-RULE
    And no account is created
    And no sign up email is sent

  @audience:member @usecase:signup-email @category:negative @quality:security @severity:critical
  Scenario: The auth service checks the password rule, not only the screen (AUTH-BDD-0074)
    Given a sign up request reaches the auth service without the screen
    And I enter a valid email and a password that breaks the rules
    When I submit the sign up
    Then the sign up is refused with M-PASSWORD-RULE
    And no account is created
    And a sign up failure event with reason "password_rule" is recorded

  @audience:member @usecase:signup-email @category:negative @quality:compliance @severity:high
  Scenario: I do not tick the agree box (AUTH-BDD-0075)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I leave the privacy and terms box unticked
    And I complete the person check
    When I submit the sign up
    Then the sign up shows M-CONSENT-NEEDED
    And no account is created
    And no sign up email is sent

  @audience:member @usecase:signup-email @category:negative @quality:compliance @severity:critical
  Scenario: The safety checks block my sign up (AUTH-BDD-0077)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    And the sanctions or age check does not pass
    When I submit the sign up
    Then the sign up shows M-SAFETY-BLOCK
    And no account is created
    And no session is started
    And a sign up failure event with reason "safety_block" is recorded

  @audience:member @usecase:signup-email @category:adverse @quality:security @severity:critical
  Scenario: A request that skips the screen cannot skip the checks (AUTH-BDD-0079)
    Given a sign up request reaches the auth service without the screen
    And I enter a valid email and a rule-passing password
    And the request has no person check token and no safety check answers
    When I submit the sign up
    Then no account is created
    And no sign up email is sent
    And a sign up failure event with reason "checks_missing" is recorded

  @audience:admin @usecase:signup-email @category:adverse @quality:security @severity:critical
  Scenario: A sign up request that asks for admin rights gets none (AUTH-BDD-0085)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    And the sign up data includes the field "role" set to "admin"
    When I submit the sign up
    Then the new account has no admin rights
    And the injected field is dropped
    And a sign up event with reason "unexpected_field" is recorded

  # ---- A real person vs a bot (ticket 2.3 / 2.4 captcha) ------------------------------------------

  @audience:member @usecase:bot-signup @category:happy @quality:functional @severity:high
  Scenario: A real person with a solved captcha signs up (AUTH-BDD-0357)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up
    Then the sign up shows M-CHECK-EMAIL
    And the captcha token is checked exactly once
    And a sign up event with reason "signup_accepted" and the request id is recorded

  # ---- Existing email and password member signs up again (ticket 2.1) -----------------------------

  @audience:member @usecase:signup-existing-email @category:happy @quality:security @severity:critical
  Scenario: I sign up again with my email and my same password (AUTH-BDD-0144)
    Given I have a confirmed password account for "ana@example.com"
    When I submit the sign up for that email
    Then the sign up shows M-CHECK-EMAIL
    And the sign up form is not shown
    And I get an "already have an account" email
    And the email has a "Sign in" button
    And the email has a "Reset password" button
    And no new account is created
    And a sign up event with reason "signup_existing_confirmed" is recorded

  @audience:member @usecase:signup-existing-email @category:edge @quality:security @severity:critical
  Scenario: I sign up again with my email and a different password (AUTH-BDD-0147)
    Given I have a confirmed password account for "ana@example.com"
    When I submit the sign up for that email
    Then the sign up shows M-CHECK-EMAIL
    And the account password is not changed
    And no new account is created

  @audience:member @usecase:signup-existing-email @category:edge @quality:functional @severity:medium
  Scenario: My account has both a password and Google (AUTH-BDD-0149)
    Given I have a confirmed account linked to both a password and Google
    When I submit the sign up for that email
    Then I get an "already have an account" email
    And the email has a "Sign in" button
    And the email has a "Continue with Google" button

  @audience:member @usecase:signup-existing-email @category:negative @quality:security @severity:high
  Scenario: The already have an account email changes nothing (AUTH-BDD-0156)
    Given I have a confirmed password account for "ana@example.com"
    When I submit the sign up for that email
    Then the email carries no code
    And no button in the email changes my account by being opened

  @audience:member @usecase:signup-existing-email @category:adverse @quality:security @severity:critical
  Scenario: Someone else's unconfirmed sign up used my email first (AUTH-BDD-0158)
    Given an unconfirmed account with my email was made by someone else
    When I submit the sign up for that email
    Then the sign up shows M-CHECK-EMAIL
    And I must set my password before I am signed in
    And the password from the other sign up never works
    And a sign up event with reason "repeat_unconfirmed_signup" is recorded

  @audience:member @usecase:signup-existing-email @category:adverse @quality:security @severity:high
  Scenario: I sign up again before I confirmed my first sign up (AUTH-BDD-0159)
    Given an unconfirmed account with my email was made by someone else
    When I submit the sign up for that email
    Then the sign up shows M-CHECK-EMAIL
    And I get a confirmation code email with a "Confirm my email" button
    And only the newest sign up code works

  @audience:admin @usecase:signup-existing-email @category:adverse @quality:security @severity:critical
  Scenario: An admin who signs up again keeps the same rights (AUTH-BDD-0161)
    Given I am an admin with a confirmed password account
    When I submit the sign up for that email
    Then the sign up shows M-CHECK-EMAIL
    And the account role is not changed
    And the account password is not changed

  @audience:member @usecase:signup-existing-email @category:concurrency @quality:security @severity:medium
  Scenario: I sign up again while I am signed in on another device (AUTH-BDD-0163)
    Given I have a confirmed password account for "ana@example.com"
    When I submit the sign up for that email
    Then my sign up changes no session

  @audience:member @usecase:signup-existing-email @category:permission @quality:security @severity:critical
  Scenario: Repeat sign up never changes my password, name, or role (AUTH-BDD-0164)
    Given I have a confirmed password account for "ana@example.com"
    When I submit the sign up for that email
    Then the account password is not changed
    And the account role is not changed

  # ---- Existing Google member signs up again (ticket 2.1, email path only) ------------------------

  @audience:member @usecase:signup-existing-google @category:happy @quality:security @severity:high
  Scenario: I try the email and password form with my Google email (AUTH-BDD-0168)
    Given I have a confirmed account that uses only Google
    When I submit the sign up for that email
    Then the sign up shows M-CHECK-EMAIL
    And I get an "account uses Google" email
    And the email has a "Continue with Google" button
    And no password is added to my account

  @audience:member @usecase:signup-existing-google @category:adverse @quality:security @severity:critical
  Scenario: Someone tries to add a password to my Google account (AUTH-BDD-0178)
    Given I have a confirmed account that uses only Google
    When I submit the sign up for that email
    Then no password is added to my account
    And I get an "account uses Google" email

  # ---- Pre-account-takeover (sign-up legs only; login/reset legs are their own flows) --------------

  @audience:member @usecase:pre-account-takeover @category:happy @quality:security @severity:critical
  Scenario: I sign up with my own email after an attacker did (AUTH-BDD-0625)
    Given an unconfirmed account with my email was made by someone else
    When I submit the sign up for that email
    Then the sign up shows M-CHECK-EMAIL
    And I get a confirmation code email with a "Confirm my email" button
    And the password from the other sign up never works

  @audience:member @usecase:pre-account-takeover @category:concurrency @quality:security @severity:critical
  Scenario: An attacker signs up again right before I confirm (AUTH-BDD-0628)
    Given an unconfirmed account with my email was made by someone else
    When I submit the sign up for that email
    Then I must set my password before I am signed in
    And the password from the other sign up never works

  # ---- Someone tries to give themselves admin rights through sign up (ticket 2.4) -----------------

  @audience:member @usecase:self-grant-admin @category:happy @quality:security @severity:high
  Scenario: A new member gets the member role only (AUTH-BDD-0660)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up
    Then the only role on my account is the member role
    And a sign up event with reason "account_created" and the request id is recorded

  @audience:member @usecase:self-grant-admin @category:adverse @quality:security @severity:critical
  Scenario Outline: Role fields in sign up data are dropped (AUTH-BDD-0661)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    And the sign up data includes the field "<field>" set to "admin"
    When I submit the sign up
    Then the account has no admin role
    And the injected field is dropped
    And a sign up event with reason "disallowed_field_dropped" and the request id is recorded

    Examples:
      | field              |
      | role               |
      | roles              |
      | is_admin           |
      | admin              |
      | app_metadata.role  |
      | user_metadata.role |

  @audience:member @usecase:self-grant-admin @category:concurrency @quality:security @severity:high
  Scenario: Many sign ups with role fields at once get no roles (AUTH-BDD-0666)
    Given 50 sign up requests each carry a role field for a free email
    When the auth service handles the 50 sign ups
    Then none of the 50 accounts has an admin role

  # ---- Other sign-up security use cases the command owns (ticket 2.1) -----------------------------

  @audience:member @usecase:signup-injection @category:happy @quality:security @severity:high
  Scenario: A member signs up with a normal name and email (AUTH-BDD-0447)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up
    Then one account is created with the member role

  @audience:member @usecase:signup-tocttou @category:concurrency @quality:security @severity:high
  Scenario: Two devices sign up with the same email at once (AUTH-BDD-0532)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When two devices submit the same sign up at once
    Then exactly one account is created
    And the second sign up makes no new account

  @audience:member @usecase:signup-enumeration @category:happy @quality:security @severity:high
  Scenario: A new member signs up and gets the normal answer (AUTH-BDD-0548)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up
    Then the sign up shows M-CHECK-EMAIL
    And the neutral answer is the same one every account state shows

  # ---- Activity-log emission for the sign-up flow (Feature 1.14, de-pended by this flow's rebuild) ---
  # Rule A of check-auth-requirement-traceability: once the sign-up flow is executable, the 1.14 scenarios
  # deferred to it come LIVE. They drive the SAME decider; each emitted event is built into a real
  # AuthActivityEvent and validated through the production activity-log contract (authActivityRequestSchema
  # — typed, closed-to-unknown-fields, IDENT-shaped, no raw secret), so "the sign-up records a typed,
  # no-secret, request-id-carrying event per step" is proven end to end, not asserted on an array alone.

  @audience:admin @usecase:activity-signup @category:happy @quality:observability @severity:high
  Scenario: An admin sees each sign up step as an event with a reason (AUTH-BDD-0038)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up and its events are recorded
    Then every recorded sign up event is a valid typed activity event
    And the recorded sign up events include the steps "signup_requested, captcha_solved, safety_checks_passed, account_created, signup_email_sent"
    And every recorded sign up event carries the one request id

  @audience:member @usecase:activity-signup @category:error @quality:reliability @severity:high
  Scenario: Recording the sign up event fails (AUTH-BDD-0058)
    Given a sign up event cannot be written to the activity log
    When the failed write is itself recorded
    Then an "event_write_failed" event is recorded as a valid typed activity event
    And no sign up event is swallowed

  @audience:admin @usecase:activity-signup @category:error @quality:observability @severity:high
  Scenario: An admin sees email send failures with their reason (AUTH-BDD-0061)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    And the confirmation email fails to send
    When I submit the sign up and its events are recorded
    Then a sign up failure event with reason "email_send_failed" is recorded
    And every recorded sign up event is a valid typed activity event

  @audience:admin @usecase:activity-signup @category:timeout @quality:observability @severity:high
  Scenario: An admin sees timeouts with their reason (AUTH-BDD-0099)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    And the identity engine times out
    When I submit the sign up and its events are recorded
    Then a sign up failure event with reason "identity_engine_timeout" is recorded
    And every recorded sign up event is a valid typed activity event

  @audience:admin @usecase:activity-signup @category:happy @quality:observability @severity:high
  Scenario: Each step of a repeat sign up records an event with one request id (AUTH-BDD-0146)
    Given an unconfirmed account with my email was made by someone else
    When I submit the sign up for that email and its events are recorded
    Then the recorded sign up events include the steps "repeat_unconfirmed_signup, signup_email_sent"
    And every recorded sign up event carries the one request id

  @audience:admin @usecase:activity-signup @category:error @quality:observability @severity:high
  Scenario: An admin sees repeat sign up events with their reason (AUTH-BDD-0154)
    Given an unconfirmed account with my email was made by someone else
    When I submit the sign up for that email and its events are recorded
    Then a sign up event with reason "repeat_unconfirmed_signup" is recorded
    And every recorded sign up event is a valid typed activity event

  @audience:admin @usecase:activity-signup @category:happy @quality:observability @severity:high
  Scenario: An admin sees the deletion and the new sign up as separate events (AUTH-BDD-0187)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    And the confirmation email fails to send
    When I submit the sign up and its events are recorded
    Then the recorded sign up events include the steps "account_created, email_send_failed"
    And the account creation and its compensation are two separate events

  @audience:member @usecase:activity-signup @category:edge @quality:observability @severity:high
  Scenario: Every captcha step on sign up is recorded with Turnstile's error code (AUTH-BDD-0377)
    Given a sign up whose person check is refused with the upstream code "timeout-or-duplicate"
    When I submit the sign up and its events are recorded
    Then a captcha event is recorded carrying the upstream code "timeout-or-duplicate"
    And every recorded sign up event is a valid typed activity event

  @audience:member @usecase:activity-signup @category:adverse @quality:security @severity:critical
  Scenario: One request id follows my sign up through every layer with no secrets logged (AUTH-BDD-0378)
    Given no account uses the email "ana@example.com"
    And I enter a valid email and a rule-passing password
    And I tick the 18 or older box
    And I tick the privacy and terms box
    And I complete the person check
    When I submit the sign up and its events are recorded
    Then every recorded sign up event carries the one request id
    And no recorded sign up event contains the password, the raw email, a code, or a token

  # =================================================================================================
  # Committed @pending — enforced by another flow or a later slice (see the header). Each stays in the
  # index as a tracked spec, never silently dropped, and becomes executable when its owner lands.
  # =================================================================================================

  @pending @audience:member @usecase:signup-existing-email @category:accessibility @quality:accessibility @severity:medium
  Scenario: The Sign in button in the email takes me to sign in with my email filled in (AUTH-BDD-0145)
    Given I got the email that says I already have an account
    When I press "Sign in" in the email
    Then the sign in screen opens with my email filled in

  @pending @audience:member @usecase:pre-account-takeover @category:negative @quality:security @severity:critical
  Scenario: An attacker who used my email cannot log in before it is confirmed (AUTH-BDD-0624)
    Given an attacker signed up with my email and a password the attacker chose
    And the account is not confirmed
    When the attacker logs in with that password
    Then no session is started
    And the attacker sees M-CONFIRM-FIRST

  @pending @audience:member @usecase:pre-account-takeover @category:boundary @quality:functional @severity:high
  Scenario: One sign up then confirm keeps my password (AUTH-BDD-0627)
    Given only one sign up was made with my email
    When I type the code from my email to confirm
    Then I am signed in with that password

  @pending @audience:member @usecase:pre-account-takeover @category:permission @quality:security @severity:high
  Scenario: The attacker cannot reset the unconfirmed account's password (AUTH-BDD-0638)
    Given an attacker made an unconfirmed account with my email
    When the attacker asks for a password reset for my email
    Then the attacker sees M-RESET-SENT
    And the reset email goes only to my email address

  @pending @audience:member @usecase:business-logic @category:adverse @quality:compliance @severity:critical
  Scenario Outline: The safety checks run on the server for every way of joining (AUTH-BDD-1186)
    Given I join with <method>
    When the Auth service reaches the safety check step
    Then the sanctions and age checks run in the Auth service
    And my account is not active until they pass

    Examples:
      | method   |
      | email    |
      | Google   |

  @pending @audience:member @usecase:business-logic @category:adverse @quality:compliance @severity:high
  Scenario: Skipping the consent step gives no access (AUTH-BDD-1187)
    Given I confirmed my email and passed the safety checks
    When I call member pages without accepting the privacy notice
    Then I am refused with M-CONSENT-NEEDED and reason "consent_missing"
