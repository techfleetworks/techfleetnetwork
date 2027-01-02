# Quantum-safe cryptography posture for the auth rebuild (crypto-agility, AES-256-GCM at rest, ES256 tokens, transit verify)

- Status: accepted
- Date: 2027-01-01
- Deciders: auth-rebuild (mdenner1234)
- Feature: NFR "Keep the auth rebuild's cryptography quantum-safe and swappable"
- Extends: 20261108-auth-sessions-hardened-c (the device-bound server session store and DPoP keys),
  20270101-auth-rebuild-data-proxy-endpoint (the BFF/edge data path and JWT posture)
- Replicates: the Mission Scout "Post-Quantum Cryptography Readiness" decision set (four routes + the
  transit-verify item), adapted to this repo's Vercel + Supabase + edge-function stack

## Context and problem statement

A cryptographically relevant quantum computer breaks the two halves of cryptography very differently,
and that difference decides where the urgent work is.

- **Shor's algorithm breaks asymmetric cryptography outright** — RSA, elliptic curve, and
  Diffie-Hellman key exchange all fall. This is the real quantum threat.
- **Grover's algorithm only weakens symmetric cryptography by a square root**, halving the effective
  key strength. AES-256 drops to ~128-bit strength, which is still out of reach. NIST: "it is quite
  likely that Grover's algorithm will provide little or no advantage in attacking AES," and "both AES
  192 and AES 256 will still be safe for a very long time" ([NIST PQC FAQ], documented).

So "make the auth rebuild quantum-safe with AES-256" targets the wrong thing: AES-256 is already
quantum-resistant, and the urgent work is the **asymmetric** cryptography — the GoTrue JWT signatures,
the DPoP device keys, and the TLS key exchange — plus building **crypto-agility** so any algorithm can
be swapped. NIST IR 8547 frames the whole transition as moving "to post-quantum digital signature
algorithms and key-establishment schemes," and names **"harvest now, decrypt later" (HNDL)** as what
"underscores the necessity of acting immediately" (NIST IR 8547, observed by text extraction).

This ADR records the decided posture. It is **documentation, not built code**: no crypto module or CI
gate ships in this change. The six tasks it authorizes are Backlog items (see
`docs/auth-rebuild/quantum-safe-cryptography-requirements.md`), and the drift-prevention gates are a
later, separately-reviewed PR so this session never collides with the session coding the auth flows.

## Decision drivers

- The transition targets **asymmetric** cryptography (signatures, key establishment), not the cipher.
- **Crypto-agility is the spine**: tag every ciphertext and token with an algorithm id and key id so a
  swap is a config change, not a rewrite (NIST IR 8547 requires it).
- **HNDL** is the clock for confidentiality: long-lived data and captured sessions must not rely on a
  harvestable asymmetric key.
- Nothing live: the auth rebuild is behind its flags; this ADR changes no runtime behavior.
- Reuse what the hosts already give us (Supabase AES-256 at rest, Vercel/Supabase hybrid TLS) and
  **verify** it rather than rebuild it.

## Considered options

1. **AES-256 everywhere, framed as "uncrackable" (rejected).** AES-256 is already quantum-resistant, so
   encrypting more things with it does not address the quantum threat, which is asymmetric. It would
   give false assurance while leaving the JWT/DPoP/TLS asymmetric surface unaddressed. No honest
   "impossible to crack" claim is achievable.
2. **Full post-quantum migration now (rejected).** Replace every public-key algorithm with NIST PQC
   (ML-KEM / ML-DSA) immediately. Blocked upstream: GoTrue JWT signing, browser WebCrypto, and TLS
   libraries do not yet expose PQ signatures we can adopt unilaterally; it would be mostly aspirational.
3. **Post-quantum readiness + crypto-agility (chosen).** Inventory every algorithm, make them swappable
   (algorithm id + key id on everything), use AES-256-GCM for at-rest with a **symmetric** key wrap (no
   harvestable asymmetric key at rest), harden the ES256 tokens and record the ML-DSA migration horizon,
   treat the DPoP device keys the same way, and **verify** the already-hybrid transit. Honest,
   achievable, auditable, and drift-proofable by later gates.

Per-route alternatives considered and rejected: **ChaCha20-Poly1305** for the at-rest cipher (equally
quantum-safe but slower on the AES-accelerated server CPUs this runs on — kept as the structurally
different bench fallback, RFC 8439); **HS256** for the tokens (symmetric, no asymmetric key, but
Supabase flags it "Not recommended for production" and a shared-secret JWT has "almost no benefit"
[Supabase JWT Signing Keys], observed); **ML-KEM key-wrapping** for at-rest (unnecessary — a symmetric
KEK has no harvestable asymmetric key at all).

## Decision outcome

Chosen: **option 3**, recorded as four routes plus a transit-verify item, each mapped to a Backlog task.

