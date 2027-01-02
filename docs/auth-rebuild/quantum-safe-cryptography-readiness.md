# Auth Rebuild — Post-Quantum Cryptography Readiness

## What this document is

This is the agreed plan for making the Tech Fleet auth rebuild safe against quantum attack, and the spec
the code and CI gates will implement. It records the routes the team decided, the hardening rules behind
them with reputable sources, the Architecture Decision Record that states the decision
(`docs/adr/20270101-auth-rebuild-quantum-safe-posture.md`), and the CI gates that make each decision
impossible to drift. Every claim carries an evidence state and a source you can re-run. Nothing here is
called proven until a gate in the repository enforces it.

This replicates the Mission Scout "Post-Quantum Cryptography Readiness" decision set, adapted to this
repo's stack: Vercel + Supabase, edge functions, the hardened-C server session store, the BFF data
proxy, GoTrue JWTs, and DPoP device keys. There is no self-hosted VPS here, so the Mission Scout
scan-server route becomes the auth stack's internal edge/BFF ↔ Supabase transport.

A note on status. The decisions are made and sourced, but no encryption code or gate exists yet in the
repository, and the auth rebuild is behind its flags (nothing live). So these decisions are
**documented, not proven**. The section on gates is how each becomes proven. The repository gate work is
held until a file carve-out with the auth-flow coding session, so the two sessions never touch the same
files or ADR numbers.

## The one rule that governs all of it

A quantum computer breaks the two halves of cryptography very differently, and this difference decides
where the urgent work is.

**Shor's algorithm breaks asymmetric cryptography outright.** RSA, elliptic curve, and Diffie-Hellman
key exchange all fall. This is the real quantum threat — and in this stack that means the GoTrue JWT
signatures, the DPoP device keys (ECDSA P-256), and the TLS key exchange.

**Grover's algorithm only weakens symmetric cryptography by a square root,** which halves the effective
key strength. AES-256 drops to about 128-bit strength, still out of reach. NIST states this directly:
"it is quite likely that Grover's algorithm will provide little or no advantage in attacking AES," and
"both AES 192 and AES 256 will still be safe for a very long time" ([NIST PQC FAQ], documented).

So the urgent work is replacing or protecting **asymmetric** cryptography, not the cipher. NIST IR 8547
frames the whole transition as moving "to post-quantum digital signature algorithms and key-establishment
schemes," and names "harvest now, decrypt later (HNDL)" as what "underscores the necessity of acting
immediately" (NIST IR 8547, 2026, observed by text extraction).

## The decided routes

### Route A — data at rest

Encrypt sensitive auth data (session-store secrets, stored refresh/session references, DPoP private-key
material at rest, any provider secrets) with **AES-256-GCM**, and wrap each data key with a **symmetric**
AES-256 key-encrypting key held in a managed key store. No RSA or elliptic curve anywhere in the
envelope, so there is no asymmetric key for a harvester to grab now and open later. Each ciphertext
carries an algorithm id and a key id so the algorithm can be swapped.

Why AES-256-GCM over ChaCha20-Poly1305: both are equally quantum-safe 256-bit symmetric AEADs;
AES-256-GCM is FIPS-approved, the TLS default, and fastest on the AES-accelerated server CPUs this runs
on. ChaCha20 wins only without that acceleration (RFC 8439), which is not this environment.
ChaCha20-Poly1305 stays on the bench as the structurally different fallback.

The rules that come with AES-GCM: the 96-bit nonce must never repeat under the same key (reuse leaks the
XOR of plaintexts and lets an attacker recover the GHASH subkey and forge tags). Let the library or key
store generate the nonce, never hand-roll it. Rotate the data key before GCM's usage limits. If nonce
management becomes a worry at volume, use AES-GCM-SIV (misuse-resistant).

### Route B — internal service transport

The edge/BFF ↔ Supabase hop and any internal service link run over TLS (Supabase terminates TLS 1.3).
No internal link is plaintext; same-host dependencies are not exposed beyond their boundary. Where a
build negotiates it, prefer the post-quantum hybrid group (X25519MLKEM768). This repo has no self-hosted
VPS, Firecrawl, or Redis, so this route is thinner than Mission Scout's scan-server route — it is the
auth stack's internal-hop equivalent, enforced by configuration and an operational probe, not a unit
gate.

### Route C — sign-in tokens and device keys

