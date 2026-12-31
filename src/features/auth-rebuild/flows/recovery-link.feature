# @auth @pending — consuming a recovery / reset link in the auth rebuild.
#
# PENDING: committed spec, no step definitions yet (executable when the reset slice lands, D-5).
# AUTHORITY: Auth Refactor Decision Record (D-1..D-80) + D-72 registry. Decisions cited inline.
#
# OPEN (NOT encoded; digest section M): whether the separate email-CHANGE link ships this release (D-11).
@auth @pending
Feature: Consume a recovery / reset link (D-11 / D-34 / D-72)
  Opening the link shows a page with a "Continue" button; the link is NOT used up until Continue is
  pressed, so an email scanner cannot burn it (D-11, same as confirm). The reset link lives 60
  minutes; newest-link-wins. There is one canonical host (D-34) — a non-main address redirects first.

  @audience:anonymous @usecase:recovery-click-to-confirm @category:adverse @quality:security @severity:critical
  Scenario: A scanner opening the link does not use it up (AUTH-BDD-0220 / 0229, D-11)
    Given a reset link opened by an email scanner
    When the page loads without a user pressing "Continue"
    Then the link is not consumed and still works for the real user

  @audience:anonymous @usecase:recovery-expired @category:boundary @quality:functional @severity:high
  Scenario: An expired link offers a fresh one (AUTH-BDD-0236)
    Given a reset link older than its 60-minute lifetime
    When it is opened
    Then "M-LINK-USED" shows with "Send me a new link", reason "reset_link_expired", and no password form

  @audience:anonymous @usecase:recovery-already-used @category:edge @quality:security @severity:high
  Scenario: An already-used link is refused (AUTH-BDD-0244)
    Given a reset link that was already used
    When it is opened
    Then "M-LINK-USED" shows, reason "reset_link_used"

  @audience:anonymous @usecase:recovery-tampered @category:adverse @quality:security @severity:critical
  Scenario: A tampered or made-up link shows no password form (AUTH-BDD-0249)
    Given a tampered or forged reset link
    When it is opened
    Then "M-LINK-INVALID" shows with no password form, reason "reset_link_invalid"

  @audience:anonymous @usecase:recovery-newest-wins @category:edge @quality:security @severity:medium
  Scenario: The newest link wins and older links are dead (AUTH-BDD-0253)
    Given two reset links were issued
    When the older link is opened
    Then it shows "M-LINK-USED" and only the newest link works

  @audience:anonymous @usecase:recovery-canonical-host @category:edge @quality:security @severity:medium
  Scenario: A link on a non-main address redirects to the main address first (AUTH-BDD-0230, D-34)
    Given a reset link opened on a non-canonical host
    When it loads
    Then the browser is redirected to the same link on the one canonical host before anything else