- **Route A — data at rest.** Seal sensitive auth data (session-store secrets, stored tokens, DPoP
  private-key material at rest, any provider secrets) with **AES-256-GCM**; wrap each data key with a
  **symmetric** AES-256 key-encryption key in the managed key store. No RSA/ECC in the envelope, so
  there is no asymmetric key to harvest now and open later. Every ciphertext carries an algorithm id and
  key id. Library/key-store-generated 96-bit nonces, never hand-rolled; rekey before AES-GCM usage
  limits (the key-nonce reuse limit is 1, draft-irtf-cfrg-aead-limits-13, observed).
- **Route B — internal service transport.** The edge/BFF ↔ Supabase and any internal service hop runs
  over TLS 1.3; where a build negotiates it, prefer the post-quantum hybrid group (X25519MLKEM768). No
  plaintext internal links. (This repo has no self-hosted VPS; Route B is the auth stack's internal hop
  equivalent of the Mission Scout scan-server route.)
- **Route C — sign-in tokens and device keys.** Sign GoTrue JWTs with **ES256** (private key stays in
  Supabase; the edge verifies with the public key). Pin the allowed algorithm, reject `alg:none` and
  downgrades (blocks the RS256→HS256 confusion attack), validate issuer/audience/expiry/not-before on
  every request, carry a key id and rotate, put no sensitive data in the token, and keep RLS as the
  deepest backstop. The **DPoP device keys** (ECDSA P-256, from hardened-C) are asymmetric and
  Shor-breakable, but a DPoP proof and a token signature are **not HNDL risks** — they have value only
  in real time — so both ride the ES256→**ML-DSA** migration horizon (NIST disallows quantum-vulnerable
  public-key after 2035), made a config change by crypto-agility.
- **Route D — crypto-agility.** Tag every ciphertext, token, and DPoP proof with its algorithm id and
  key id; keep one registry of algorithms in use and the active one; decryption/verification dispatches
  on the recorded id so algorithms coexist during a migration. This is the spine that makes A–C and the
  transit item survivable.
- **Transit — already hybrid, verify don't build.** Browser → Vercel → Supabase already negotiates the
  hybrid X25519MLKEM768 key exchange over TLS 1.3 by default for modern clients (vendor-documented). The
  work is a probe against the deployed endpoint to move this from `documented` to `observed`, plus
  confirming HSTS.

### Honest current state (load-bearing)

The routes are decided and sourced, but **no crypto code or gate exists in this repo yet**, so every
route is `documented`, not `proven`. The symmetric-KEK "no harvestable asymmetric key at rest" claim in
particular cannot get a receipt by citation — it is a claim about code not yet written. It reaches
`observed` when the code exists and `proven` when a drift gate enforces it. Those gates
(no-asymmetric-keywrap, cipher-policy, nonce-discipline, crypto-agility tagging, jwt-hardening, and the
transit probe — each with its own discriminating test per `verifiable-quality-gates`) are the next step,
deferred to a separate PR after a file carve-out with the auth-flow coding session, so the two never
touch the same files or ADR numbers.

## Consequences

- Positive: the auth rebuild gets an honest, sourced quantum-safe posture that targets the real
  (asymmetric) threat, reuses the hosts' AES-256 + hybrid TLS, and is swappable by construction.
- Positive: HNDL is addressed where it matters (at rest: symmetric wrap; transit: hybrid key exchange),
  and the non-urgent signature migration (ES256/DPoP → ML-DSA) has a recorded horizon, not a scramble.
- Negative / limitation: this is **documentation only** — nothing is built, nothing is enforced, nothing
  is live. The drift gates, the executable `@security` scenarios, and the deployed-endpoint transit
  probe are deferred owner/coding-gated work. "Quantum-safe" here means _ready and swappable_, never
  "impossible to crack."

## Verification

- `observed`: the six routes/tasks, their acceptance criteria, and the sourced hardening rules are
  captured in `docs/auth-rebuild/quantum-safe-cryptography-readiness.md` and
  `docs/auth-rebuild/quantum-safe-cryptography-requirements.md` (this change set).
- `observed`: `npm run check:architecture` → expected PASS (docs-only change; no code files scanned).
- `documented`: AES-256 quantum resistance, hybrid TLS by default, and ES256 over HS256 are vendor/NIST
  sourced (see the readiness doc's Sources section); they reach `observed` only when a probe/gate runs.
- `not-assessed`: no crypto module, no CI gate, and no deployed-endpoint transit probe exist yet; the
  symmetric-KEK, nonce-discipline, agility-tagging, and alg-pinning claims are unproven until the
  deferred gate PR lands. That PR is the measurement that upgrades them.

[NIST PQC FAQ]: https://csrc.nist.gov/projects/post-quantum-cryptography/faqs
[Supabase JWT Signing Keys]: https://supabase.com/docs/guides/auth/signing-keys
