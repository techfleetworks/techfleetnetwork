# @auth — Feature 1.1 "Identity engine and settings as code" OWNER scenarios (not foundation).
#
# These are the owner's catalogued AUTH-BDD-#### scenarios for ticket 1.1 (Notion: Auth Refactor Use
# Cases, BDD, and Flow Charts), authored EXECUTABLE here and held by the requirement-fidelity gate
# (ADR 20261208-auth-requirements-fidelity-gate); the governing decision is D-69 (merged with D-47):
# setting values are hard-coded in the repo as the one source of truth, CI fails when code disagrees,
# with NO live read of Supabase and NO credential in CI. Four scenario BODIES (0931, 0591, 0621, 0934)
# are authored in the D-69 code-versus-repo form — their pre-D-69 live-read/apply drafts on the Use
# Cases page are superseded by that decision (owner-directed trace reconciliation, 2026-12-08); the
# TITLES are the owner's, verbatim, with the AUTH-BDD-#### id the repo convention embeds in the title.
#
# Step defs: features/step_definitions/auth-settings-as-code.steps.ts — they import the PRODUCTION
# registry/schema and run the real CI guards as subprocesses, so a scenario proves the exact code the
# app loads, never a copy. Each guard's DISCRIMINATION (that it reds on a planted violation) is proven
# by its committed smoke test, cited per scenario; the scenarios here assert the LIVE-CLEAN invariant
# (the real tree passes), the same convention as auth-settings-registry.feature's single-source scenario.
#
# 0442 is the SPK-3 grants/functions gate (TR-6); its live DB comparison runs in CI only (token-gated),
# so here it proves the repo-derivation half (the gate builds the reviewed rule sets with none
# unresolved) and names the live half as a CI-only limitation. 0504 / 0505 are committed @pending: the
# refresh-token reuse WINDOW is pinned in the registry now, but the reuse BEHAVIOUR ships with Feature
# 3.3 (they are deferred to the session-lifecycle flow in requirement-map.json).
@auth
Feature: Auth settings and access rules are code, checked by machine (Feature 1.1, D-69)
  Every setting that controls how members get in lives once in the repo settings registry, with an
  allowed range, and CI fails the build when code disagrees with it — with no live read of Supabase
  and no credential in CI (D-69). The live database grants and functions are reconciled against the
  repo migrations after each release (TR-6, SPK-3). This closes the audit's P1 settings-drift root
  cause and the HB-3 eight-versus-six code-length break.

  # --- Use case: An admin changes an auth setting through a reviewed code change -------------------

  @audience:admin @usecase:auth-settings-as-code @category:happy @quality:release-safety @severity:critical
  Scenario: AUTH-BDD-0931 — I change a setting with a reviewed code change
    Given the auth settings live only in the repo settings registry
    When an auth setting is changed
    Then the change is a reviewed edit to the registry file in version control
    And no auth setting has a second home outside the registry for a value to drift from

  @audience:admin @usecase:auth-settings-as-code @category:negative @quality:release-safety @severity:critical
  Scenario: AUTH-BDD-0933 — CI fails a pull request when code disagrees with the settings file
    Given code could disagree with the registry, like a 6-slot code box while the file says 8
    When the code-versus-repo settings check runs on the rebuild
    Then it fails the build on such a disagreement
    And on the real repo it finds no disagreement, so the check passes

  @audience:admin @usecase:auth-settings-as-code @category:edge @quality:functional @severity:critical
  Scenario: AUTH-BDD-0934 — The code box, the email, and the identity engine use one code length
    Given the confirmation code length has exactly one home in the registry
    When the code-versus-repo check scans the rebuild for a divergent code-length literal
    Then it finds none, because the box, the email, and the engine all read that one value
    And the one registry code length is a whole number the confirmation box can hold

  @audience:admin @usecase:auth-settings-as-code @category:boundary @quality:release-safety @severity:high
  Scenario Outline: AUTH-BDD-0935 — A setting outside its allowed range fails CI
    Given a settings file where "<setting>" is <value>
    When the registry contract validates it
    Then validation fails at load and names "<setting>"

    Examples:
      | setting               | value |
      | code_length           | 5     |
      | code_length           | 11    |
      | code_lifetime_minutes | 0     |
      | min_password_length   | 0     |

  @audience:admin @usecase:auth-settings-as-code @category:negative @quality:release-safety @severity:medium
  Scenario: AUTH-BDD-0936 — An unknown setting in the file fails CI
    Given a settings file with an unknown setting named "code_lenght"
    When the registry contract validates it
    Then validation fails at load and names "code_lenght" as unrecognised

  @audience:admin @usecase:auth-settings-as-code @category:empty-overflow @quality:release-safety @severity:high
  Scenario: AUTH-BDD-0937 — A setting missing from the file fails CI
    Given a settings file with no confirmation-code lifetime setting
    When the registry contract validates it
    Then validation fails at load because a required setting is missing

  @audience:admin @usecase:auth-settings-as-code @category:permission @quality:security @severity:critical
  Scenario: AUTH-BDD-0944 — Secret values are never stored in the settings file
    Given the settings files may hold setting values but never secret values
    When the no-secret settings check scans them
    Then it fails the build on any secret-shaped value
    And on the real settings files it finds none, so the check passes

  # --- Use case: Someone tries to guess a password or a code (brute force) -------------------------

  @audience:admin @usecase:brute-force @category:permission @quality:security @severity:high
  Scenario: AUTH-BDD-0591 — Limits cannot be changed outside the repo
    Given the auth limits live in the registry, like the email send rate and the password rules
    When the single-source settings check scans the rebuild
    Then no auth limit is hardcoded outside the registry
    And the email send-rate limit in the registry is above the old two-per-hour cap

  # --- Use case: Someone tries to poison a password reset link -------------------------------------

  @audience:admin @usecase:reset-link-poisoning @category:happy @quality:release-safety @severity:high
  Scenario: AUTH-BDD-0621 — The main address is checked against the identity engine
    Given the main address and the redirect allow-list live in the registry as code
    When the registry contract validates them
    Then the main address is a canonical https URL
    And every redirect allow-list entry is an absolute https URL
    And the allow-list covers the main address host

  # --- Use case: Someone tries to bypass authentication -------------------------------------------

  @audience:admin @usecase:auth-bypass @category:edge @quality:release-safety @severity:high
  Scenario: AUTH-BDD-0442 — The live database matches the reviewed access rules after each release
    Given the repo migrations declare the database grants and functions
    When the grants-and-functions check derives the reviewed access rules from the repo
    Then it builds the expected grant and lockdown rule sets with none left unresolved
    And after each release CI compares them against the live database and fails on any drift

  # --- Use case: Someone tries to perform session hijacking (behaviour ships with Feature 3.3) -----
  # 0504 / 0505 are committed @pending: the refresh-token reuse WINDOW is pinned in the registry now
  # (session.refreshReuseIntervalSeconds), but the reuse-detection BEHAVIOUR lands with Feature 3.3,
  # so these are deferred to the session-lifecycle flow in requirement-map.json until that slice wires
  # them executable. Their titles carry the owner id so the gate can flip them in place when 3.3 lands.

  @pending @audience:authenticated @usecase:session-hijack @category:adverse @quality:security @severity:critical
  Scenario: AUTH-BDD-0504 — Whoever refreshes second with a copied refresh token ends the session
    Given someone copied my refresh token
    And one of us already refreshed with it
    When the other refreshes with the same token after the pinned reuse window
    Then that refresh is refused and the whole session ends
    And a failure event with reason "refresh_token_reused" and the request id is recorded

  @pending @audience:authenticated @usecase:session-hijack @category:boundary @quality:reliability @severity:high
  Scenario: AUTH-BDD-0505 — Two of my tabs refresh within the reuse window
    Given I have two tabs open on one session
    When both tabs refresh with the same refresh token within the pinned reuse window
    Then both refreshes work and my session stays active
