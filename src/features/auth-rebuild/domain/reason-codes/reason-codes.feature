# @auth — the auth rebuild owns auth features. This one is EXECUTABLE in the cucumber gate (step
# defs: features/step_definitions/auth-reason-codes.steps.ts, which import the production
# reason-code registry/schema/mapping and run the real single-source guard). It proves Feature 1.9:
# one closed, cause-tagged reason-code list with one message per code, and a safe default for unknown.
# Unit proof also lives in
# src/features/auth-rebuild/domain/reason-codes/__tests__/reason-codes.registry.test.ts and
# src/test/smoke/check-auth-rebuild-reason-codes-single-source.smoke.test.ts.
@auth
Feature: One closed, cause-tagged auth reason-code list (Feature 1.9 / D-6 / D-70)
  Every auth failure carries exactly one reason code from one closed list, each with one
  member-facing message and one cause tag (our system, the person, or an outside service). An
  unknown or off-list failure is recorded as our system, so a new or hidden failure can only make
  the numbers look worse, never better. Screen text comes only from the shared message list.

  @reliability @severity:high @foundation:reason-code-one-message-one-cause
  Scenario: Every reason code has one message and one cause tag
    Given the reason-code registry
    When the list is loaded
    Then every code on the closed list has exactly one member-facing message
    And every code has exactly one cause tag of system, person, or external

  @reliability @severity:critical @foundation:reason-code-incomplete-fails-at-load
  Scenario: An incomplete or off-list reason code fails at load, never at runtime
    Given a proposed reason-code list that is "<violation>"
    When the reason-code list is loaded
    Then loading fails immediately and no live flow ever sees the bad list

    Examples:
      | violation                          |
      | a list missing one of the codes    |
      | a duplicate code                   |
      | a code outside the closed list     |
      | a code with no cause tag           |
      | the catch-all tagged as the person |

  @security @severity:critical @foundation:reason-code-unknown-is-system
  Scenario: An unknown or off-list failure is recorded as our system, never hidden
    Given an upstream failure label that is not on the closed list
    When the label is mapped to a reason code
    Then it maps to the catch-all "unexpected" code
    And that code's cause is "system" so the failure counts against us

  @security @severity:high @foundation:reason-code-single-source
  Scenario: No file outside the owner may declare a second reason-code list
    Given the auth rebuild module with reason codes
    When the reason-code single-source gate scans it
    Then a redeclared list or a second reason-code union fails the build
    And every consumer imports the codes and messages from the one owner

  # Owned by this ticket but DEFERRED with the KPI registry (D-70 / D-66): alerting is out of the
  # MVP, so alert levels are not built here. Kept as a committed @pending spec (the re-coverage
  # worklist), not executable this release.
  @pending @permission @severity:high @audience:admin
  Scenario: AUTH-BDD-0928 — Alert levels change only through the settings file
    Given an admin who wants to change a confirmation-failure alert level
    When they try to change it outside the settings registry
    Then the change is refused and only a reviewed settings-file edit can move the level
