# @auth @pending — sign-out (this device vs everywhere) behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the sign-out slice lands, D-5).
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
#
# OPEN (NOT encoded; digest section M): the {r} retry count and {req} sign-out timeout are not in the registry.
@auth @pending
Feature: Sign out (D-60 / D-29 / D-43)
  Plain sign-out ends only the current device's session; a separate "sign out everywhere" ends all
  sessions (D-60, replacing the broken global sign-out where local artifacts were cleared before
  GoTrue was told). The server is told BEFORE the browser clears, so a stolen refresh token stops
  working on the next request (D-29). The browser holds only an opaque device-bound reference (D-43).

  @audience:authenticated @usecase:signout-this-device @category:happy @quality:security @severity:high
  Scenario: Plain sign-out tells the server first, then clears the browser (AUTH-BDD-0792)
    Given a signed-in member
    When they sign out
    Then the server ends the session before the browser deletes the session and private data
    And "M-SIGNED-OUT-DONE" shows on the login screen, kind "signout_succeeded"

  @audience:authenticated @usecase:signout-everywhere @category:adverse @quality:security @severity:critical
  Scenario: "Sign out of all devices" ends every session (AUTH-BDD-0793 / 0804)
    Given a member signed in on a laptop and a phone
    When they sign out of all devices on the laptop
    Then "M-SIGNED-OUT-ALL" shows, the phone's next request is refused with "M-SIGNED-OUT", and a stolen refresh token is dead

  @audience:authenticated @usecase:signout-token-dead @category:adverse @quality:security @severity:critical
  Scenario: The old access token is refused one second after sign-out (AUTH-BDD-0800 / 0802 / 0808)
    Given a member who just signed out
    When the old access or refresh token is replayed
    Then it is refused — the session id is ended server-side and the database refuses it on direct read, reason "session_revoked"

  @audience:authenticated @usecase:signout-server-unreachable @category:error @quality:reliability @severity:high
  Scenario: If the server is unreachable, the browser still clears and records the failure later (AUTH-BDD-0798 / 0810)
    Given sign-out when the network is down
    When the sign-out request cannot reach the server
    Then it is retried, the browser still clears, "M-SIGNOUT-PARTIAL" shows, and reason "signout_server_failed" is recorded when the network returns

  @audience:authenticated @usecase:signout-all-fails-stays-in @category:error @quality:reliability @severity:high
  Scenario: A failed "sign out everywhere" keeps the member signed in on this device (AUTH-BDD-0799)
    Given a "sign out of all devices" request
    When the server cannot complete it
    Then "M-SERVICE-DOWN" shows, the member STAYS signed in on this device, reason "signout_all_failed"

  @audience:authenticated @usecase:signout-csrf @category:adverse @quality:security @severity:critical
  Scenario: A cross-site sign-out request is refused (AUTH-BDD-0805)
    Given a forged cross-site sign-out request
    When it reaches the server
    Then it is refused (CSRF), the session is not ended

  @audience:authenticated @usecase:signout-other-tabs @category:edge @quality:reliability @severity:medium
  Scenario: Other tabs show the login screen within 2 seconds (AUTH-BDD-0795 / 0796)
    Given a member signed in across several tabs
    When they sign out in one tab
    Then the other tabs show the login screen within 2 seconds and the Back button shows no private data

  @audience:admin @usecase:signout-admin-revoke @category:permission @quality:security @severity:high
  Scenario: An admin "end sessions" action is audited and reports what it ended (AUTH-BDD-0812 / 0813, D-20 / D-29)
    Given an admin ending a member's sessions after a suspected break-in
    When the action runs
    Then "M-REVOKE-DONE" reports the count ended with 0 still active, and a tamper-evident audit record is written
