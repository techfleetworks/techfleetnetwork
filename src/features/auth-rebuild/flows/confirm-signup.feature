# @auth — the confirm-email flow (Feature 2.2). The single tested path that typing a code and
# clicking a link both share (D-11 / D-21), so behaviour cannot drift between the two.
#
# EXECUTABLE (ADR 20261212-auth-rebuild-confirm): the 41 owner-decided scenarios from the "Auth
# Refactor Use Cases, BDD, and Flow Charts" page are wired to step definitions
# (features/step_definitions/auth-confirm.steps.ts) that drive the PRODUCTION confirm decider
# (src/features/auth-rebuild/domain/confirm/**). Steps are verbatim from Notion; every {placeholder}
# resolves to its canonical D-72 value from the ONE settings registry at step time (the resolution
# convention), so the code length / lifetime / try limit / resend wait can never drift from config.
#
# D-25 RULED (owner, 2026-12-12 — "lock the code, not the member"): seven wrong tries LOCK the code
# (M-TOO-MANY, the code can no longer be submitted), but never the member — a resend always issues a
# fresh code immediately (try count reset), bounded only by the resend wait + per-address caps (D-51).
# No account/flow-level lockout, so a stranger who knows a member's email can never deny them service.
# AUTH-BDD-0083 is executable under this; AUTH-BDD-0572 (immediate resend after the limit) stands as the
# decided member-resend behaviour; AUTH-BDD-0571/0581 show M-TOO-MANY on the over-limit submit (the one
# message the locked-code state has — the decider returns one message per state, so 0083 forces it).
@auth
Feature: Confirm sign-up (Feature 2.2 — D-11 / D-21 / D-25 / D-37 / D-56 / D-72)
  A new member confirms by typing the newest code (at any length the settings allow) or by clicking the
  link on a page that only acts when they click. A resend has a clear wait. Seven wrong tries lock the
  code (not the member — a fresh code is always one request away). Already-confirmed members are sent to
  login. One code confirms once.

  # ---- Use case: Resolving the Users Who Were Previously Unconfirmed (Who Got Stuck) (5) ------------

  @audience:member @usecase:stuck-unconfirmed @category:edge @quality:functional @severity:medium @id:AUTH-BDD-0007
  Scenario: I confirm on a different device than the one I signed up on (AUTH-BDD-0007)
    As a member who got stuck
    Given I asked for a new code on my laptop
    When I open the email on my phone and confirm there
    Then my account is confirmed
    And my laptop shows me signed out until I sign in

  @audience:member @usecase:stuck-unconfirmed @category:boundary @quality:functional @severity:medium @id:AUTH-BDD-0011
  Scenario: I use the new code just before it expires (AUTH-BDD-0011)
    As a member who got stuck
    Given my new code expires in 5 seconds
    When I type the whole code
    Then my account is confirmed

  @audience:member @usecase:stuck-unconfirmed @category:boundary @quality:functional @severity:medium @id:AUTH-BDD-0012
  Scenario: I ask for a new code at the end of the wait time (AUTH-BDD-0012)
    As a member who got stuck
    Given I asked for a code {resend_wait} seconds ago
    When I press "Send me a new code"
    Then a new code is sent
    And only the newest code works

  @audience:member @usecase:stuck-unconfirmed @category:negative @quality:functional @severity:medium @id:AUTH-BDD-0014
  Scenario: I type a code from an old email from the old system (AUTH-BDD-0014)
    As a member who got stuck
    Given I have an email from the old system with an 8 digit code
    And I asked for a new code since then
    When I type the old code
    Then I see M-CODE-FAIL
    And I can ask for a new code

  @audience:member @usecase:stuck-unconfirmed @category:concurrency @quality:reliability @severity:medium @id:AUTH-BDD-0018
  Scenario: I press Send me a new code in two tabs (AUTH-BDD-0018)
    As a member who got stuck
    When I press "Send me a new code" in two tabs at the same time
    Then at most one new email is sent
    And the code in that email works

  # ---- Use case: New User Signing Up with Email (15) -----------------------------------------------

  @audience:member @usecase:signup-email @category:happy @quality:functional @severity:critical @id:AUTH-BDD-0035
  Scenario: I confirm with the button in my email (AUTH-BDD-0035)
    As a member who is joining
    Given I signed up with email and got the confirmation email
    When I press "Confirm my email" in the email
    Then a page opens with a "Confirm my email" button
    And my account is not confirmed yet
    When I press "Confirm my email" on that page
    Then my account is confirmed
    And I am signed in
    And I see the next step of joining

  @audience:member @usecase:signup-email @category:edge @quality:security @severity:high @id:AUTH-BDD-0041
  Scenario: An email safety scanner opens my confirm link first (AUTH-BDD-0041)
    As a member who is joining
    Given my email program opens links to check them for safety
    When the scanner opens the confirm link in my email
    Then my account is not confirmed
    And my code still works
    When I press "Confirm my email" on the page myself
    Then my account is confirmed

  @audience:member @usecase:signup-email @category:edge @quality:functional @severity:medium @id:AUTH-BDD-0042
  Scenario: I open the confirm link on a different device (AUTH-BDD-0042)
    As a member who is joining
    Given I signed up on my laptop
    When I open the confirm link on my phone
    And I press "Confirm my email" on that page
    Then my account is confirmed
    And I am signed in on my phone
    And my laptop shows a "Sign in" button on the Check your email screen

  @audience:member @usecase:signup-email @category:boundary @quality:reliability @severity:critical @id:AUTH-BDD-0062
  Scenario: The code length comes from one setting (AUTH-BDD-0062)
    As a member who is joining
    Given the code length setting {code_length} is stored in one place in the repo
    When the confirmation email is sent
    Then the code in the email has exactly {code_length} digits
    And the code box accepts exactly {code_length} digits
    And a CI check fails if the identity engine's code length differs from {code_length}

  @audience:member @usecase:signup-email @category:boundary @quality:functional @severity:medium @id:AUTH-BDD-0063
  Scenario: A code one digit short is not sent (AUTH-BDD-0063)
    As a member who is joining
    Given the code box shows the hint "Enter all {code_length} digits"
    When I type {code_length} minus one digits
    Then the "Confirm" button stays off
    And no code check is sent

  @audience:member @usecase:signup-email @category:boundary @quality:functional @severity:high @id:AUTH-BDD-0064
  Scenario: A pasted code that is too long is not cut (AUTH-BDD-0064)
    As a member who is joining
    When I paste a code with {code_length} plus 2 digits
    Then the code box keeps every digit I pasted
    And the check is sent with every digit
    And I see M-CODE-FAIL

  @audience:member @usecase:signup-email @category:boundary @quality:functional @severity:high @id:AUTH-BDD-0067
  Scenario Outline: The code at the edge of its lifetime (AUTH-BDD-0067)
    As a member who is joining
    Given my code was sent <age> ago
    And the code lifetime is {code_lifetime} minutes
    When I type the code
    Then I see "<result>"

    Examples:
      | age                              | result                   |
      | {code_lifetime} minus one second | the next step of joining |
      | {code_lifetime} plus one second  | M-CODE-FAIL              |

  @audience:member @usecase:signup-email @category:boundary @quality:functional @severity:high @id:AUTH-BDD-0068
  Scenario Outline: Asking for a new code at the edge of the wait time (AUTH-BDD-0068)
    As a member who is joining
    Given my last code was sent <age> ago
    And the resend wait time is {resend_wait_seconds} seconds
    When I press "Send me a new code"
    Then I see "<result>"
    And my newest code is "<newest>"

    Examples:
      | age                                    | result        | newest          |
      | {resend_wait_seconds} minus one second | M-WAIT with n = 1 | the code I have |
      | {resend_wait_seconds}                  | M-CHECK-EMAIL | the new code    |

  @audience:member @usecase:signup-email @category:negative @quality:functional @severity:high @id:AUTH-BDD-0070
  Scenario: I type a wrong code (AUTH-BDD-0070)
    As a member who is joining
    Given I got the confirmation email
    When I type a code that does not match
    Then I see M-CODE-FAIL
    And I see a "Send me a new code" button
    And the screen reader reads M-CODE-FAIL
    And a failure event with reason "code_failed" is recorded

  @audience:member @usecase:signup-email @category:negative @quality:functional @severity:high @id:AUTH-BDD-0071
  Scenario: I type a code from an older email (AUTH-BDD-0071)
    As a member who asked for a new code
    Given I got two confirmation emails
    When I type the code from the older email
    Then I see M-CODE-FAIL
    When I type the code from the newest email
    Then my account is confirmed

  @audience:member @usecase:signup-email @category:negative @quality:functional @severity:high @id:AUTH-BDD-0072
  Scenario: I type an expired code (AUTH-BDD-0072)
    As a member who is joining
    Given my code is older than {code_lifetime} minutes
    When I type the code
    Then I see M-CODE-FAIL
    When I press "Send me a new code"
    Then I get a new email
    And I do not have to type my email again

  @audience:member @usecase:signup-email @category:adverse @quality:reliability @severity:critical @id:AUTH-BDD-0082
  Scenario: No background job ever replaces my code (AUTH-BDD-0082)
    As a member who has not confirmed yet
    Given I signed up {code_lifetime} minus one minute ago
    And every background job has run since then
    When I type the code from my email
    Then my account is confirmed
    And no code was made for my account except by my own sign up or my own "Send me a new code" press

  @audience:member @usecase:signup-email @category:adverse @quality:security @severity:high @id:AUTH-BDD-0083
  Scenario: Too many wrong codes lock the code, not the member (AUTH-BDD-0083)
    # D-25 RULED (owner, 2026-12-12 — "lock the code, not the member"): the over-limit submit shows
    # M-TOO-MANY and the code is dead, but the member is never locked out — a fresh code is one request
    # away (immediate, bounded only by the resend wait + caps). This is why 0572 (immediate resend) stands.
    As a member who is joining
    Given I typed a wrong code {code_try_limit} times
    When I type the right code
    Then I see M-TOO-MANY
    And the code no longer works
    And I can ask for a new code right away

  @audience:member @usecase:signup-email @category:concurrency @quality:reliability @severity:medium @id:AUTH-BDD-0088
  Scenario: I press Send me a new code in two tabs at once (AUTH-BDD-0088)
    As a member who is joining
    Given I see M-CHECK-EMAIL in two tabs
    When I press "Send me a new code" in both tabs at the same moment
    Then only one new email is sent
    And the other tab shows M-WAIT

  @audience:member @usecase:signup-email @category:empty-overflow @quality:functional @severity:low @id:AUTH-BDD-0095
  Scenario: I press Confirm with an empty code box (AUTH-BDD-0095)
    As a member who is joining
    Given the code box is empty
    When I press Enter in the code box
    Then no code check is sent
    And the hint "Enter all {code_length} digits" stays on screen

  # ---- Use case: Someone Tries to Perform a TOCTTOU Attack (6) -------------------------------------

  @audience:member @usecase:race @category:happy @quality:functional @severity:high @id:AUTH-BDD-0527
  Scenario: One code used once confirms the account (AUTH-BDD-0527)
    As a member who is joining
    Given I have an unconfirmed account and a fresh code
    When I type the code once
    Then my account is confirmed
    And I am signed in
    And exactly one event with reason "signup_confirmed" and the request id is recorded

  @audience:member @usecase:race @category:concurrency @quality:security @severity:critical @id:AUTH-BDD-0528
  Scenario: The same confirmation code is sent twice at once (AUTH-BDD-0528)
    As a member who is joining
    Given I have an unconfirmed account and a fresh code
    When two requests send that code at the same moment
    Then exactly one response confirms the account and creates a session
    And the other response shows M-CODE-FAIL
    And exactly one event with reason "signup_confirmed" and the request id is recorded

  @audience:member @usecase:race @category:adverse @quality:security @severity:critical @id:AUTH-BDD-0529
  Scenario: A script fires 50 copies of one code at once (AUTH-BDD-0529)
    As a member whose account is targeted
    Given a script has one valid code
    When it sends 50 requests with that code at the same moment
    Then exactly one request creates a session
    And 49 requests show M-CODE-FAIL

  @audience:member @usecase:race @category:edge @quality:functional @severity:high @id:AUTH-BDD-0536
  Scenario: A resend finishes before a confirm with the old code (AUTH-BDD-0536)
    As a member who is joining
    Given I pressed "Send me a new code"
    And the new code was saved before my old code was checked
    When the old code is checked
    Then I see M-CODE-FAIL
    And exactly one new email was sent
    And the code in that new email confirms my account

  @audience:member @usecase:race @category:edge @quality:functional @severity:high @id:AUTH-BDD-0537
  Scenario: A confirm finishes before a resend (AUTH-BDD-0537)
    As a member who is joining
    Given my code confirmed my account
    And my "Send me a new code" request arrived after that
    When the resend is handled
    Then the resend screen shows M-CHECK-EMAIL
    And no new code is made
    And the email sent says my account is already confirmed and I can sign in

  @audience:member @usecase:race @category:boundary @quality:security @severity:medium @id:AUTH-BDD-0540
  Scenario: A code is refused once the server clock passes its expiry (AUTH-BDD-0540)
    As a member who is joining
    Given my code expires at time T on the server clock
    And the screen sent the code before T
    When the server checks it after T
    Then I see M-CODE-FAIL
    And my account is not confirmed

  # ---- Use case: Someone Tries to Guess a Password or a Code (Brute Force) (10) --------------------

  @audience:member @usecase:brute-force @category:happy @quality:functional @severity:high @id:AUTH-BDD-0568
  Scenario: I type the right code on my first try (AUTH-BDD-0568)
    As a member who is joining
    Given I signed up and got the newest code by email
    When I type the whole code
    Then my account is confirmed
    And an event with reason "code_accepted" is recorded with the request id

  @audience:member @usecase:brute-force @category:edge @quality:functional @severity:medium @id:AUTH-BDD-0569
  Scenario: I type a wrong code once and then the right code (AUTH-BDD-0569)
    As a member who is joining
    Given I typed one wrong code for my newest code
    When I type the right code
    Then my account is confirmed
    And a failure event with reason "code_wrong_or_expired" was recorded for the first try

  @audience:member @usecase:brute-force @category:boundary @quality:security @severity:high @id:AUTH-BDD-0570
  Scenario: My last allowed wrong try is still checked (AUTH-BDD-0570)
    As a member who is joining
    Given {code_try_limit} minus 1 wrong codes were typed for my newest code
    When I type the right code
    Then my account is confirmed

  @audience:member @usecase:brute-force @category:boundary @quality:security @severity:critical @id:AUTH-BDD-0571
  Scenario: A code stops working after the try limit (AUTH-BDD-0571)
    As a member whose account is being guessed
    Given {code_try_limit} wrong codes were typed for my newest code
    When the right code is typed
    Then I see M-TOO-MANY
    And the code is not sent to the identity engine
    And the code is cancelled
    And a failure event with reason "code_try_limit_reached" is recorded with the request id

  @audience:member @usecase:brute-force @category:edge @quality:functional @severity:high @id:AUTH-BDD-0572
  Scenario: I ask for a new code after my code was cancelled (AUTH-BDD-0572)
    As a member who is joining
    Given my code was cancelled after the try limit
    When I press "Send me a new code"
    Then I see M-CHECK-EMAIL
    And I get one email with a new code
    And the try count for the new code starts at zero

  @audience:member @usecase:brute-force @category:boundary @quality:security @severity:medium @id:AUTH-BDD-0573
  Scenario: A code works one second before it expires (AUTH-BDD-0573)
    As a member who is joining
    Given my newest code is {code_lifetime} minutes old minus one second
    When I type the code
    Then my account is confirmed

  @audience:member @usecase:brute-force @category:boundary @quality:security @severity:high @id:AUTH-BDD-0574
  Scenario: A code fails one second after it expires (AUTH-BDD-0574)
    As a member who is joining
    Given my newest code is {code_lifetime} minutes old plus one second
    When I type the code
    Then I see M-CODE-FAIL
    And a failure event with reason "code_wrong_or_expired" is recorded with the request id

  @audience:member @usecase:brute-force @category:concurrency @quality:security @severity:high @id:AUTH-BDD-0581
  Scenario: Many guesses for one code at the same moment (AUTH-BDD-0581)
    As a member whose account is being guessed
    Given someone sends {code_try_limit} plus 10 code guesses for my email at the same moment
    When the Auth service checks them
    Then no more than {code_try_limit} guesses reach the identity engine
    And every other guess gets M-TOO-MANY

  @audience:member @usecase:brute-force @category:empty-overflow @quality:functional @severity:low @id:AUTH-BDD-0586
  Scenario: An empty code is not counted (AUTH-BDD-0586)
    As a member who is joining
    Given the code box is empty
    When I press "Confirm"
    Then I see M-CODE-FAIL
    And nothing is sent to the identity engine
    And the try count does not change

  @audience:member @usecase:brute-force @category:empty-overflow @quality:security @severity:medium @id:AUTH-BDD-0587
  Scenario: A code longer than the code length counts as a wrong try (AUTH-BDD-0587)
    As a member whose account is being guessed
    Given the code length setting is {code_length}
    When a code with more than {code_length} digits is sent
    Then the sender sees M-CODE-FAIL
    And the code is not sent to the identity engine
    And the try counts as one wrong try

  # ---- Use case: Someone Tries to Use Up the Site's Email Sending (4) ------------------------------

  @audience:member @usecase:email-quota-abuse @category:happy @quality:functional @severity:high @id:AUTH-BDD-0691
  Scenario: I ask for a new code and get it (AUTH-BDD-0691)
    As a member who is joining
    Given I am under every email limit
    When I press "Send me a new code"
    And I pass the captcha
    Then I see M-CHECK-EMAIL
    And I get one email with a new code
    And an event with reason "email_sent" is recorded with the request id

  @audience:member @usecase:email-quota-abuse @category:boundary @quality:functional @severity:medium @id:AUTH-BDD-0692
  Scenario: I ask again before the wait time (AUTH-BDD-0692)
    As a member who is joining
    Given I asked for a code {resend_wait_seconds} seconds minus one second ago
    When I press "Send me a new code"
    Then I see M-WAIT with the seconds left
    And no email is sent
    And my current code still works

  @audience:member @usecase:email-quota-abuse @category:boundary @quality:functional @severity:medium @id:AUTH-BDD-0693
  Scenario: I ask again right after the wait time (AUTH-BDD-0693)
    As a member who is joining
    Given I asked for a code {resend_wait_seconds} seconds plus one second ago
    When I press "Send me a new code"
    Then I see M-CHECK-EMAIL
    And I get one email with a new code

  @audience:member @usecase:email-quota-abuse @category:concurrency @quality:reliability @severity:high @id:AUTH-BDD-0702
  Scenario: Twenty requests at once for one email (AUTH-BDD-0702)
    As a member who needs my emails
    Given 20 requests for a new code for my email arrive at the same moment
    When the Auth service handles them
    Then one email is sent
    And the other 19 get M-WAIT

  # ---- Use case: An Admin Changes an Auth Setting Through a Reviewed Code Change (1) ---------------

  @audience:member @usecase:auth-settings-as-code @category:happy @quality:functional @severity:critical @id:AUTH-BDD-0945
  Scenario: Members get codes that fit the code box (AUTH-BDD-0945)
    As a member who is joining
    Given the settings check passed on the last deploy
    When I type the whole code from my email
    Then the code box accepts every digit
    And my account is confirmed
