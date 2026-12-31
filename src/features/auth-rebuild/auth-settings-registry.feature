# @auth — the auth rebuild owns auth features, and this one is now EXECUTABLE in the cucumber
# gate (step defs: features/step_definitions/auth-settings-registry.steps.ts, which import the
# production registry/schema/guard). The retired old-auth contract suite it replaces is gone
# (ADR 20261206-auth-rebuild-test-cutover). Unit proof also lives in the tests named below.
@auth
Feature: Auth settings have one validated home (D-71 / D-72)
  Every auth setting lives once, in the settings registry, validated by one zod contract.
  A value that breaks the contract fails at load, so it can never reach a live flow, and no
  other file in the auth rebuild may hardcode a duration. Executable proof:
  src/features/auth-rebuild/domain/settings/__tests__/auth-settings.registry.test.ts and
  src/test/smoke/check-auth-rebuild-settings-single-source.smoke.test.ts.

  @reliability @severity:high @foundation:settings-session-values
  Scenario: The registry exposes the decided session values
    Given the auth settings registry
    When a consumer reads the session timeouts
    Then member idle is 8 hours and admin idle is 30 minutes
    And the warning lead is 60 seconds and the member absolute bound is 30 days

  @reliability @severity:critical @foundation:settings-contract-fails-at-load
  Scenario Outline: A setting that breaks the contract fails at load, never at runtime
    Given a proposed auth settings value that is "<violation>"
    When the registry is loaded
    Then loading fails immediately and no live flow ever sees the bad value

    Examples:
      | violation                                  |
      | a warning lead below the WCAG timing floor |
      | an absolute bound not beyond the idle one  |
      | a zero or fractional duration              |
      | an unknown extra setting key               |

  @security @severity:high @foundation:settings-no-hardcoded-duration
  Scenario: No file outside the registry may hardcode an auth duration
    Given the auth rebuild module
    When the single-source gate scans it
    Then a hardcoded duration or a redeclared AUTH_SETTINGS fails the build
    And every consumer imports the value from the registry instead
