# 20261213 — Auth rebuild: the BFF session endpoint + DPoP nonce realization (PR 05a-ii)

- Status: Accepted
- Date: 2026-12-13
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Release Plan PR 05 "Session store + BFF base", slice 05a-ii (the realization of 05a-i); B1 + DPoP Spec; Decision Tracking D-43 (hardened C, opaque device-bound reference), D-4 (narrow role, deploy-time), D-23/D-72 (session TTLs), D-44 (create authorization).
- Related: 20261211-auth-rebuild-session-store (the contract this realizes), 20261118-auth-data-access-bff-dpop (the parent decision), 20261106-server-side-session-revocation (revoked-vs-cannot-verify), 20261207-deno-functions-isolated (why the edge mirrors), 20261208-auth-cutover-flags (the `auth_session` switch), 0026-expand-contract-migrations.

## Context

05a-i shipped the session + DPoP **contract** (the `verifySession` command, the domain claim rules, the
`auth_sessions`/`auth_dpop_jti` migration + pgTAP, the `__Host-` cookie builder, the executable
`@security` BDD) `[observed: docs/adr/20261211-auth-rebuild-session-store.md, read 2026-12-13]`. It left
the **realization** for 05a-ii: the edge `auth-session` endpoint, the WebCrypto DPoP adapter, the Supabase
store queries, the client device-key, and the server nonce handshake (RFC 9449 §8).

Two things in the contract were placeholders with no caller yet, so building the endpoint forced a decision
on each:

1. **The server nonce had no storage and no resolution path.** `validateDpopClaims` takes an `expectedNonce`,
   but nothing resolved it. The server must read the nonce it last issued to compare the presented one, and
   RFC 9449 §8 gives a nonce a _lifetime_ — so "what counts as the expected nonce" is real policy, not a
   passed-in value.
2. **`create` had no authorization model** beyond "mint-for-self."

Build-time prototype **P2** (non-extractable `ECDSA P-256` key in IndexedDB across the support matrix) is
`observed` (passed Chromium/Firefox/WebKit + Pixel 7 / iPhone 14), so the client device-key half is
unblocked `[observed: node prototypes/dpop-key-storage/run-spike.mjs, exit 0, 2026-12-13]`.

## Decision

Build `supabase/functions/auth-session` (POST, `verify_jwt = false` — the BFF does its own reference + proof
auth), **inert behind the `auth_session` cutover flag** (OFF today; the handler returns 404 and touches
nothing until the flag flips).

1. **Server nonce = per-session state on the owning row.** Expand-only migration
   `20261213120000_auth_sessions_dpop_nonce.sql` adds two nullable columns `last_nonce` / `last_nonce_at` to
   `auth_sessions` (the 1:1 owner of the fact), no backfill, service-role-only, RLS deny-all unchanged. A
   stateless HMAC nonce was rejected (it would change the shipped `validateDpopClaims` exact-match contract);
   a separate table was rejected (it splits 1:1 state for no benefit).
2. **Nonce freshness resolves INSIDE the verify command, from the single row it already reads.** New pure
   `nonceIfFresh(lastNonce, lastNonceAtMs, now, nonceLifetimeMs)` (domain `dpop-proof.ts` + its edge mirror,
   parity-proven) returns the stored nonce only if within its lifetime, else `null` → with `requireNonce`
   the claim check refuses `dpop_nonce_required` and the server re-issues. `VerifySessionInput.expectedNonce`
   is **removed**; `requireNonce` stays. `validateDpopClaims` (the pure rule) is **unchanged**.
3. **One hot-row write per verify.** On a successful verify the orchestration folds the idle advance and the
   nonce rotation into **one** best-effort `auth_sessions` UPDATE (`writeSessionState`). The command performs
   **no** `auth_sessions` write — it returns the advanced idle deadline for that single write. The write is
   best-effort and swallows its own DB error, so it can never turn an already-valid verify into a failure
   (the old `touchIdle` fail-safe, now covering the nonce too).
4. **Issuance is the orchestration's.** `index.ts` owns `generateNonce` + the row write + the `DPoP-Nonce`
   response header, on both paths: success (rotate for the next request) and `dpop_nonce_required` (issue the
   first nonce for the retry; a nonce-only write, no idle advance).
5. **`create` = mint-for-self (D-44), as an extracted tested kernel.** The mint decision is
   **`decideCreateEdge`** (`session-verify.ts`), a pure kernel that takes `userId` as a typed input — the
   handler passes the verified GoTrue JWT subject (`requireAuthenticatedRequest`), and the kernel has no
   access to a request body, so the subject **structurally cannot** come from caller-controlled input. The
   create DPoP proof binds the device key (`bound_jkt` = the proof's computed `jkt`, self-bind,
   `requireNonce = false`); the proof's `jti` is replay-guarded **before any mint**, failing CLOSED (store
   unavailable → `cannot_verify`, never a mint). The handler then does only I/O (crypto, insert, `__Host-`
   cookie, first nonce in the insert); audience from `has_role`, which **fails closed to 503 on an RPC error**
   (never a silent admin→member down-tier — judge-arch F1). (The extraction + its `@security`
   `create-policy.test.ts` resolve judge-arch F2: the mint path's coverage now matches verify's.)
6. **Fail-safe HTTP mapping (ADR 20261106).** 200 active; 503 `cannot_verify` (hold/retry); 401 terminal only
   for a positive revocation / expiry / unknown reference (clears the cookie); every DPoP proof failure is a
   retryable 4xx (the client re-handshakes the nonce or re-creates its device key) — never a forced sign-out.

## Considered options (the nonce-resolution boundary)

