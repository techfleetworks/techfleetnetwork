# 20261211 — Auth rebuild: the device-bound opaque session store (PR 05a)

- Status: Accepted
- Date: 2026-12-11
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Release Plan PR 05 "Session store + BFF base" (first slice, 05a); B1 + DPoP Spec; Decision Tracking D-43 (hardened C, opaque device-bound reference), D-4 (narrow Postgres role), D-29 (revocation).
- Related: 20261118-auth-data-access-bff-dpop (the decision this begins to realize), 20261106-server-side-session-revocation (the revoked-vs-cannot-verify invariant), 20261208-auth-rebuild-ports-and-adapters (the `session.port` seam this fills), 0049-session-idle-timeout-single-owner and 20261206-auth-rebuild-settings-registry (the TTL owners this consumes), 20261208-auth-cutover-flags (the `auth_session` switch).

## Context

ADR 20261118 decided a Full BFF with DPoP device-bound sessions, and said so large a change "splits into
several PRs." The first slice (**PR 05a**) builds the **session foundation** every later flow depends on:
Session refresh (PR 06), Login (PR 13), Reset (PR 16), and Sign out (PR 18) are all blocked on it. PR 04
shipped the `session.port` interface and a fail-safe stub adapter and named PR 05 the owner of the real
store `[observed: src/features/auth-rebuild/data-source/session-store.gateway.ts header, read 2026-12-11]`.

What does not exist yet: the Postgres session store itself, the opaque reference, the DPoP proof
verification, and the server endpoint that creates/verifies/revokes a session. The full BFF data/Realtime/
Storage proxy is deliberately **out of this slice** (05b/05c). The session TTLs already have an owner — the
auth-settings registry (D-72, final 2026-12-05: member idle 8 h / admin 30 min / member absolute 30 d /
admin 8 h) `[observed: src/features/auth-rebuild/domain/settings/auth-settings.registry.ts, read 2026-12-11]` —
so this slice consumes them and never declares a second timeout clock (ADR-0049 guard).

## Decision

Build the device-bound opaque session store, **inert in production** behind a new cutover flag
`auth_session` (defaults OFF; no live flow imports it — the PR 04 pattern).

1. **Store (`auth_sessions`), one owner = the auth service.** A Postgres table reached only by the server.
   The reference is a 128-bit CSPRNG value, stored as a **verifier split**: a lookup id plus a `SHA-256`
   hash of the secret, compared in **constant time**, so a read of the store cannot replay a session
   (OWASP Session Management control 4). The row also holds the bound device-key thumbprint (`jkt`), the
   idle and absolute expiry instants (computed from the registry TTLs at creation), and a `revoked_at`.
   A separate `auth_dpop_jti` table is the DPoP replay cache, rows expiring at `dpop_proof_max_age`.
2. **Reference cookie.** `__Host-` prefix, `HttpOnly`, `Secure`, `SameSite=Strict`, no `Domain`, narrow
   `Path` — the reference is never readable by page script (blocks the header-read threat T5).
3. **DPoP verification (RFC 9449), pure where it can be.** `domain/dpop/` owns the proof-claim rules
   (`htm`/`htu`/`iat`/`jti`/`nonce`/pinned-alg) and the replay and nonce decisions, returning `Result`; a
   WebCrypto adapter owns the signature + `jwk`-thumbprint check. `alg: none` and key/alg confusion are
   rejected (JWT controls 5/6).
4. **Fill the `session.port` seam.** `createSessionStoreGateway` is given real `read`/`refresh` deps backed
   by `auth_sessions`; the fail-safe is preserved structurally — a store that cannot be read maps to
   `cannot_verify`, never `revoked` (ADR 20261106); only a positive `revoked_at` reaches the sign-out
   branch.
5. **A minimal BFF session endpoint** (`supabase/functions/auth-session`): `create` (generate reference,
   bind `jkt`, insert, set the cookie, return the first `DPoP-Nonce`), `verify` (validate cookie + proof,
   return `{active}` only — no internal identity, Identity Propagation control 9), `revoke`. It composes
   `_shared` (`http`, `admin-client`, `audit`, `auth-hosts`, `client-ip`); it does **not** proxy data yet.

