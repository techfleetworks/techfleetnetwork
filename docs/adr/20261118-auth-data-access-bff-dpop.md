# 20261118 — Data access and session binding: a BFF proxy with DPoP device-bound sessions

- Status: Accepted
- Date: 2026-11-18
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — "B1 + DPoP Spec — Data Access and Session Binding (Full BFF)" and the matching Notion ADR 20261118; Decision Tracking D-43 (hardened C, no browser token), D-4 (narrow Postgres role), D-29 (revocation + possibly-stolen flag); blocker B1; spike S-dpop.
- Related: 20261106-server-side-session-revocation (the revoked-vs-cannot-verify invariant this builds on), 0049-session-idle-timeout-single-owner (the live client idle policy this will supersede at cutover), 0054-app-owned-session-token-refresh, 20261208-auth-rebuild-ports-and-adapters (the `session.port` seam), 20261211-auth-rebuild-session-store (the PR-05a build that begins realizing this ADR).

> This file ports the owed Notion ADR into the repo so the decision lives with the code. The full
> mechanics, OWASP threat model, DPoP proof rules, the seven `@security` scenarios, the registry values,
> and the evidence ledger live in the Notion **B1 + DPoP Spec**; this ADR records the decision and why,
> and must stay in sync with that page. The companion sessions ADR it supersedes an open item of
> (`20261108-auth-sessions-hardened-c`) is currently Notion-only; the repo anchor for its one load-bearing
> invariant (a transient inability to verify is never a revoked session) is
> `20261106-server-side-session-revocation`.

## Context

D-43 decided **hardened C**: the browser holds no access or refresh token, only an opaque, device-bound
session reference. That left one thing open (sessions-ADR item 7, the **B1** data-access gap): the app's
~334 row-level-security rules, Realtime, and Storage read the member's identity from the token the browser
sends today. With no browser token, data reads and writes, Realtime subscriptions, and Storage access need
another way to carry that identity. Separately, the **S-dpop** spike asked whether to device-bind the
reference so a stolen reference cannot be replayed from another device.

These are one problem: **how a request proves who it is from with no token in the browser.** The surface was
threat-modeled with the OWASP flow (Identity Propagation Patterns, Session Management, JSON Web Token,
WebSocket Security); eight threats were ranked, one **critical**: a data-plane credential handed to the
browser that is over-scoped becomes a skeleton key. The deciding fact: DPoP only protects requests that
cross a boundary **we** control and that checks the proof, and Supabase PostgREST, Realtime, and Storage do
not verify DPoP proofs. So _where the data flows_ decides whether device-binding is worth anything.
`[documented: OWASP Identity Propagation, Session Management, JWT, WebSocket Security cheat sheets]`

## Decision

A **Full BFF (backend-for-frontend) proxy with DPoP device-bound sessions.** The browser holds no token and
no data-plane credential, only:

1. an **opaque session reference** in an `HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-` cookie (no
   `Domain`, a narrow `Path`); and
2. a **non-extractable device key** (WebCrypto `ECDSA P-256`, `extractable: false`, in IndexedDB) that signs
   a **DPoP proof** (RFC 9449) on each request.

Every data read and write, every Realtime subscription, and every Storage access goes through our auth/BFF
service on Supabase Edge Functions. The BFF validates the reference and the proof (the proof's `jwk`
thumbprint must equal the session's bound `jkt`), **authorizes the specific action and resource itself** (a
valid proof is not permission), then reaches Supabase with the **server-held narrow Postgres role (D-4)**.
No call goes directly browser-to-Supabase. The ~334 RLS rules keep working because identity reaches the
database from the server, not from a browser token.

## Considered options

1. **(a) Minted scoped data token (rejected).** The auth service mints a short-lived, audience-scoped token
   the browser sends to Supabase directly. Rejected because it leaves a **non-device-bound bearer credential
   on the largest surface** (data, Realtime, Storage), which DPoP cannot protect — defeating the "no token
   in the browser plus device binding" goal (threats T2, T3, T8).
2. **(b) Full BFF proxy with DPoP (chosen).** The only design where "no browser token plus device binding"
   holds end to end: no data-plane credential ever reaches the client, and DPoP covers every call because
   every call crosses our boundary.
