# Cohort publish + registration lifecycle (ADR 20261126-cohorts-born-published).
#
# Audiences:
#   - admin         : a platform admin managing any class's cohorts
#   - authenticated : a class owner (signed-in teacher) managing their own cohorts
#
# This is the behavioral spec for the born-published cohort model. Its EXECUTABLE
# regression proof lives at the owning layer — the database — in the pgTAP suite
# `supabase/tests/cohort_lifecycle_test.sql`, which runs in the blocking `db-test`
# CI job on every PR and FAILS if any floor below regresses (the Submit crash, the
# register-before-publish bypass, or born-published). The deploy half is held by the
# `db-schema-gate` (ADR-0036): these DB objects cannot be committed-but-unapplied.
# The scenarios are @pending here because they are proven by that SQL suite, not by
# cucumber-js step definitions (the repo ratchet: a scenario is only `executable`
# once wired to a step definition; DB invariants are proven at the DB layer).

@pending
Feature: Cohort publish and registration lifecycle

  A cohort does not have its own draft -> review -> publish flow. Approval belongs to
  the CLASS; a cohort under a published class is born published and immediately
  visible. Its only public lifecycle is registration_status (Coming Soon ->
  Register Now -> Live -> Finished). Every correctness invariant is enforced at the
  database so no UI path, RPC, or raw query can reach an inconsistent state.

  # ---- Born published (@functional) -----------------------------------------

  @audience:admin @usecase:cohort-born-published @category:happy @quality:functional @severity:high
  Scenario: A new cohort under a published class is born published
    Given a published class owned by a teacher
    When a new cohort is created with no explicit publish status
    Then the cohort's status is "published"
    And its published_at timestamp is set

  # ---- Register-open invariant (@functional / the reported bug) --------------

  @audience:authenticated @usecase:cohort-open-registration @category:happy @quality:functional @severity:critical
  Scenario: Registration opens on a draft cohort — publish is not a gate (ADR 20261214)
    Given a cohort whose publish status is "draft" and whose end date is in the future
    When an owner sets its registration status to "Register Now"
    Then the registration status becomes "Register Now"
    And the change is recorded in the class audit trail

  @audience:authenticated @usecase:cohort-open-registration @category:error @quality:functional @severity:critical
  Scenario: Registration cannot be opened on an ended or terminal cohort
    Given a cohort that is archived, cancelled, or past its end date
    When an owner tries to set its registration status to "Register Now"
    Then the change is refused with a check violation
    And the cohort's registration status is unchanged

  @audience:authenticated @usecase:cohort-open-registration @category:happy @quality:functional @severity:high
  Scenario: Registration opens on a published cohort with a future end date
    Given a cohort that is published and whose end date is in the future
    When an owner sets its registration status to "Register Now"
    Then the registration status becomes "Register Now"
    And the change is recorded in the class audit trail

  # ---- The Submit regression (@functional) ----------------------------------

  @audience:authenticated @usecase:submit-class-for-review @category:error @quality:functional @severity:critical
  Scenario: Submitting an already-published class for review is refused, not crashed
    Given a class whose status is already "published"
    When a submit-for-review request reaches the class
    Then it is refused with a check-violation that names the class and its status
    And the class remains published
    And no cohort is moved into a review state

  # ---- Raw-write bypass (@security / @adverse) ------------------------------

  @audience:authenticated @usecase:cohort-open-registration @category:adverse @quality:security @severity:critical
  Scenario: A raw table write cannot store an open registration on a cancelled cohort
    Given a cohort whose publish status is "cancelled"
    When a direct database UPDATE attempts to set registration status to "Register Now"
    Then the database rejects it with a check violation
    And the invariant holds for every writer, not only the RPC

  # ---- Transitions and owner edit (@functional / @permission) ---------------

  @audience:authenticated @usecase:cohort-publish-transition @category:happy @quality:functional @severity:medium
  Scenario: Draft to published is a single legal transition
    Given a cohort whose publish status is "draft"
    When its status is changed to "published"
    Then the transition succeeds in one step
    And published_at is set

  @audience:authenticated @usecase:cohort-owner-edit @category:permission @quality:functional @severity:high
  Scenario: An owner can edit their own published cohort
    Given a published cohort under a class the owner owns
    When the owner edits the cohort's label or dates
    Then the edit is allowed

  # ---- No lockout once open (@boundary) -------------------------------------

  @audience:authenticated @usecase:cohort-open-registration @category:boundary @quality:functional @severity:medium
  Scenario: A cohort validly opened then past its end date stays editable
    Given a cohort that was opened for registration while published and future-dated
    And its end date has since passed
    When the owner archives it or edits an unrelated field
    Then the write is allowed, because the invariant gates only the transition into open