## Considered options

1. **Store the raw reference (rejected).** Simpler: one indexed secret column, equality lookup. Rejected
   because a read of the store (a leaked backup, an over-broad grant — see the SPK-3 grants gate) would
   then replay every live session. The verifier split makes a store read non-replayable (Session Management
   control 4). Cost of the chosen path: a hash per verify and a constant-time compare — negligible.
2. **Device-bind with the full BFF data proxy in one PR (rejected for this slice).** Rejected per ADR
   20261118: it changes how the whole app fetches data for ~767 live users and must be sequenced; the two
   `not-assessed` prototypes (key storage, Realtime scale) gate the later slices. 05a ships the testable
   session foundation; 05b/05c add the data and Realtime planes.
3. **The device-bound opaque store now, BFF data/Realtime later (chosen).** The foundation PR 06/13/16/18
   need, buildable and fully testable without the data-plane proxy, inert behind a flag.

## Consequences

**Positive.** The session foundation exists behind a flag; a store read cannot replay a session; the
revoked-vs-cannot-verify invariant is preserved by construction; later flow PRs implement against a fixed
store instead of inventing one.

**Negative / limits.**

- Two session models coexist during the strangler window: the live client policy (ADR-0049, 7 d absolute,
  `session-timeout-policy.ts`) and this inert server store (registry TTLs). This is intended; the client
  policy is superseded only at the cutover PR that ramps `auth_session`, which gets its own ADR. `[documented]`
- **P1 — the narrow Postgres role connecting via the pooler (D-4/S-secrets)** is `not-assessed` here: it
  needs provisioned secrets and a role that does not yet exist, so it is an infra prerequisite tracked with
  S-secrets, not run in this build. The store code uses the existing `getAdminClient()` seam; swapping to
  the narrow role is a deploy-time credential change, not a code change to this logic. `[not-assessed → observed when the role is provisioned and an edge function connects as it]`
- **P2 — non-extractable `ECDSA P-256` key in IndexedDB across the support matrix (D-43/B4)** is now
  **`observed` (2026-12-13)**: the `prototypes/dpop-key-storage/` Playwright spike passed on Chromium,
  Firefox, WebKit, and Pixel 7 / iPhone 14 emulation (`all_ok: true`); recorded in ADR 20261118's ledger.
  This unblocks the 05a-ii WebCrypto device-key work. `[observed: node prototypes/dpop-key-storage/run-spike.mjs, exit 0, 2026-12-13]`

## Delivery (two slices)

The design above is realized in two steps so the security POLICY is proven before the crypto/I/O is wired:

- **05a-i (the contract — this PR):** the session + DPoP domain, the `verifySession` service command, the
  `auth_sessions`/`auth_dpop_jti` migration + pgTAP, the `__Host-` cookie builder, and the executable BDD.
  Fully tested and inert.
- **05a-ii (the realization — follow-on):** the edge `auth-session` endpoint (create/verify/revoke), the
  WebCrypto DPoP-verify + SHA-256 adapter (a Deno parity mirror of the domain claim rules, kept in lockstep
  by a parity test, since edge functions are isolated — ADR 20261207), the Supabase store queries, the
  client device-key generation + proof signing, and wiring the client `session.port` reader to the BFF.

## Confirmation

Executable now, in the blocking `bdd` job: the four session-binding `@security` scenarios (device-key
mismatch → `dpop_key_mismatch`; replayed proof refused; absent/stale nonce refused; reference delivered only
as an `HttpOnly` `__Host-` cookie), plus the verify happy path and the fail-safe outline (`cannot_verify`
and expiry never sign out; only a positive revocation does). Unit (vitest): the constant-time compare, the
TTL-from-registry math, and every DPoP claim refusal. The migration is expand-only with RLS deny-all and no
change to existing user tables, proven by `supabase/tests/auth_sessions_test.sql` (pgTAP) and the
expand/contract + arch gates. The edge endpoint's WebCrypto signature/thumbprint path and its parity with
the domain rules are proven at the unit layer when 05a-ii lands.
