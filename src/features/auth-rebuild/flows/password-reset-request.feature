# @auth @pending — "I forgot my password" request behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the reset slice lands, D-5).
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
# The identical-response / enumeration invariants live in enumeration-resistance.feature (D-30).
@auth @pending
Feature: Request a password reset (D-30 / D-9 / D-72)
  Every account state gets ONE neutral answer "M-RESET-SENT" and an email is sent in every case
  (reset link, "your account uses Google", "confirm your email first", or "no account uses this
  email"). The reply is padded to the 500 ms minimum response. There is no self-serve captcha
  fallback — a load failure points to info@techfleet.org (D-9).

  @audience:anonymous @usecase:reset-request-happy @category:happy @quality:functional @severity:high
  Scenario: A reset request for a confirmed account sends the link with the neutral message (AUTH-BDD-0224)
    Given a confirmed password account and a solved captcha
    When a reset is requested
    Then the person sees "M-RESET-SENT" and a reset-link email is sent

  @audience:anonymous @usecase:reset-request-no-account @category:adverse @quality:security @severity:critical
  Scenario: A reset for an email with no account gives the same neutral answer and still sends an email (AUTH-BDD-0551)
    Given an email that belongs to no account
    When a reset is requested
    Then the person sees the same "M-RESET-SENT" message, and a "no account uses this email" email is sent, padded to the 500 ms minimum

  @audience:anonymous @usecase:reset-request-rate-limited @category:adverse @quality:security @severity:high
  Scenario: More than 3 reset requests an hour for one email is throttled with no email (AUTH-BDD-0250)
    Given 3 reset requests in one hour for one email (the decided limit)
    When a fourth is requested
    Then it is refused with "M-TOO-MANY", no email is sent, reason "reset_rate_limited"

  @audience:anonymous @usecase:reset-request-resend-wait @category:boundary @quality:functional @severity:medium
  Scenario: Resend inside the 60-second wait keeps the first link working (AUTH-BDD-0234 / 0235)
    Given a just-sent reset email
    When resend is pressed before 60 seconds
    Then "M-WAIT" shows and the first link still works
    But after 60 seconds a new email is sent and the old link then shows "M-LINK-USED"

  @audience:anonymous @usecase:reset-request-captcha-missing @category:adverse @quality:security @severity:high
  Scenario: A missing captcha is refused server-side (AUTH-BDD-0247)
    Given a reset request with no solved captcha
    When it is submitted
    Then it is refused, verified server-side, reason "reset_captcha_missing"

  @audience:anonymous @usecase:reset-request-service-error @category:error @quality:reliability @severity:high
  Scenario: An own-service error before the email never shows the neutral "sent" message (AUTH-BDD-0227)
    Given the auth service errors before any email is sent
    When a reset is requested
    Then the person sees "M-SERVICE-DOWN", reason "reset_service_error", never "M-RESET-SENT"

  @audience:anonymous @usecase:reset-request-forgot-email @category:edge @quality:security @severity:medium
  Scenario: "I do not remember my email" reveals nothing and sends nothing (AUTH-BDD-0228)
    Given the "I do not remember my email" help
    When it is opened
    Then "M-FORGOT-EMAIL-TIPS" shows with no email address or name revealed and no email sent

  @audience:anonymous @usecase:reset-request-events-no-secrets @category:adverse @quality:security @severity:critical
  Scenario: Reset-request events never carry a secret (AUTH-BDD-0243)
    Given any reset request
    When its events are written
    Then no event holds the password, link secret, session token, or plain email