Sign GoTrue JWTs with **ES256**, the asymmetric elliptic-curve algorithm Supabase recommends. The
private key stays in Supabase, the edge verifies with a public key, and a leaked verify key cannot forge
a token. Migrate to the post-quantum signature standard **ML-DSA** when available, which crypto-agility
makes a configuration change.

Why not HS256 HMAC: it is symmetric and adds no asymmetric key, which is appealing, but Supabase flags
it hard — "No longer recommended… Not recommended for production applications," with "almost no benefit
from using a JWT signed with a shared secret" ([Supabase JWT Signing Keys], observed). ES256 is elliptic
curve, which Shor breaks, but a signature is **not** an HNDL risk: a forged signature has value only in
real time, and by the time a quantum computer could forge one, ML-DSA and PQ certificates will be in
place. So HS256's present-day shared-secret weakness outweighs ES256's non-urgent future risk.

The **DPoP device keys** (ECDSA P-256, from the hardened-C session binding) are the same shape: asymmetric
and Shor-breakable, but a DPoP proof is real-time-only, so it is not HNDL and rides the same ES256 →
ML-DSA horizon.

Defense in depth for the token: the signature is one layer. Use a short access-token lifetime with
rotated refresh tokens; validate issuer, audience, expiry, and not-before on every request; pin the
expected algorithm and reject `alg:none` (also blocks the RS256→HS256 confusion attack); keep the signing
key in the managed key store and rotate it; put no sensitive data in the token (it is signed, not
encrypted). The deepest layer is row-level security, so even a forged or leaked token cannot cross a
tenant or member boundary.

### Route D — crypto-agility

This is the spine that makes every other route survivable. Tag every ciphertext, token, and DPoP proof
with the algorithm id and key id that produced it. Keep a living inventory of where cryptography is used.
Watch provider post-quantum status. NIST requires this: the transition "requires building long-term
cryptographic agility into organizational infrastructure" (NIST IR 8547, observed). Crypto-agility turns
"move off AES" or "move to ML-DSA" into a configuration change rather than a rewrite, and is the real
answer to "what if an algorithm falls tomorrow."

### Transit — already handled, verify don't build

The browser → Vercel → Supabase path already negotiates the hybrid X25519MLKEM768 key exchange by
default for modern clients, so a harvested session cannot be decrypted later. This is provider behavior,
confirmed in Vercel's and Supabase's own statements. The work is not to build it but to **verify** it:
probe the live endpoint once deployed to confirm the hybrid group is actually negotiated. That moves
transit from `documented` to `observed`.

## Hardening rules, with sources

These rules go into the ADR and, where checkable, into a gate.

- **Crypto-agility is the core practice.** The transition "requires building long-term cryptographic
  agility into organizational infrastructure" (NIST IR 8547, 2026, observed).
- **The transition targets asymmetric cryptography, not the cipher.** It moves "to post-quantum digital
  signature algorithms and key-establishment schemes," driven by "harvest now, decrypt later" (NIST IR
  8547, observed).
- **There is a clock.** NIST will "deprecate quantum-vulnerable public-key cryptography after 2030 and
  disallow its use under NIST standards and guidelines after 2035" (NIST IR 8547, observed). So the
  ES256/DPoP → ML-DSA migration and the certificate watch have a real horizon.
- **AEAD keys have usage limits; rekey before them.** For AES-GCM the safe reuse count for a single
  key-nonce pair "is 1" (IETF draft-irtf-cfrg-aead-limits-13, September 2026, observed; an IRTF
  Internet-Draft, not a final standard).
- **Use unique IVs, generated by the library.** "Let the library generate IVs" (OWASP Cryptographic
  Storage Cheat Sheet, documented).
- **Use AES-256, not AES-128.** AES-256 carries the margin and is the approved symmetric choice through
  the transition (NIST PQC FAQ and OWASP Post-Quantum Cryptography Cheat Sheet, documented).
- **There is a vetted non-AES bench.** ChaCha20-Poly1305 (RFC 8439) is the realistic first fallback, and
  NIST keeps Ascon (NIST SP 800-232, August 2025). Both share AES-256's quantum posture, so the value is
  structural diversity, not more quantum safety.

## What becomes an ADR

