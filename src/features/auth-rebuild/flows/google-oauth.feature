# @auth @pending — Google / OAuth sign-in behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the Google slice lands, D-5).
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
#
# OPEN (NOT encoded; digest section M): whether the Google path also requires a captcha
# (0130 "owner to confirm; safe default yes"); the session-over-Google use case was not digested.
@auth @pending
Feature: Google / OAuth sign-in (D-46 / D-12 / D-78 / D-75)
  OAuth runs server-side: the authorization-code exchange with PKCE keeps the code_verifier
  server-side, binds state to the starting browser, and issues an opaque device-bound reference —
  the browser never calls exchangeCodeForSession (D-46). A Google identity is NEVER auto-linked to an
  unconfirmed account (D-12), the fix for the account-takeover that exposed 61 of 2,273 accounts.

  @audience:anonymous @usecase:google-link-verified @category:happy @quality:security @severity:high
  Scenario: Google links to a confirmed account only when Google verified the same email (AUTH-BDD-0265)
    Given a confirmed email account and a Google identity Google has verified for that same email
    When the member signs in with Google
    Then the Google sign-in is added to the one account, no second account is made, the password still works, reason "google_linked"

  @audience:anonymous @usecase:google-no-autolink-unconfirmed @category:adverse @quality:security @severity:critical
  Scenario: Google is never auto-linked to an unconfirmed account (D-12)
    Given an UNCONFIRMED account for an email
    When a Google sign-in arrives for that email
    Then it is NOT auto-linked; account takeover via an unproven email is blocked

  @audience:anonymous @usecase:google-reclaim-owner @category:edge @quality:security @severity:high
  Scenario: The Google-verified owner reclaims an unconfirmed account an impostor made (AUTH-BDD-D-78)
    Given an impostor created an unconfirmed account with the owner's email
    When the real owner signs in with Google for that verified email
    Then the owner reclaims the one stable account, the impostor's password is removed, reason "unconfirmed_password_removed"

  @audience:anonymous @usecase:google-unverified @category:negative @quality:security @severity:high
  Scenario: A Google email Google did not verify cannot sign in (AUTH-BDD-0276)
    Given Google reports the email as unverified
    When the sign-in is attempted
    Then "M-GOOGLE-NOT-VERIFIED" shows, no sign-in, reason "google_email_unverified"

  @audience:anonymous @usecase:google-state-mismatch @category:adverse @quality:security @severity:critical
  Scenario: A return link from a foreign browser is refused (AUTH-BDD-0279)
    Given a Google return link whose state does not match the starting browser
    When it is opened
    Then "M-LINK-INVALID" shows, reason "google_state_mismatch"

  @audience:anonymous @usecase:google-open-redirect @category:adverse @quality:security @severity:critical
  Scenario: A hostile return path after Google sign-in is refused (AUTH-BDD-0280)
    Given a return path of "/\evil.example" after a Google sign-in
    When the sign-in finishes
    Then the member lands on the default page, reason "redirect_refused"

  @audience:anonymous @usecase:google-cancel-and-error @category:error @quality:reliability @severity:medium
  Scenario: Cancel and provider errors are reported cleanly (AUTH-BDD-0272 / 0277 / 0286)
    Given a Google sign-in that the user cancels, errors, or times out
    When it returns
    Then the member sees "M-GOOGLE-CANCEL" / "M-GOOGLE-ERROR" / "M-TIMEOUT" with reason "google_canceled" / "google_error" / "google_timeout"

  @audience:admin @usecase:google-admin-two-step @category:permission @quality:security @severity:critical
  Scenario: An admin signing in with Google still hits the two-step check (AUTH-BDD-0290 / 0291)
    Given an admin signing in with Google
    When Google sign-in succeeds
    Then they still see "M-TWO-STEP-ASK" and the admin's password is not removed

  @audience:authenticated @usecase:google-only-no-password @category:edge @quality:security @severity:medium
  Scenario: A Google-only account never gets a password added via the email form (D-75)
    Given a Google-only account
    When someone uses the email-and-password form for that email
    Then no password is added and the same neutral "M-CHECK-EMAIL" is returned
