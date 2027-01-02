# Auth Rebuild — Keep Cryptography Quantum-Safe and Swappable (requirements, use cases, tasks)

NFR feature for the auth rebuild. Decision: `docs/adr/20270101-auth-rebuild-quantum-safe-posture.md`.
Spec: `docs/auth-rebuild/quantum-safe-cryptography-readiness.md`. These are **Backlog** items — nothing
is built here. Six tasks map to the four routes plus transit-verify. Each use case ships an executable
`@security` scenario when its task is built; the Gherkin below is committed-but-`@pending` until then.

Status of the whole feature: **documented, not proven, nothing live.** The drift gates named in each
task's Technical Acceptance are a separately-reviewed PR (file carve-out with the auth-flow session).

---

## Use cases

- **UC-QS-1** — Seal stored sensitive auth data with a quantum-safe cipher.
- **UC-QS-2** — Erase a member's auth data by destroying its key (crypto-shred).
- **UC-QS-3** — Keep sign-in tokens and device keys quantum-aware and hardened.
- **UC-QS-4** — Keep internal service transport quantum-safe.
- **UC-QS-5** — Keep cryptography swappable with crypto-agility.
- **UC-QS-6** — Confirm quantum-safe key exchange in transit.

---

## Task QS-1 — Seal sensitive auth data at rest with a quantum-safe cipher (Route A)

**User story.** As the platform, when I store an auth secret or a member's sensitive session field, I
want it sealed with a quantum-safe cipher under a key I can rotate and destroy, so a copy taken today
cannot be read later, even by a quantum computer.

**In scope.** Sensitive auth fields (session-store secrets, stored token/refresh references, DPoP
private-key material at rest, provider secrets) are sealed with AES-256-GCM before storage; each data
key is wrapped by a **symmetric** key-encryption key, never asymmetric; every seal uses a fresh 96-bit
nonce and refuses a repeat under the same key; a tampered ciphertext fails its tag and is rejected;
every ciphertext records its algorithm id and key id; data keys rotate before the AES-GCM usage limit.

**Out of scope.** Token signing (QS-3), transport (QS-4), crypto-shred erasure (QS-2, depends on this).

**Acceptance — happy path.** Given a sensitive field, when stored, it is sealed with AES-256-GCM and only
the ciphertext, nonce, algorithm id, and key id are persisted. Given a sealed record read by an
authorized caller, the tag is verified and the plaintext is returned in memory only.

**Acceptance — non-happy / edge.** A nonce that would repeat under the same key → the seal is refused. A
ciphertext whose tag does not verify → rejected, fails closed, never returns raw bytes. A forbidden
cipher (AES-CBC/CTR or an asymmetric wrap) for at-rest data → blocked by the crypto-policy gate. A data
key nearing its usage limit → rotated; new writes use the new key id while old records stay readable by
their recorded key id.

**Technical acceptance.** AES-256-GCM (or -GCM-SIV where nonce management at volume is a concern);
symmetric KEK in the managed key store; structurally-prevented nonce reuse (NIST SP 800-38D); no
asymmetric algorithm for at-rest data; algorithm id + key id on every ciphertext; a `@security` scenario
proves tag rejection and forbidden-cipher blocking; the `no-asymmetric-keywrap` + `cipher-policy` gates
enforce it in CI. Extends 20261108-auth-sessions-hardened-c.

## Task QS-2 — Erase a member's auth data by destroying its key (crypto-shred)

**User story.** As a member whose data the platform holds, when I ask for erasure, I want the key that
unlocks my auth data destroyed, so no copy, even in a backup, can be read again.

**In scope.** Erasure destroys the data key that seals the member's auth records, making the ciphertext
(including backups and derived records under the same key) unrecoverable; destruction is logged with
time and record id, **never the key value**; a record under legal hold is not shredded and the exception
is recorded.

**Out of scope.** The at-rest sealing itself (QS-1, a dependency); the intake/identity-verification of
the deletion request (the existing account-deletion flow).

**Acceptance — happy path.** An erasure request → the record's data key is destroyed and the action is
logged. A read after shred → returns an unrecoverable marker, not plaintext.

**Acceptance — non-happy / edge.** Copies under the same key → also unreadable. A record under legal hold
→ key not destroyed, exception recorded with its basis. Any log or backup → no raw key value appears. A
destroyed key → any unwrap attempt fails closed.