3. **(c) Hybrid (rejected for this release).** Proxy sensitive and Realtime paths; mint scoped tokens for
   low-sensitivity reads. Rejected because the minted-token paths keep the bearer-replay risk, and the rule
   for which path is which is a standing source of mistakes. Kept on record as the fallback if the BFF
   proves too costly.

## Consequences

**Positive.** No data-plane credential ever reaches the client, so there is no skeleton key to steal or
over-scope; DPoP device-binding covers the whole surface; the reference lives in an `HttpOnly` cookie, out
of reach of page script; Realtime is origin-checked and authorized per message at our boundary; internal
identity never leaves the server.

**Negative and honest limits (`observed` from the threat model; two items `not-assessed`, owed a build-time
prototype).**

- The BFF is a real new surface: added latency and a Realtime-proxy scaling cost — an SRE and
  release-safety cost (caps, backpressure, timeouts, instant rollback). `[inferred]`
- It changes how the **whole app** fetches data, not just auth, so it must be sequenced and **splits into
  several PRs** (05a session store + DPoP binding; 05b data proxy; 05c Realtime + Storage). `[documented: Release Plan PR 05]`
- It does **not** stop active same-page XSS: an attacker on the page can drive the BFF and sign proofs while
  the member is present. It must be paired with strict CSP, Trusted Types, no `innerHTML`, captcha, and
  anomaly detection. `[documented: RFC 9449 §11; OWASP XSS/CSP cheat sheets]`
- **Non-extractable key storage across the support matrix** (`CryptoKey` in IndexedDB on Firefox, Safari,
  mobile) is **`observed` (P2, 2026-12-13)**: the `prototypes/dpop-key-storage/` spike generated an ECDSA
  P-256 key with `extractable:false`, stored it in IndexedDB, re-read it through a fresh DB handle, and
  signed + verified a DPoP-shaped payload on **Chromium, Firefox, WebKit** (desktop) and **Pixel 7 /
  iPhone 14** (mobile emulation) — `all_ok: true`. On every engine the private key refused `exportKey`
  (pkcs8 and jwk) while the public key still exported as JWK (so the proof `jwk` header and the `jkt`
  thumbprint are derivable). No fallback was needed. `[observed: node prototypes/dpop-key-storage/run-spike.mjs, exit 0, prototypes/dpop-key-storage/result.json, 2026-12-13; limitation: emulated engines, not physical devices or Safari private-mode/ITP eviction — recorded fallback is in-memory tab-scoped key + re-enroll]`
- **BFF/Realtime scale** is `not-assessed` — a build-time load test confirms it (owed with PR 05c).

## Confirmation

Each control is held by an executable `@security` scenario (the seven in the B1 + DPoP Spec), wired into the
blocking `bdd` job as its PR lands: the bound-key check, DPoP replay refusal, DPoP nonce freshness, the
`HttpOnly` reference, the Realtime origin allow-list, Realtime close-on-revoke, and the no-direct-to-Supabase
guarantee. PR 05a lands the four session-binding scenarios; 05b/05c land the data and Realtime scenarios.

**Evidence ledger (build-time prototypes).**

- **P2 — non-extractable device key across the support matrix: `observed` PASS (2026-12-13).** See the
  key-storage consequence above and `prototypes/dpop-key-storage/`. This upgrades the key-storage item and
  unblocks the WebCrypto device-key work in the session-store slice (05a-ii).
- **P1 — the narrow Postgres role connecting through the pooler (D-4 / S-secrets): still `not-assessed`,
  blocked on provisioning.** The narrow role and its Vault-scoped credential do not exist on the project
  yet (D-4 records the build-time pooler check as "owed"; no narrow-role client exists in
  `supabase/functions/_shared`, which reads the full `SUPABASE_SERVICE_ROLE_KEY`). Running P1 needs infra to
  provision the role + Vault secret on prod — an owner/infra action, not a code change. It gates **05b** (the
  data proxy), **not** 05a-ii: the session endpoint composes the existing `getAdminClient()` seam, and
  swapping to the narrow role is a deploy-time credential change (see ADR 20261211). `[not-assessed → observed when the role is provisioned and a throwaway edge function connects as it, does a scoped write, and is refused an out-of-scope table]`
- **BFF/Realtime scale: `not-assessed`,** owed a load test with PR 05c.
