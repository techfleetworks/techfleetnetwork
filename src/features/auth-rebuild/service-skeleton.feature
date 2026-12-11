# @auth — the auth rebuild's service skeleton (PR 04), EXECUTABLE in the cucumber gate.
# Step defs: features/step_definitions/auth-service-skeleton.steps.ts, importing the production flow
# machine (presentation/auth-flow.machine.ts), the session-store gateway (data-source), and the cutover
# flag registry (domain) directly. The identity-engine adapter's broker-code mapping is proven at the unit
# layer instead (it needs the edge/supabase graph): see
# src/features/auth-rebuild/data-source/__tests__/identity-engine.gateway.test.ts.
# ADRs: 20261208-auth-rebuild-ports-and-adapters, 20261208-auth-flow-state-machine, 20261208-auth-cutover-flags.
@auth
Feature: The auth rebuild service skeleton holds the flow, session, and cutover contracts (PR 04)
  PR 04 builds the structural spine every later flow plugs into — a flow state machine, a session port
  with a fail-safe revocation contract, and per-flow cutover flags — all INERT in production. These
  scenarios prove the contracts the later flows depend on.

  @reliability @severity:high @foundation:flow-machine-happy-path
  Scenario: A flow runs the happy path to signed in
    Given a new auth flow
    When it validates, submits, and sets the session for user "u-42"
    Then the flow has reached "signed_in" for user "u-42"
    And the flow is done

  @reliability @severity:high @foundation:flow-machine-fail-sink
  Scenario: A failing step ends in the failed sink carrying one reason code
    Given a new auth flow
    When the flow fails with reason "invalid_credentials"
    Then the flow has reached "failed" with reason "invalid_credentials"
    And the flow is done

  @security @severity:critical @foundation:session-failsafe-revocation
  Scenario Outline: A session is signed out only when positively revoked — never on a transient failure
    Given a session store that reports "<report>"
    When the session is verified
    Then the verification outcome is "<outcome>"
    And a forced sign-out is "<signs_out>"

    Examples:
      | report      | outcome       | signs_out    |
      | active      | active        | not allowed  |
      | revoked     | revoked       | allowed      |
      | unavailable | cannot_verify | not allowed  |

  @security @severity:critical @foundation:session-failsafe-unreachable
  Scenario: A session store that cannot be reached at all is never a forced sign-out
    Given a session store whose read throws
    When the session is verified
    Then the verification outcome is "cannot_verify"
    And a forced sign-out is "not allowed"

  @security @severity:critical @foundation:session-failsafe-refresh
  Scenario: A refresh that cannot complete never forces a sign-out
    Given a session store whose refresh reports "revoked"
    When a refresh is attempted
    Then the refresh outcome is "cannot_verify"
    And a forced sign-out is "not allowed"

  @reliability @severity:high @foundation:cutover-flags-inert
  Scenario: Every flow has exactly one cutover flag and all are inert
    Given the auth cutover flag registry
    Then there is exactly one flag key per flow
    And every flag key is namespaced "auth_"
    And the registry is frozen
