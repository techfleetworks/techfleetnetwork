# @auth — Google sign-up behaviour of the auth rebuild (Feature 2.3 + the Google-path safety checks of
# Feature 2.4). Executable contract-first slice (ADR 20261213-auth-rebuild-signup-google), driven by the
# pure google-decider (two legs: the OAuth return, then the joining questions). INERT: the decider is not
# imported by any production module; there is no live Google flow for users yet.
#
# AUTHORITY: Notion tickets 2.3 (30 scenarios) + 2.4 Google-path (0104/0120/0124/0131/0180/0184/0662/1186),
# reconciled in features/auth-rebuild/requirement-map.json + requirements-snapshot.json. Decisions cited
# inline: D-46 (server-side PKCE, state bound to the starting browser, browser never trades the code),
# D-43 (opaque device-bound session), D-12 (never auto-link Google to an unconfirmed account), D-18 (same
# consent + safety checks on every path), D-45 (role always member), D-57 (age 18+), D-58 (sanctions fail closed).
#
# PENDING (committed spec, not executable in this slice): the browser return-page hardening (1000), the
# joining-draft persistence after a tab close (0112), faithful name storage (0113), the notice-version-change
# path (0173, out of scope D-76), and the admin events-view observability of Google (Feature 1.14: 0106/0119/
# 0141/0170/0206/0268) — each lands with its realization slice.
@auth
Feature: Google sign-up (D-46 / D-12 / D-18)
  Google sign-in runs on the SERVER with PKCE: the code_verifier stays server-side, the state is bound to the
  browser that started the flow, and the session issued is an opaque device-bound reference — the browser never
  calls exchangeCodeForSession (D-46). A new Google member answers the SAME joining questions and passes the
  SAME server safety checks as an email sign-up before any account or session exists (D-18); the account is
  always the member role only (D-45). A Google identity is NEVER auto-linked to an unconfirmed account (D-12).

  # ---- New User Signing Up with Google (ticket 2.3) --------------------------------------------------

  @audience:member @usecase:signup-google @category:happy @quality:functional @severity:critical
  Scenario: A new member signs up with Google (AUTH-BDD-0103)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to no account
    When the Auth service resolves the Google return
    Then I see the joining questions
    And no member session starts
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And I pass the person check for Google
    When I finish joining with Google
    Then my Google account is created
    And I am signed in with Google
    And a Google finish event with reason "signup_google_completed" is recorded

  @audience:member @usecase:signup-google @category:error @quality:reliability @severity:high
  Scenario: The exchange with the identity engine fails (AUTH-BDD-0116)
    Given a started Google sign-in attempt in this browser
    And the Google code exchange fails
    When the Auth service resolves the Google return
    Then the Google return is refused with M-GOOGLE-ERROR
    And a Google event with reason "google_exchange_failed" is recorded

  @audience:member @usecase:signup-google @category:error @quality:compliance @severity:critical
  Scenario: The safety check service fails (AUTH-BDD-0118)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And the safety service errors
    When I finish joining with Google
    Then the Google finish is refused with M-SERVER-ERROR
    And no Google account is created
    And a Google finish event with reason "safety_check_error" is recorded

  @audience:member @usecase:signup-google @category:negative @quality:compliance @severity:critical
  Scenario: The safety checks block my Google sign up (AUTH-BDD-0123)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And the Google sanctions or age check does not pass
    When I finish joining with Google
    Then the Google finish is refused with M-SAFETY-BLOCK
    And no Google account is created
    And a Google finish event with reason "safety_block" is recorded

  @audience:member @usecase:signup-google @category:negative @quality:security @severity:high
  Scenario: My Google email is not verified by Google (AUTH-BDD-0125)
    Given a started Google sign-in attempt in this browser
    And Google reports the email as unverified
    When the Auth service resolves the Google return
    Then the Google return is refused with M-GOOGLE-ERROR
    And no Google account is created
    And a Google event with reason "google_email_unverified" is recorded

  @audience:member @usecase:signup-google @category:adverse @quality:security @severity:critical
  Scenario: Someone sends me a return link they started (AUTH-BDD-0126)
    Given a started Google sign-in attempt in this browser
    And the return state does not match the starting browser
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And I am not signed in with Google
    And a Google event with reason "google_state_mismatch" is recorded

  @audience:member @usecase:signup-google @category:adverse @quality:security @severity:high
  Scenario: A return link cannot be used twice (AUTH-BDD-0127)
    Given a started Google sign-in attempt in this browser
    And the Google code was already used once
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And no Google account is created

  @audience:member @usecase:signup-google @category:adverse @quality:security @severity:critical
  Scenario: A request that skips the joining questions cannot make an account (AUTH-BDD-0129)
    Given I reached the joining questions after Google
    And I do not answer the joining questions
    When I finish joining with Google
    Then no Google account is created
    And no member session starts
    And a Google finish event with reason "checks_missing" is recorded

  @audience:member @usecase:signup-google @category:permission @quality:security @severity:critical
  Scenario: No member session starts before the safety checks pass (AUTH-BDD-0134)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to no account
    When the Auth service resolves the Google return
    Then I see the joining questions
    And no member session starts

  @audience:member @usecase:signup-google @category:empty-overflow @quality:functional @severity:medium
  Scenario: Google sends back no email address (AUTH-BDD-0138)
    Given a started Google sign-in attempt in this browser
    And Google shares no email
    When the Auth service resolves the Google return
    Then the Google return is refused with M-GOOGLE-ERROR
    And no Google account is created
    And a Google event with reason "google_no_email" is recorded

  @audience:member @usecase:signup-google @category:happy @quality:compliance @severity:high
  Scenario: I agree to the privacy notice and terms on the Google path (AUTH-BDD-0104)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And I complete the person check
    When I finish joining with Google
    Then a Google consent record with the configured notice version is saved
    And the Google consent record and the account are saved in one step
    And the marketing opt-in is off unless I tick it

  @audience:member @usecase:signup-google @category:boundary @quality:compliance @severity:critical
  Scenario Outline: The age check at its edge on the Google path (AUTH-BDD-0120)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And my age attestation is "<age>"
    When I finish joining with Google
    Then the Google finish result is "<result>"

    Examples:
      | age   | result       |
      | under | M-SAFETY-BLOCK |
      | ok    | created      |

  @audience:member @usecase:signup-google @category:negative @quality:compliance @severity:high
  Scenario: I do not tick the agree box on the Google path (AUTH-BDD-0124)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I leave the agree box unticked
    When I finish joining with Google
    Then the Google finish is refused with M-CONSENT-NEEDED
    And no Google account is created

  @audience:admin @usecase:signup-google @category:adverse @quality:security @severity:critical
  Scenario: A Google sign up request that asks for admin rights gets none (AUTH-BDD-0131)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And the request carries a "role" field
    When I finish joining with Google
    Then the new Google account has only the member role
    And the injected role field is dropped
    And a Google finish event with reason "unexpected_field" is recorded

  # ---- Existing Google Auth User signs up again (ticket 2.3) -----------------------------------------

  @audience:member @usecase:signup-existing-google @category:edge @quality:compliance @severity:critical
  Scenario: I never finished the joining questions (AUTH-BDD-0172)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to an unfinished Google sign-up
    When the Auth service resolves the Google return
    Then I see the joining questions
    And no member session starts

  @audience:member @usecase:signup-existing-google @category:edge @quality:functional @severity:medium
  Scenario: I choose a different Google account (AUTH-BDD-0174)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to no account
    When the Auth service resolves the Google return
    Then I see the joining questions
    And no other account is changed

  @audience:member @usecase:signup-existing-google @category:adverse @quality:security @severity:high
  Scenario: A return link cannot be reused on a repeat sign up (AUTH-BDD-0179)
    Given a started Google sign-in attempt in this browser
    And the Google code was already used once
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And no member session starts

  # ---- Existing email/password user signs in with Google (ticket 2.3) --------------------------------

  @audience:member @usecase:email-member-google-login @category:edge @quality:functional @severity:medium
  Scenario: My Google email is different from my Tech Fleet email (AUTH-BDD-0269)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to no account
    When the Auth service resolves the Google return
    Then I see the joining questions
    And no other account is changed

  @audience:member @usecase:email-member-google-login @category:adverse @quality:security @severity:critical
  Scenario: A Google return link my browser did not start (AUTH-BDD-0279)
    Given a started Google sign-in attempt in this browser
    And the return state does not match the starting browser
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And I am not signed in with Google
    And a Google event with reason "google_state_mismatch" is recorded

  @audience:member @usecase:email-member-google-login @category:concurrency @quality:reliability @severity:medium
  Scenario: I start Google sign in in two tabs (AUTH-BDD-0282)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to a confirmed member
    When both tabs come back and the Auth service resolves them in turn
    Then exactly one tab is signed in
    And the other tab is refused with M-LINK-INVALID
    And no second Google account is created

  # ---- CSRF (ticket 2.3) -----------------------------------------------------------------------------

  @audience:member @usecase:csrf @category:adverse @quality:security @severity:critical
  Scenario: A Google return link made on the attacker's device does not sign me in (AUTH-BDD-0471)
    Given a started Google sign-in attempt in this browser
    And the device has no matching sign-in verifier
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And I am not signed in with Google
    And a Google event with reason "oauth_verifier_missing" is recorded

  @audience:member @usecase:csrf @category:negative @quality:security @severity:critical
  Scenario Outline: A Google return link with a bad state value is refused (AUTH-BDD-0472)
    Given a started Google sign-in attempt in this browser
    And the return state is "<state>"
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And I am not signed in with Google
    And a Google event with reason "oauth_state_mismatch" is recorded

    Examples:
      | state   |
      | changed |
      | missing |

  @audience:member @usecase:csrf @category:edge @quality:security @severity:high
  Scenario: A Google return link opened a second time is refused (AUTH-BDD-0473)
    Given a started Google sign-in attempt in this browser
    And the Google code was already used once
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And no member session starts
    And a Google event with reason "oauth_code_used" is recorded

  @audience:member @usecase:csrf @category:boundary @quality:reliability @severity:medium
  Scenario Outline: A Google return works only while its sign in attempt is fresh (AUTH-BDD-0474)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to a confirmed member
    And the attempt started "<when>" its lifetime
    When the Auth service resolves the Google return
    Then the Google return outcome is "<result>"

    Examples:
      | when         | result    |
      | just inside  | signed_in |
      | just outside | refused   |

  @audience:member @usecase:csrf @category:timeout @quality:reliability @severity:medium
  Scenario: A Google return after the sign in attempt expired is refused (AUTH-BDD-0475)
    Given a started Google sign-in attempt in this browser
    And the attempt started well past its lifetime
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And a Google event with reason "oauth_attempt_expired" is recorded

  @audience:member @usecase:csrf @category:concurrency @quality:security @severity:medium
  Scenario: Two tabs start Google sign in at once (AUTH-BDD-0476)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to a confirmed member
    When the Auth service resolves the Google return
    Then the existing member is signed in to their own account
    And no tab is signed in to any other account

  @audience:member @usecase:csrf @category:error @quality:reliability @severity:high
  Scenario: The Google code exchange fails after the state matched (AUTH-BDD-0477)
    Given a started Google sign-in attempt in this browser
    And the Google code exchange fails
    When the Auth service resolves the Google return
    Then the Google return is refused with M-GOOGLE-ERROR
    And I am not signed in with Google
    And a Google event with reason "oauth_exchange_failed" is recorded

  # ---- OAuth Attacks (ticket 2.3) --------------------------------------------------------------------

  @audience:member @usecase:oauth-attacks @category:happy @quality:security @severity:critical
  Scenario: I sign in with Google using the exact return address (AUTH-BDD-0996)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to a confirmed member
    When the Auth service resolves the Google return
    Then the existing member is signed in to their own account
    And a Google event with reason "google_signin_succeeded" is recorded

  @audience:member @usecase:oauth-attacks @category:adverse @quality:security @severity:critical
  Scenario: A code stolen from my return link cannot be traded on another device (AUTH-BDD-0999)
    Given a started Google sign-in attempt in this browser
    And the device has no matching sign-in verifier
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And no member session starts
    And a Google event with reason "oauth_verifier_missing" is recorded

  @audience:member @usecase:oauth-attacks @category:error @quality:reliability @severity:medium
  Scenario Outline: Google sends back an error instead of a code (AUTH-BDD-1004)
    Given a started Google sign-in attempt in this browser
    And Google returns the error "<error>"
    When the Auth service resolves the Google return
    Then the Google return is refused with <message>
    And I am not signed in with Google
    And a Google event with reason "<reason>" is recorded

    Examples:
      | error         | message        | reason          |
      | access_denied | M-GOOGLE-CANCEL | google_canceled |
      | server_error  | M-GOOGLE-ERROR  | google_error    |
      | invalid_scope | M-GOOGLE-ERROR  | google_error    |

  @audience:member @usecase:oauth-attacks @category:empty-overflow @quality:security @severity:low
  Scenario: A return link with no code and no error is refused (AUTH-BDD-1005)
    Given a started Google sign-in attempt in this browser
    And Google returns no code and no error
    When the Auth service resolves the Google return
    Then the Google return is refused with M-LINK-INVALID
    And a Google event with reason "oauth_return_empty" is recorded

  # ---- Existing Google user signs up again (ticket 2.4) ----------------------------------------------

  @audience:member @usecase:signup-existing-google @category:adverse @quality:compliance @severity:critical
  Scenario: My account was blocked by the safety checks (AUTH-BDD-0180)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And the Google sanctions or age check does not pass
    When I finish joining with Google
    Then the Google finish is refused with M-SAFETY-BLOCK
    And no member session starts
    And a Google finish event with reason "safety_block" is recorded

  @audience:admin @usecase:signup-existing-google @category:permission @quality:security @severity:critical
  Scenario: Repeat Google sign up never changes admin rights (AUTH-BDD-0184)
    Given a started Google sign-in attempt in this browser
    And the Google email belongs to a confirmed member
    When the Auth service resolves the Google return
    Then no admin rights are granted or changed by the Google return

  @audience:member @usecase:self-grant-admin @category:adverse @quality:security @severity:critical
  Scenario: Role claims from Google are ignored (AUTH-BDD-0662)
    Given I reached the joining questions after Google
    And I answer the joining questions
    And I tick the agree boxes
    And the request carries a "role" field
    When I finish joining with Google
    Then the new Google account has only the member role

  @audience:member @usecase:business-logic @category:adverse @quality:compliance @severity:critical
  Scenario Outline: The safety checks run on the server for every way of joining (AUTH-BDD-1186)
    Given a member joins with "<method>"
    When the Auth service reaches the safety check step
    Then the sanctions and age checks decide the account on the server for "<method>"
    And the account is not active until they pass for "<method>"

    Examples:
      | method |
      | email  |
      | Google |

  # ---- PENDING: committed spec, not executable in this slice -----------------------------------------

  @pending @audience:member @usecase:signup-google @category:edge @quality:functional @severity:medium
  Scenario: I close the tab during the joining questions (AUTH-BDD-0112)
    # Realization: the half-finished joining state must survive a tab close (joining-draft persistence).
    Given I came back from Google and closed the tab before finishing the joining questions
    When I press "Continue with Google" again within the joining timeout
    Then I see the joining questions again
    And no member session has started

  @pending @audience:member @usecase:signup-google @category:edge @quality:functional @severity:medium
  Scenario: My Google name has an apostrophe or accented letters (AUTH-BDD-0113)
    # Realization: faithful storage/display of the Google-provided name (a data-layer concern, no decision).
    Given my Google name is "Siobhán O'Brien"
    When I sign up with Google
    Then the joining questions show my name as "Siobhán O'Brien"
    And my account is saved with the name "Siobhán O'Brien"

  @pending @audience:member @usecase:oauth-attacks @category:adverse @quality:security @severity:high
  Scenario: The return page never leaks the code (AUTH-BDD-1000)
    # Realization: the React return page strips the code from the URL before any other script runs,
    # sends no referrer, and loads no outside script (a browser-only concern).
    Given Google sent me back with a code in the page address
    When the return page loads
    Then the code is removed from the page address before any other script runs
    And the return page sends no referrer to any other site
    And no outside script loads on the return page

  @pending @out-of-scope:D-76 @audience:member @usecase:signup-existing-google @category:edge @quality:compliance @severity:high @out-of-scope:D-76
  Scenario: The privacy notice changed since I joined (AUTH-BDD-0173)
    # Out of scope (D-76): notice-version-change handling is not built now; the initial consent at sign up
    # (D-18) still applies. Hard-coded if the policy changes.
    Given my consent record has an older notice version
    And the current notice version is the configured version
    When I press "Continue with Google" on the sign up screen
    Then I am asked to agree to the current privacy notice
    And a new consent record with the configured notice version is saved when I agree

  @pending @audience:admin @usecase:signup-google @category:happy @quality:reliability @severity:medium
  Scenario: An admin sees each Google sign up step as an event with a reason (AUTH-BDD-0106)
    # Realization: the admin auth-events view (Feature 1.14 / 1.5) that displays the emitted events.
    Given a member signed up with Google
    When I open the auth events view
    Then I see the ordered Google sign up events for that attempt
    And every one of these events has the same request id

  @pending @audience:admin @usecase:signup-google @category:error @quality:reliability @severity:high
  Scenario: An admin sees Google sign up failures with their reason (AUTH-BDD-0119)
    Given 2 Google sign ups failed in the exchange
    When I open the auth events view
    Then I see 2 events with reason "google_exchange_failed"

  @pending @audience:admin @usecase:signup-google @category:timeout @quality:reliability @severity:medium
  Scenario: An admin sees Google sign up timeouts with their reason (AUTH-BDD-0141)
    Given 2 Google sign ups timed out at the safety check
    When I open the auth events view
    Then I see 2 events with reason "safety_check_timeout"

  @pending @audience:admin @usecase:signup-existing-google @category:happy @quality:reliability @severity:high
  Scenario: Each step of a repeat Google sign up records an event with one request id (AUTH-BDD-0170)
    Given a member who joined with Google pressed "Continue with Google" on the sign up screen
    When I search the logs for the request id of that attempt
    Then I find the ordered repeat Google sign up events
    And no event holds a Google token or the plain email

  @pending @audience:admin @usecase:signup-after-delete-google @category:happy @quality:compliance @severity:medium
  Scenario: An admin sees the deletion and the new Google sign up as separate events (AUTH-BDD-0206)
    Given a Google member deleted their account and later signed up again with the same Google account
    When I open the auth events view
    Then the deletion and the new sign up are separate events
    And neither event holds the plain email or the Google account id

  @pending @audience:member @usecase:email-member-google-login @category:happy @quality:reliability @severity:high
  Scenario: Every Google sign in step records an event with one request id (AUTH-BDD-0268)
    Given I start a Google sign in
    When the sign in ends
    Then each step records an event with a reason code
    And every event for this attempt carries the same request id