`docs/adr/20270101-auth-rebuild-quantum-safe-posture.md` records the routes above with their options and
consequences, the alternatives considered (ChaCha20 for the cipher, HS256 for the token, ML-KEM wrapping
for at-rest), the consequences accepted, and the sources in this document.

## What becomes a CI gate, so each decision cannot drift

Today the decisions are documented but not enforced — a future commit could wrap a key with RSA or drop
to AES-128 and nothing would stop it. Each gate below changes that and ships with its own discriminating
test: neutralize the gate and its test must fail, proving it detects rather than passing vacuously.

| Decision                                            | Gate                                           | What it forbids or requires                                                 | Discriminating test                                         |
| --------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Symmetric key-wrapping, no asymmetric at rest       | `no-asymmetric-keywrap`                        | no RSA/ECC/public-key API in the key-wrap and at-rest path                  | plant an RSA wrap → gate must fail                          |
| AES-256-GCM, AEAD only, no AES-128                  | `cipher-policy` lint                           | require AES-256-GCM or AES-GCM-SIV; forbid non-AEAD modes and 128-bit keys  | plant AES-128-CBC → gate must fail                          |
| Nonce uniqueness, rekey before GCM limits           | `nonce-discipline` lint + `@security` scenario | forbid hand-rolled nonces; require library/key-store nonces                 | plant a fixed nonce → gate must fail                        |
| Crypto-agility: algorithm id + key id on everything | `crypto-agility` schema test                   | every envelope, token, and DPoP proof carries an algorithm id + key id      | remove the key id → gate must fail                          |
| JWT hardening: ES256, alg pinning, claim validation | `jwt-hardening` lint + `@security` scenario    | reject `alg:none`, pin the algorithm, require issuer/audience/expiry checks | plant `alg:none` acceptance → gate must fail                |
| Transit hybrid key exchange                         | post-deploy probe                              | the live endpoint negotiates X25519MLKEM768                                 | point the probe at a classical-only endpoint → it must fail |

The `jwt-hardening` rule **extends** the rebuild's existing edge JWT verification rather than adding a
second one, which is why the carve-out with the auth-flow coding session matters.

## Honest current state

The routes are decided and sourced. None is drift-proof yet, because no gate exists, and nothing is
live. The symmetric-KEK claim in particular cannot be given a receipt by citation, because it is a claim
about code that is not written; it reaches `observed` when the code exists and `proven` when the drift
gate enforces it. That gate work is the next step, starting once the coding session confirms the file
carve-out.

## Sources

- NIST, Post-Quantum Cryptography FAQs (<https://csrc.nist.gov/projects/post-quantum-cryptography/faqs>):
  AES-256 remains quantum-safe, Grover gives little advantage. documented.
- NIST IR 8547, Transition to Post-Quantum Cryptography Standards (2026): crypto-agility required,
  deprecate after 2030 and disallow after 2035, transition targets signatures and key establishment,
  harvest now decrypt later. observed.
- IETF draft-irtf-cfrg-aead-limits-13, Usage Limits on AEAD Algorithms (3 September 2026): AEAD usage
  limits, rekeying, AES-GCM key-nonce reuse limit of 1. observed. An IRTF Internet-Draft, not a final
  standard.
- OWASP Cryptographic Storage Cheat Sheet: AES-256-GCM, library-generated IVs, DEK/KEK envelope,
  ML-KEM for key establishment. documented.
- OWASP Post-Quantum Cryptography Cheat Sheet: prefer AES-256 for margin. documented.
- RFC 8439, ChaCha20 and Poly1305 for IETF Protocols: the non-AES AEAD alternative, faster in
  software-only. documented.
- NIST SP 800-232, Ascon-Based Lightweight Cryptography Standards (13 August 2025): NIST's non-AES
  authenticated cipher. documented.
- Supabase, JWT Signing Keys (<https://supabase.com/docs/guides/auth/signing-keys>): HS256 not
  recommended for production, ES256 recommended. observed.
- Supabase, Post-quantum cryptography and your Supabase project: AES-256 at rest, hybrid X25519MLKEM768
  in transit. documented.
- Vercel, response to the NSA guidance on post-quantum cryptography: hybrid key exchange on incoming and
  outgoing TLS. documented.

[NIST PQC FAQ]: https://csrc.nist.gov/projects/post-quantum-cryptography/faqs
[Supabase JWT Signing Keys]: https://supabase.com/docs/guides/auth/signing-keys
