# @auth — the BFF session + DPoP binding contract (PR 05a), EXECUTABLE in the cucumber gate.
# Step defs: features/step_definitions/auth-session-binding.steps.ts, importing the production verify
# command (service/verify-session.command.ts), the reference-cookie builder (domain), and the DPoP claim
# rules (domain) directly, driving them with in-memory store/crypto fakes — so the scenarios exercise the
# exact policy code the edge ships. The WebCrypto signature + jkt computation runs in the edge adapter and
# is proven at the unit layer (data-source/__tests__); here the fake supplies decoded, bound claims so the
# POLICY (bound-key, replay, nonce, expiry, fail-safe) is proven where it is owned.
# ADRs: 20261118-auth-data-access-bff-dpop, 20261211-auth-rebuild-session-store, 20261106-server-side-session-revocation.
@auth
Feature: A session-bound request proves the device key, and is signed out only when positively revoked (PR 05a)
  The browser holds no token — only an opaque reference in a __Host- HttpOnly cookie and a non-extractable
  device key that signs a DPoP proof per request. The BFF validates the reference and the proof, authorizes
  for itself, and keeps the fail-safe: a transient inability to verify never signs a member out. These
  scenarios prove that contract (INERT in production behind the auth_session flag).

  @security @severity:critical @foundation:session-bff-happy
  Scenario: A valid device-bound request with a fresh proof is accepted
    Given a device-bound session for user "u-7"
    When the request is verified
    Then the request is accepted for user "u-7"

  @security @owasp:jwt @severity:critical @foundation:dpop-key-mismatch
  Scenario: A request with the reference but a proof from a different device key is refused
    Given a device-bound session for user "u-7"
    And the proof is signed by a different device key
    When the request is verified
    Then the request is refused with reason "dpop_key_mismatch"

  @security @owasp:jwt @severity:high @foundation:dpop-replay
  Scenario: A replayed DPoP proof is refused
    Given a device-bound session for user "u-7"
    And the proof's jti was already seen
    When the request is verified
    Then the request is refused with reason "dpop_replay"

  @security @owasp:jwt @severity:high @foundation:dpop-nonce
  Scenario: A DPoP proof without the current server nonce is refused
    Given a device-bound session for user "u-7"
    And the proof omits the current server nonce
    When the request is verified
    Then the request is refused with reason "dpop_nonce_required"

  @security @owasp:session-management @severity:high @foundation:reference-httponly
  Scenario: The session reference is delivered only as an HttpOnly __Host- cookie
    When a session reference cookie is issued
    Then the reference cookie is HttpOnly, Secure, SameSite=Strict and __Host- prefixed
    And the reference cookie carries no Domain attribute

  @security @severity:critical @foundation:session-failsafe
  Scenario Outline: A request is held or refused, and a forced sign-out happens only on positive revocation
    Given a device-bound session for user "u-7"
    And the session state is "<state>"
    When the request is verified
    Then the verify outcome is "<outcome>"
    And a bound-session forced sign-out is "<signs_out>"

    Examples:
      | state                   | outcome          | signs_out   |
      | revoked                 | session_revoked  | allowed     |
      | expired                 | session_expired  | not allowed |
      | store unavailable       | cannot_verify    | not allowed |
      | replay cache unavailable| cannot_verify    | not allowed |
      | unknown reference       | session_unknown  | not allowed |