**Technical acceptance.** Each member/record sealed under an independently-destroyable data key;
crypto-shred is the erasure mechanism for sealed auth data; destruction is irreversible and clears the
managed key store and any cache; the event is written to the tamper-evident audit log (time + record id,
never the key); a legal-hold check blocks destruction; a `@security` scenario proves no-plaintext after
shred and no-key-in-logs. Pairs with the account-deletion decision; applies `compliance-data-lifecycle`.

## Task QS-3 — Sign and verify sign-in tokens with hardened ES256; record the device-key horizon (Route C)

**User story.** As a signed-in member, when my session token is checked, I want it signed with a hardened
asymmetric scheme and always revalidated on the server, so a token cannot be forged or downgraded and my
access is exactly what my role allows.

**In scope.** GoTrue JWTs signed/verified with ES256; a token presenting `alg:none` or a non-approved
algorithm is rejected; the server revalidates on every protected action and never trusts an unverified
session read; issuer/audience/expiry/not-before checked; signing keys carry a key id and rotate; the
ES256 → ML-DSA migration, and the same horizon for the DPoP device keys (ECDSA P-256), are recorded.

**Out of scope.** The Google sign-in flow itself; RLS tenant isolation (its own backstop).

**Acceptance — happy path.** A valid ES256 token on a protected action → verified server-side, allowed
for the member's role. A signing-key rotation → new tokens carry the new key id; existing valid tokens
verify until expiry.

**Acceptance — non-happy / edge.** `alg:none` or a downgraded algorithm → rejected. A token read from the
session store → revalidated, not trusted as stored. Wrong issuer/audience or passed expiry → refused. A
valid token for the wrong member/tenant → still blocked by RLS (a valid signature does not override
tenancy). A DPoP proof → bound to the device key and real-time-only; recorded on the PQ-signature
horizon.

