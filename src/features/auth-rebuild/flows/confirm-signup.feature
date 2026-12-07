# @auth @pending — email confirmation (code / click-to-confirm) behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the confirm slice lands — D-5
# puts confirm/HB-3 right after session refresh). Tracked in the index; skipped by `not @pending`.
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
#
# OPEN (NOT encoded; digest section M):
#   - D-21(C) bot cleanup rule and after-N-days deletion of stuck accounts (owner to set).
#   - {n}-minutes-to-ask-for-a-new-code wording in 0083 vs the decided 1-hour lock (D-25): resolve {n}=60.
@auth @pending
Feature: Confirm sign-up (D-37 / D-25 / D-11 / D-72)
  The confirmation code is 8 digits (D-37, fixes HB-3), the input has 8 slots to match it. Seven
  wrong attempts lock that code and flow for one hour, server-side (D-25). Confirmation is a
  user-POST click-to-confirm page (D-11), so an email scanner's prefetch cannot burn the token.
  Values are the decided D-72 ones: code lifetime 10 min, resend wait 60 s, flow lifetime 30 min.

  @audience:anonymous @usecase:confirm-happy @category:happy @quality:functional @severity:high
  Scenario: Entering the right 8-digit code confirms and signs in (AUTH-BDD-0034 / 0042)
    Given an unconfirmed member with a valid 8-digit code
    When they enter it on the confirm page
    Then the account is confirmed, a session starts, and they continue to the next joining step

  @audience:anonymous @usecase:confirm-scanner-prefetch @category:adverse @quality:security @severity:critical
  Scenario: An email scanner opening the link does not confirm or burn the code (AUTH-BDD-0041, D-11)
    Given a confirmation email whose link is prefetched by a scanner
    When the link is opened without a user pressing the page's button
    Then the account stays unconfirmed and the code still works for the real user

  @audience:anonymous @usecase:confirm-code-length @category:boundary @quality:functional @severity:medium
  Scenario: The confirm button stays off until exactly 8 digits are present (AUTH-BDD-0063 / 0064)
    Given the 8-slot confirmation input
    When 7 digits are entered
    Then the Confirm button stays disabled and no request is sent
    And a pasted code longer than 8 is not truncated and yields "M-CODE-FAIL"

  @audience:anonymous @usecase:confirm-code-expiry @category:boundary @quality:functional @severity:high
  Scenario: A code works up to its 10-minute lifetime and fails one second past it (AUTH-BDD-0067)
    Given a code at its lifetime minus one second
    When it is submitted
    Then it works
    But at its lifetime plus one second it yields "M-CODE-FAIL"

  @audience:anonymous @usecase:confirm-resend-wait @category:boundary @quality:functional @severity:medium
  Scenario: Resend is refused inside the 60-second wait and issues a new code after it (AUTH-BDD-0068)
    Given a just-sent confirmation code
    When resend is pressed before 60 seconds
    Then "M-WAIT" shows and the old code is kept
    But at 60 seconds a resend sends "M-CHECK-EMAIL" with a new code

  @audience:anonymous @usecase:confirm-wrong-code-lockout @category:adverse @quality:security @severity:high
  Scenario: Seven wrong codes lock the code and flow for one hour (AUTH-BDD-0083, D-25)
    Given an unconfirmed member entering codes
    When they enter 7 wrong codes
    Then the next attempt — even the right code — gives "M-TOO-MANY" and the code no longer works

  @audience:anonymous @usecase:confirm-newest-code-only @category:edge @quality:functional @severity:medium
  Scenario: Only the newest code confirms; an older email's code fails (AUTH-BDD-0071)
    Given two confirmation emails were sent
    When the older email's code is entered
    Then it gives "M-CODE-FAIL" and only the newest code confirms

  @audience:internal @usecase:confirm-code-length-drift @category:boundary @quality:reliability @severity:high
  Scenario: CI fails if the engine's code length and the UI slots disagree (AUTH-BDD-0062, D-47)
    Given the settings-as-code drift check
    When the generated code length differs from the configured code length
    Then the build fails, so generation, validation, and the 8 UI slots can never drift apart
