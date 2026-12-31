# @auth @pending — the session refresh / idle / absolute-timeout behaviour of the auth rebuild.
#
# PENDING: committed spec, no step definitions yet. It goes EXECUTABLE when the session-refresh
# slice lands (D-5 build order: measurement → settings registry → reason codes → SESSION REFRESH
# first). Until then it is tracked in features/bdd-index.json as pending, never silently dropped,
# and the cucumber default profile skips it via `not @pending`.
#
# AUTHORITY: the Auth Refactor Decision Record (Notion, D-1..D-80) — its "what we decided" column,
# not the older scenario drafts. Operational values are the D-72 registry ("confirmed final by the
# owner on 2026-12-05"), which is the same source the executable settings registry
# (auth-settings.registry.ts) is validated against. Decisions cited inline.
#
# OPEN (deliberately NOT encoded here — no decision to test against; see digest section M):
#   - access-token (JWT) lifetime value is not in the registry (Feature 1.7).
#   - wall-clock latency / performance clauses are superseded for MVP by D-74.
@auth @pending
Feature: Session lifecycle — refresh, idle, and absolute bounds (D-23 / D-43 / D-72)
  A member's session is governed server-side by the decided D-72 values: member idle 8h, member
  absolute 30d, admin idle 30min, admin absolute 8h, warning lead 60s, refresh starts 60s before
  expiry, refresh deadline 60s. The browser holds only an opaque device-bound reference (D-43), and
  every request is validated for session + revocation server-side. These values are the exact ones
  the executable settings registry already pins; this feature pins the BEHAVIOUR that consumes them.

  @audience:authenticated @usecase:session-silent-refresh @category:happy @quality:reliability @severity:high
  Scenario: The session refreshes quietly before the access token expires (AUTH-BDD-0310)
    Given a signed-in member whose access token is 60 seconds from expiry
    When the refresh-before window is reached
    Then the session refreshes in the background with no page reload and no captcha

  @audience:authenticated @usecase:session-idle-warning @category:boundary @quality:accessibility @severity:high
  Scenario: The member is warned 60 seconds before the idle sign-out and can stay in (AUTH-BDD-0311)
    Given a signed-in member approaching the 8-hour idle limit
    When the time remaining reaches the 60-second warning lead
    Then an idle-warning dialog "M-IDLE-WARN" offers "Stay signed in"
    And pressing it resets the idle clock on the server and records "session_extended"

  @audience:authenticated @usecase:session-idle-timeout @category:timeout @quality:reliability @severity:high
  Scenario: Idle past 8 hours signs the member out and returns them to the prior page after re-login (AUTH-BDD-0327)
    Given a signed-in member with no activity for 8 hours
    When the next request is made
    Then the member is signed out with "M-SIGNED-OUT-IDLE" and reason "session_idle_timeout"
    And after re-login they return to the page they were on

  @audience:authenticated @usecase:session-absolute-limit @category:boundary @quality:reliability @severity:high
  Scenario: The absolute 30-day backstop ends even an active session (AUTH-BDD-0325)
    Given a member whose session started 30 days ago
    When they make a request
    Then they are signed out with "M-SIGNED-OUT-LIMIT" and reason "session_absolute_limit"

  @audience:authenticated @usecase:session-idle-counts-closed @category:edge @quality:reliability @severity:high
  Scenario: Time with the site closed counts toward the idle limit (AUTH-BDD-0323, decided D-23 2026-11-23)
    Given a member who closed the tab with 10 minutes of idle budget left
    When they return after more than 10 minutes
    Then they are signed out for idle, because a restart cannot reset the server-side idle clock

  @audience:authenticated @usecase:session-refresh-retry @category:error @quality:reliability @severity:high
  Scenario: A transient refresh error retries without signing the member out (AUTH-BDD-0317)
    Given a signed-in member whose refresh call hits a short-lived engine error
    When the refresh fails transiently
    Then the member sees "M-RECONNECTING", is NOT signed out, and the retry uses growing waits

  @audience:authenticated @usecase:session-refresh-deadline @category:timeout @quality:reliability @severity:critical
  Scenario: Refresh failing past the 60-second deadline keeps the stored session, not a forced login (AUTH-BDD-0318)
    Given a signed-in member whose refresh keeps failing
    When failures continue past the 60-second refresh deadline
    Then the member sees "M-TIMEOUT" with "Try again", the stored session is kept, and reason is "refresh_deadline_passed"

  @audience:authenticated @usecase:session-activity-sources @category:edge @quality:reliability @severity:medium
  Scenario: Background traffic does not reset idle; real interaction does (AUTH-BDD-0379 / 0380)
    Given a signed-in member
    When only background refresh or polling occurs
    Then the idle clock is NOT reset
    But a key press, pointer move, scroll, touch, or tab focus does reset it

  @audience:authenticated @usecase:session-revoked-elsewhere @category:adverse @quality:security @severity:critical
  Scenario: A session ended elsewhere is refused on the next request (AUTH-BDD-0330)
    Given a member whose session was revoked on another device
    When their browser makes its next request
    Then the request is refused with "M-SIGNED-OUT" and reason "session_revoked"

  @audience:admin @usecase:session-admin-bounds @category:boundary @quality:security @severity:high
  Scenario: Admin sessions use the tighter 30-minute idle / 8-hour absolute bounds and re-challenge two-step (AUTH-BDD-0338 / 0339)
    Given a signed-in admin idle for 30 minutes
    When the next request is made
    Then the admin is signed out with "M-SIGNED-OUT-IDLE"
    And signing back in must pass the two-step check "M-TWO-STEP-ASK" again

  @audience:authenticated @usecase:session-startup-corrupt @category:error @quality:reliability @severity:medium
  Scenario: A corrupt stored session is cleared once with no reload loop (AUTH-BDD-0828)
    Given a member whose stored session reference is corrupt at app start-up
    When the app boots
    Then the stored session is cleared exactly once, the login screen shows, and there is no reload loop
