# @auth @pending — the cross-cutting "same response regardless of account state" invariant.
#
# PENDING: committed spec, no step definitions yet (executable as the sign-up / reset / resend slices
# land, D-5). Tracked in the index; skipped by `not @pending`.
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
@auth @pending
Feature: Account-enumeration resistance (D-30 / D-51)
  No auth endpoint reveals to an unauthenticated caller whether an account exists. Sign up, reset,
  and resend each show ONE neutral message and send an email in EVERY case — including "no account
  with this email" — with an identical status code, fields, and body, padded to the 500 ms minimum
  response (tolerance 250 ms). Failed login gives the same message for every account state.

  @audience:anonymous @usecase:enum-signup-neutral @category:adverse @quality:security @severity:critical
  Scenario: Sign-up shows the same message for every account state (AUTH-BDD-0550)
    Given an email that is confirmed, unconfirmed, Google-only, or unknown
    When a sign-up is attempted for it
    Then every case shows the same "M-CHECK-EMAIL" and sends a state-appropriate email, with identical status, fields, and body

  @audience:anonymous @usecase:enum-reset-neutral @category:adverse @quality:security @severity:critical
  Scenario: Reset shows the same message for every account state (AUTH-BDD-0551)
    Given any account state for an email
    When a reset is requested
    Then every case shows the same "M-RESET-SENT" and an email is sent

  @audience:anonymous @usecase:enum-resend-neutral @category:adverse @quality:security @severity:high
  Scenario: Resend shows the same message for every account state (AUTH-BDD-0552)
    Given any account state for an email
    When confirmation is resent
    Then every case shows the same "M-CHECK-EMAIL"

  @audience:anonymous @usecase:enum-login-neutral @category:adverse @quality:security @severity:critical
  Scenario: Failed login gives the same message for every account state (AUTH-BDD-0553)
    Given a wrong password, a no-account email, or an unconfirmed account
    When a sign-in fails
    Then every case gives the same "M-LOGIN-FAIL", padded to the 500 ms minimum response

  @audience:anonymous @usecase:enum-errors-identical @category:adverse @quality:security @severity:high
  Scenario: Error responses are identical across account states (AUTH-BDD-0559 / 0560 / 0561 / 0562)
    Given the email sender is down, the email budget is reached, a timeout occurs, or a wait applies
    When the error happens
    Then the same error ("M-SEND-DOWN" / "M-EMAIL-BUSY" / "M-TIMEOUT" / "M-WAIT") is shown for every account state

  @audience:anonymous @usecase:enum-lookup-rate-limited @category:adverse @quality:security @severity:high
  Scenario: Probing many different emails from one source is throttled (AUTH-BDD-0557 / 0558)
    Given a source looking up different emails
    When it reaches 4 different emails in 15 minutes (the decided lookup limit)
    Then the next lookup gives "M-TOO-MANY", reason "lookup_address_limit" — one below the limit still answers normally

  @audience:internal @usecase:enum-ci-equivalence @category:adverse @quality:security @severity:critical
  Scenario: A CI check fails on any response difference between an account and a no-account email (AUTH-BDD-0556)
    Given the enumeration equivalence check
    When every public auth function is called with an account email and a no-account email
    Then the build fails on any difference in status, fields, or body

  @audience:anonymous @usecase:enum-identity-endpoint-closed @category:adverse @quality:security @severity:critical
  Scenario: The old account-existence endpoint reveals nothing (AUTH-BDD-0555)
    Given the retired check-account-identity endpoint
    When it is called by an unauthenticated caller
    Then it returns 404 and the body does not reveal whether the account exists

  @audience:internal @usecase:enum-events-hashed @category:adverse @quality:security @severity:high
  Scenario: Enumeration events carry a keyed hash, not the plain email, with the same fields either way (AUTH-BDD-0549)
    Given events written for an account and a no-account lookup
    When they are stored
    Then both carry a keyed one-way email hash and the same fields, so the log cannot be used to enumerate
