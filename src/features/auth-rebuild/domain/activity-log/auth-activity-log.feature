# @auth — the auth rebuild owns auth features. This one is EXECUTABLE in the cucumber gate (step
# defs: features/step_definitions/auth-activity-log.steps.ts, which import the production auth-activity
# domain schema). It proves the Feature 1.14 FOUNDATION: the typed, closed, no-raw-PII event contract
# and the server-owned correlation id. Per-flow event emission (each real flow writing its step events)
# lands with each flow as it is rebuilt (PRs 2.x/3.x) and is kept @pending here until then. The DB-side
# invariants (admin-only RLS, server-side email hashing, outcome clamp, 90-day prune, the audit_log
# no-silent-drop fix) are proven at their owning layer by supabase/tests/auth_activity_log_test.sql.
@auth
Feature: Auth activity log — the foundation event contract (Feature 1.14 / D-65 / D-7)
  Every auth event is recorded through one typed, closed contract: a fixed set of fields, a reason
  code and cause tag from the one closed list (Feature 1.9), and one request id that is the same
  across every layer for one attempt. No secret and no raw email can ride along, by construction. The
  one write path is the service-role record_event sink; the client reaches it only through the edge
  gateway, so a dropped write is reported, never silent.

  @security @quality:security @severity:critical @audience:authenticated @foundation:activity-log-no-secret-smuggled
  Scenario: A secret-looking field cannot be smuggled into an event
    Given an auth activity event with an extra "password" field
    When the event body is validated against the contract
    Then validation fails because the contract is closed to unknown fields

  @reliability @severity:high @audience:authenticated @foundation:activity-log-closed-reason-codes
  Scenario: An event carries only closed-list reason codes and cause tags
    Given an auth activity event whose reason code is off the closed list
    When the event body is validated against the contract
    Then validation fails so no off-list reason code is ever recorded

  @reliability @severity:high @audience:authenticated @foundation:activity-log-wire-body-minimal
  Scenario: The wire body carries only the fields that were set, and no raw bag
    Given a minimal sign-in failure event with a reason code and a cause
    When the event is mapped to its wire body
    Then the body carries only the set fields and the reason code and cause
    And the body has no key that was not set

  @security @quality:security @severity:critical @audience:anonymous @foundation:activity-log-server-owned-correlation-id
  Scenario: The correlation id is server-owned, never client-supplied
    Given the auth activity event contract
    When a client builds an event
    Then there is no field by which the client can set the request id
    And the request id is taken from the server-trusted trace header at the edge

  # ---- DEFERRED: per-flow emission depends on flows not yet rebuilt (PRs 2.x/3.x). Kept as committed
  # @pending specs (the re-coverage worklist). They go executable as each flow lands. ----

  @pending @reliability @severity:critical @audience:authenticated @usecase:signin-events
  Scenario: Every sign-in step writes exactly one activity row via the one write path
    Given a member moving through the rebuilt sign-in flow
    When each step and its outcome happen
    Then exactly one auth_activity_log row is written per step through record_event
    And no step writes a second row by a direct insert

  @pending @security @quality:security @severity:critical @audience:admin @usecase:no-silent-drop
  Scenario: A failed activity write is reported, never swallowed, and the flow still completes
    Given the rebuilt sign-in flow with the activity sink returning an error
    When a member signs in
    Then the sign-in still completes for the member
    And the dropped write is reported for triage, not silently lost

  @pending @compliance @quality:compliance @severity:critical @audience:admin @usecase:retention
  Scenario: Auth activity rows are kept 90 days and then pruned
    Given auth_activity_log rows older and newer than 90 days
    When the daily retention prune runs
    Then rows past 90 days are deleted and newer rows are kept