**Technical acceptance.** ES256 with the private key in Supabase and edge public-key verification;
algorithm pinning, `alg:none` and downgrade rejection (extends the rebuild's existing edge JWT verify);
server-side revalidation on every protected action; issuer/audience/expiry validated; key id + rotation;
ES256/DPoP → ML-DSA horizon recorded; a `@security` scenario proves `alg:none` rejection and
revalidation; the `jwt-hardening` gate enforces it. Extends 20270101-auth-rebuild-data-proxy-endpoint.

## Task QS-4 — Keep internal service transport quantum-safe (Route B)

**User story.** As an operator, when the auth stack's services talk to each other, I want the links
wrapped in quantum-safe transport or walled off, so nobody can read the traffic, now or later.

**In scope.** The edge/BFF ↔ Supabase hop and any internal link run over TLS 1.3; no plaintext internal
link; where a build negotiates it, prefer the post-quantum hybrid group (X25519MLKEM768); an operational
probe records the negotiated group for any hop that leaves a boundary.

**Out of scope.** At-rest encryption (QS-1); the browser ↔ app TLS that Vercel/Supabase terminate (QS-6).

**Acceptance — happy path.** An internal service link → TLS 1.3, hybrid group where supported. The probe
→ records the negotiated group.

**Acceptance — non-happy / edge.** A service endpoint probed from outside its boundary → refused where it
should be internal-only. The probe on an off-boundary link → records the group and flags a plaintext or
classical-only link.

**Technical acceptance.** Internal hops over TLS 1.3; PQ-hybrid group where the build supports it;
because this is infrastructure, conformance is proven by host/service configuration and an operational
probe, not a unit gate; the probe result is the evidence and starts `documented`, reaching `observed`
once deployed. Honest limit: real round trips are confirmed in staging, not in CI. Applies
`owasp-secure-coding-bdd` (Transport Layer Security, Zero Trust).

## Task QS-5 — Tag every token, ciphertext, and DPoP proof so cryptography stays swappable (Route D)

**User story.** As the platform, when I seal a value or sign a token or proof, I want it labeled with its
algorithm and key, so I can change algorithms later with a config change and still read everything I
sealed before.

**In scope.** Every ciphertext, signed token, and DPoP proof carries an algorithm id and key id; one
registry lists the algorithms in use and the active one; changing the active algorithm is a config
change and data under an older id stays readable; the PQ migration horizon is recorded in the registry.

**Out of scope.** The sealing/signing themselves (QS-1/QS-3, which write the ids); choosing the
algorithms (decided in the readiness spec and the ADR).

**Acceptance — happy path.** A value sealed or a token/proof signed → carries an algorithm id and key id.
The active algorithm changed in config → new data uses the new id while old data stays readable by its
recorded id.

**Acceptance — non-happy / edge.** Code that seals or signs without recording an algorithm id and key id
→ blocked by the crypto-agility gate. A record whose algorithm id is no longer active → still decrypted
by that recorded algorithm. The registry read → names every algorithm in use, the active one, and the
migration horizon.

**Technical acceptance.** Ciphertext/token/proof formats include algorithm id + key id; a single registry
is the source of truth; decryption/verification dispatch on the recorded id so algorithms coexist during
migration; the `crypto-agility` gate fails closed when crypto-constructing code lacks the tagging; a
`@security` scenario proves an untagged seal is blocked and an older-id record still reads. Realizes
Route D of the ADR.

## Task QS-6 — Confirm quantum-safe key exchange in transit (verify, don't build)

**User story.** As the platform owner, when traffic reaches the app, I want proof that the connection
used a quantum-safe key exchange, so a session captured today cannot be decrypted later by a quantum
computer.

**In scope.** A probe confirms the deployed endpoint negotiates the PQ-hybrid group over TLS 1.3; HSTS is
confirmed on app responses; the residual (a client without PQ support still connecting over classical
TLS 1.3) is recorded as a documented limitation.

**Out of scope.** Building or configuring transport crypto (the hosts do it; this verifies); internal
service links (QS-4).

**Acceptance — happy path.** The deployed endpoint probed → records TLS 1.3 and a PQ-hybrid
key-exchange group. App responses inspected → an HSTS header is present.

**Acceptance — non-happy / edge.** A client without PQ support → still connects over classical TLS 1.3;
recorded as a residual, not a failure. A change in the host default → the scheduled probe detects a drop
to classical-only and flags it.

**Technical acceptance.** The probe inspects and records the negotiated key-exchange group; Vercel and
Supabase are the terminators that negotiate the hybrid group by default (vendor-documented); the claim is
`documented` until the probe runs against the deployed endpoint, then `observed`; HSTS confirmed. Applies
`owasp-secure-coding-bdd` (Transport Layer Security, HSTS).

---

## BDD scenarios (committed spec, `@pending` until each task is built)

```gherkin
@security @quantum @pending
Feature: Keep the auth rebuild's cryptography quantum-safe and swappable

  # UC-QS-1
  Scenario: Sensitive auth data is sealed with a quantum-safe cipher
    Given a sensitive auth field is stored
    Then it is sealed with AES-256-GCM under a symmetric key-encryption key
    And only the ciphertext, nonce, algorithm id, and key id are persisted
    And no RSA or elliptic-curve key protects the data at rest

  # UC-QS-1
  Scenario: A tampered ciphertext is rejected, never returned
    Given a sealed record whose authentication tag does not verify
    When it is read
    Then the read fails closed and no raw bytes are returned

  # UC-QS-1
  Scenario: A forbidden cipher cannot be selected for at-rest data
    When code tries to use AES-128, a non-AEAD mode, or an asymmetric wrap for at-rest data
    Then the crypto-policy gate blocks it

  # UC-QS-2
  Scenario: A member's data is erased by destroying its key
    Given a sealed member record and an erasure request
    When the request is processed and no legal hold applies
    Then the record's data key is destroyed and every copy under that key becomes unreadable
    And the destruction is logged with time and record id but never the key value

  # UC-QS-3
  Scenario: A token presenting alg none is rejected
    Given a sign-in token with its algorithm set to none
    When the edge verifies it
    Then it is rejected

  # UC-QS-3
  Scenario: A protected action revalidates the token server-side
    Given a session reference read from the server session store
    When a protected action runs
    Then the server revalidates the token rather than trusting the stored value
    And a valid token for the wrong member is still blocked by row-level security

  # UC-QS-5
  Scenario: A seal without algorithm id and key id is blocked
    When cryptography-constructing code seals or signs without recording an algorithm id and key id
    Then the crypto-agility gate blocks it

  # UC-QS-5
  Scenario: Data under an older algorithm id still reads after a swap
    Given data sealed under a now-inactive algorithm id
    And the active algorithm has since changed in config
    When the data is read
    Then it is decrypted correctly by its recorded algorithm id

  # UC-QS-4
  Scenario: Internal service links are not plaintext
    Given an internal edge or BFF to Supabase service link
    Then it runs over TLS 1.3
    And where the build supports it, negotiates the X25519MLKEM768 hybrid group

  # UC-QS-6
  Scenario: The deployed endpoint negotiates a quantum-safe key exchange
    Given the deployed app endpoint
    When the transit probe connects
    Then it records TLS 1.3 and a post-quantum hybrid key-exchange group
    And an HSTS header is present on the response
```
