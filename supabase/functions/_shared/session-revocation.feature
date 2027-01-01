# Server-side session revocation, enforced on EVERY authenticated edge call (SEC-1 / RH1).
# The two read-path @security scenarios below are EXECUTABLE: they drive the production verdict
# `decideRevocation` (supabase/functions/_shared/revocation-decision.ts) through the Node cucumber
# step defs (features/step_definitions/auth-session-revocation.steps.ts), and the edge adapter that
# wires that verdict to the HTTP response is proven end-to-end in request-auth.test.ts (the injected
# user-client seam). The third scenario stays @pending: it is a write-path / mechanism-identity
# invariant owned by the discriminating guard scripts/ci/check-session-revocation-enforced.mjs
# (Rules A+B) + its smoke test, not by the read decision. See ADR 20261106-server-side-session-revocation
# and ADR 20270101-auth-revocation-decision-bdd-executable.
Feature: Session revocation is enforced on the SERVER, for every authenticated edge call
  Revoking a session (self "sign out all devices", admin revoke, emergency global
  sign-out) writes the revocation fact to public.revoked_sessions, read by the DB
  function public.is_session_revoked(user, issued_at). Before this change the only
  reader was the browser (src/features/auth/services/session.service.ts), so a stolen
  access/refresh token used directly against the API, outside our SPA, never saw the
  check and kept working (re-audit 2026-10-30 SEC-1 / RH1; OWASP Session Management:
  server-side invalidation). requireAuthenticatedRequest in
  supabase/functions/_shared/request-auth.ts now reads that same owner on every
  authenticated edge call, so the check runs where the attacker actually is.

  @security
  Scenario: A stolen access token is rejected at the edge after the session is revoked
    Given a user's session has been revoked
    And an attacker holds that user's still-unexpired access token
    When the attacker calls an authenticated edge function directly, not through the SPA
    Then the server consults is_session_revoked for the token's user and issued-at
    And the revoked session is detected on the server
    And the request is rejected with status 401

  @security
  Scenario: A token whose revocation status cannot be determined is not honored (fail closed)
    Given a valid access token
    When the revocation status cannot be determined
    Then the request is not allowed to proceed as authenticated
    And an RPC error is answered with status 503
    And a missing issued-at is answered with status 401

  # @pending — write-path / mechanism-identity invariant, owned by the discriminating guard
  # scripts/ci/check-session-revocation-enforced.mjs (Rule A: is_session_revoked must stay present;
  # Rule B: raw admin.signOut cannot be the mechanism) + its smoke test, both already green. It is
  # NOT a read-decision scenario, so it is proven at that owning layer, not re-asserted here.
  @pending @security
  Scenario: Raw GoTrue admin.signOut is not treated as the revocation mechanism
    Given revocation must survive a stolen token used outside the SPA
    When an edge function tries to revoke a session
    Then it writes the revoked_sessions row through the revocation owner, read server-side on every edge call
    And it does not rely on admin.auth.admin.signOut(userId, ...) alone (a user id is not a JWT; the error is swallowed)
