# @auth @pending — the BFF data-proxy authorization contract (PR 05b), the data-plane sibling of the
# session+DPoP binding contract (session-binding.feature, PR 05a).
#
# PENDING: committed @security spec, no step definitions yet. The pure authorization kernel these scenarios
# describe (domain/data-access/**) is already proven EXECUTABLE at the unit layer
# (domain/data-access/__tests__/authorize-data-access.test.ts), and the JWT/token controls below are proven
# at the unit layer by the shared DPoP verifier's tests (data-source/__tests__/dpop-crypto.test.ts) — the
# repo pattern for a security control whose behavioral @auth BDD awaits an owner-assigned AUTH-BDD-#### id.
# The realization slice (05b-ii) HAS now built the edge data-proxy endpoint (supabase/functions/auth-data)
# behind the auth_data cutover flag; these become EXECUTABLE once the owner assigns ids (the remaining
# dependency). The "direct-to-Supabase is refused" scenario de-pends with the app-wide move of every data
# call behind the BFF (05b-ii/05c), and the live data-reach is gated on the D-4 narrow Postgres role (P1).
#
# AUTHORITY: B1 + DPoP Spec ("Data Access and Session Binding, Full BFF"); ADRs
# 20261118-auth-data-access-bff-dpop, 20261214-auth-rebuild-bff-data-proxy, 20270101-auth-rebuild-data-proxy-endpoint.
# OWASP: Identity Propagation Patterns (control 4 — a valid proof is not permission; control 9 — internal
# assertions never returned), Authorization, REST Security, and the JSON Web Token cheat sheet (the proxy
# trusts no client-tamperable token: it consumes no bearer JWT, and the one token it verifies — the DPoP
# proof JWS — is algorithm-pinned, with alg:none and algorithm-confusion refused before any key import).
#
# NOT in this feature: the Realtime (WebSocket) @security scenarios — CSWSH origin allow-list and
# close-on-revocation — which belong to the Realtime plane (PR 05c), and the session+DPoP binding scenarios,
# which are already executable in session-binding.feature (PR 05a).
@auth @pending
Feature: The BFF authorizes every data call for itself — a valid proof is not permission (PR 05b)
  The browser holds no data-plane credential: every read and write goes through the BFF, which validates the
  device-bound session and proof (PR 05a), then AUTHORIZES the specific action and resource itself before it
  reaches Supabase with the server-held narrow role (D-4). A verified session is required to be heard, but it
  is never, by itself, permission (Identity Propagation control 4). The proxy denies by default and returns
  only the data — never an internal identity or assertion.

  @security @owasp:identity-propagation @severity:critical
  Scenario: A verified session is not permission — an un-granted operation is refused
    Given a request from a verified device-bound session for a member
    When the member asks the proxy to read a resource no policy grants them
    Then the proxy refuses it with reason "not_authorized"
    And the refusal names no resource the policy withheld, so there is no authorization oracle

  @security @owasp:authorization @severity:critical
  Scenario: Least privilege — a read grant never authorizes a write
    Given a policy that grants a member read on "course_enrollments"
    When the member asks the proxy to write "course_enrollments"
    Then the proxy refuses it with reason "not_authorized"

  @security @owasp:authorization @severity:high
  Scenario: Audience scoping — a member cannot perform an admin-only operation
    Given a policy that grants only admins read on "admin_audit_log"
    When a member asks the proxy to read "admin_audit_log"
    Then the proxy refuses it with reason "not_authorized"
    And the same operation from an admin is authorized

  @security @owasp:rest @severity:high
  Scenario: A malformed data operation is refused before any policy is consulted
    Given a request from a verified device-bound session for a member
    When the operation has no resource, or an action outside read and write
    Then the proxy refuses it with reason "malformed_operation", never "not_authorized"

  @security @owasp:identity-propagation @severity:critical
  Scenario: A data call made directly to Supabase, bypassing the BFF, is refused
    Given the browser holds no token and no data-plane credential
    When a script calls Supabase PostgREST, Realtime, or Storage directly
    Then the call is refused because the browser has nothing the data plane will accept
    And the only path that reaches member data is the BFF, which holds the server credential

  @security @owasp:identity-propagation @severity:high
  Scenario: The proxy returns only the data — no internal identity or assertion is echoed
    Given an authorized data read for a member
    When the proxy returns the result
    Then the response carries only the data, not the member's audience or any internal assertion

  @security @owasp:jwt @severity:critical
  Scenario: A forged or tampered bearer token authorizes nothing — the proxy trusts no platform JWT
    Given the proxy does its own in-code verification and the platform JWT gate is turned off
    When a caller presents a forged or tampered bearer JWT but no valid device-bound session and proof
    Then the proxy authenticates nothing and the call is refused
    And only the opaque device-bound session reference and its DPoP proof can authenticate a data call

  @security @owasp:jwt @severity:high
  Scenario: The one token the proxy verifies — the DPoP proof — is algorithm-pinned at the data plane
    Given a request to the proxy whose DPoP proof is signed with "alg:none" or a confused algorithm
    When the proxy verifies the proof with the shared, algorithm-pinned verifier
    Then the proof is refused and no session is established
    And the same hardened verification guards the session plane and the data plane alike