1. **Resolve `expectedNonce` inside the verify command, from the row it already reads (chosen).** One row
   read; nonce-freshness policy lives in one layer with `validateDpopClaims`; the four `@security` scenarios
   keep identical behaviour (only the nonce-required scenario's _setup_ changes from passing
   `expectedNonce: null` to storing a session with no/stale nonce). Changing the just-built command contract
   is safe: nothing is pushed or cut over, so it is the smallest true change, not a breaking one.
2. **Keep the command contract frozen; pre-read the row in the orchestration to resolve the nonce, then pass
   it in (rejected).** The command then re-reads the same row → **two reads per verify**, and the nonce
   policy is split across the orchestration and the command. Exactly the data-read duplication the
   architecture gate should flag. Rejected by the owner (2026-12-13).
3. **Two writes on success — the command keeps `touchIdle`, the orchestration writes the nonce (rejected).**
   Two `auth_sessions` writes per verify, doubling the write-amplification watch-item. Folded into one
   UPDATE instead (owner refinement, 2026-12-13).

## Pattern-selector record

- **Opaque reference / verifier-split token** (not a self-describing JWT): the browser holds no claims; a
  store read cannot replay a session (constant-time `SHA-256` compare). Prevents token-theft replay; costs a
  hash per verify. Simpler option skipped: a raw secret column (replayable on a store leak).
- **Backend-for-Frontend (anti-corruption boundary)**: the edge endpoint is the one door to the session
  store; the request becomes plain data (reference + proof) before any policy runs; no `request`/`response`
  reaches the domain. Prevents business logic leaking into the handler. Cost: an extra network hop (accepted;
  the BFF is the security control).
- **Deno-clean mirror + parity test** (over a direct domain import): the edge cannot resolve `zod` under
  `DENO_NO_PACKAGE_JSON=1` (ADR 20261207), so the domain policy is copied into the edge bundle and pinned
  identical by `edge-parity.test.ts`. Prevents drift between the two copies; cost: the mirror must be kept in
  lockstep (the test enforces it). Rejected alternative: importing `src/` into the edge (unresolvable).
- **No pattern for nonce issuance**: a plain CSPRNG value rotated on the owning row — no factory/strategy; a
  single-use indirection would be over-engineering.

## Consequences

**Positive.** The BFF session endpoint exists and is inert behind `auth_session`; nonce-freshness policy and
the single row read live in one layer; one hot-row write per verify; `validateDpopClaims` stayed pure; the
four `@security` scenarios still hold at both the domain and the edge (parity).

**Negative / limits.**

- **Hot-row write per authenticated request.** Each verify rotates `last_nonce` (and advances idle) in one
  `auth_sessions` UPDATE — a write to the session's own row on every proven request. Fine at ~767 users; it
  is recorded as an **input to the BFF scale assessment** for 05b/05c (the data/Realtime planes), where
  request volume per session is higher. `[documented — watch-item, not a blocker]`
- **`htu` behind the edge gateway.** The proof's `htu` is compared to the reconstructed request URL
  (`origin + pathname`). If the deployed function is reached through a proxy whose internal URL differs from
  the URL the client signs, the flagged-on verify path would refuse until the canonical function URL is
  reconciled at deploy time (same class as the apex/www canonicalization). Inert today; tracked for the
  cutover PR. `[documented]`
- **P1 — the narrow Postgres role (D-4/S-secrets)** remains `not-assessed`: the endpoint uses the
  `getAdminClient()` seam; the narrow-role swap is a deploy-time credential change, not a code change here,
  and it gates 05b, not this slice. `[not-assessed → observed when the role is provisioned]`

## Confirmation

- **BDD (blocking `bdd` job):** the four session-binding `@security` scenarios + the cookie + the fail-safe
  outline execute green against the production `verifySession` command. `[proven: node --import tsx/esm cucumber.js src/features/auth-rebuild/session-binding.feature → 107 scenarios passed, 2026-12-13]`
- **Edge parity (vitest):** `edge-parity.test.ts` runs `verifySession` and `verifySessionEdge` against the
  same fakes (incl. a stored-nonce-past-lifetime case) and asserts identical Results; it pins the edge nonce
  freshness helper, settings, refusal list, and the `auth_session` flag literal to their domain sources.
  `[proven: node_modules/.bin/vitest run src/features/auth-rebuild/data-source/__tests__ → passed, 2026-12-13]`
- **Client ⇄ edge crypto (vitest, node env):** `device-key.test.ts` mints a proof with the client signer and
  verifies it with the edge `decodeAndVerify`, asserting the client `jkt` equals the edge-computed `jkt` and
  that tamper is rejected. `[proven: same vitest run, 2026-12-13]`
- **Create / mint `@security` (vitest):** `create-policy.test.ts` pins `decideCreateEdge`: mint-for-self
  (the same proof under two callers mints two different subjects; an identity-less proof mints the caller's
  subject), replay-before-mint fail-closed (replayed proof → `dpop_replay`, store unavailable →
  `cannot_verify`, never a mint; the `jti` is reserved for the proof-max-age window before any mint), device
  self-bind, and invalid-proof-refused-before-the-store. `[proven: vitest run …/create-policy.test.ts → 11
tests / 16 assertions passed, 2026-12-13]` (closes the create-path proof gap — judge-arch F2.)
- **Migration:** expand-only, order/collision/expand-contract gates pass; pgTAP asserts the two new columns
  exist, are server-writable, client-denied, and length-bounded. `[proven: node scripts/ci/check-migration-*.mjs → OK; supabase/tests/auth_sessions_test.sql plan(23)]`
- **Inertness:** the handler hard-gates on `flagEnabled(…, "auth_session", …)`; with no flag row it returns
  404 and writes nothing. `[observed: supabase/functions/auth-session/index.ts, read 2026-12-13; flag OFF by default per 20261208]`
