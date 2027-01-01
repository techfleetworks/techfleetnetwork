# 20270101 — Auth rebuild: the BFF data-proxy endpoint + shared session verifier (PR 05b-ii)

- Status: Accepted
- Date: 2027-01-01
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Release Plan PR 05 "Session store + BFF base", data-plane realization slice 05b-ii; the B1 + DPoP Spec ("Data Access and Session Binding — Full BFF"); Decision Tracking D-43 (opaque device-bound reference), D-4 (narrow Postgres role).
- Related: 20261214-auth-rebuild-bff-data-proxy (the 05b-i contract this realizes), 20261118-auth-data-access-bff-dpop (the parent Full-BFF decision), 20261213-auth-rebuild-session-endpoint (the 05a-ii sibling + the shared verify logic this promotes), 20261214-auth-rebuild-narrow-postgres-role (the D-4 role, applied to prod), 20261207-deno-functions-isolated (why the edge mirrors), 20261208-auth-cutover-flags (the inertness gate), 20261207-auth-requirement-traceability (why the @security scenarios stay @pending).

## Context

ADR 20261214-auth-rebuild-bff-data-proxy (05b-i) shipped the **pure authorization kernel** inert
(`domain/data-access/**`, `decideDataAccess` deny-by-default, `DATA_ACCESS_POLICY` empty) and committed six
`@security` scenarios `@pending`. It explicitly deferred three things to the realization slice: the edge
`auth-data` endpoint, the per-resource policy, and the live data-reach. This ADR is that realization (05b-ii),
for the first two halves of the deferral; the live data-reach stays owner-gated (below).

Two facts changed since 05b-i and unblock the endpoint:

1. **The D-4 narrow Postgres role migration is applied to prod** (`20261214-auth-rebuild-narrow-postgres-role`,
   applied 2027-01-01). The role object now exists. `[observed: prod migration ledger records 20261231130000]`
2. Nothing else. The role is still `NOLOGIN` with no password and **no `AUTH_SVC_DB_URL` secret** — so the
   live data-reach is still owner-gated. `[observed: the role's migration ships it NOLOGIN; the secret is
   unset]`

So 05b-ii builds the **inert endpoint and its seams** — provable, reviewable, flag-gated off — without the
live reach, exactly as 05b-i foresaw ("they become executable in 05b-ii, when the edge data-proxy endpoint is
built behind its flag"). A new force surfaced during the build and is decided here: the endpoint must
**verify the session + DPoP proof**, and that logic already lives inside the merged `auth-session` function.
An edge function cannot import a sibling function's internals cleanly (ADR 20261207), so the verify logic had
to be shared. That is the load-bearing structural decision of this slice.

## Decision

Ship **05b-ii: the inert edge `auth-data` endpoint, on a shared session verifier.**

1. **Promote the session verifier to `supabase/functions/_shared/session/` (the shared shelf).** The five
   verify files (`session-settings`, `session-domain`, `session-verify`, `session-store.queries`,
   `dpop-crypto`) move out of `auth-session/` into `_shared/session/`; `auth-session` and the new `auth-data`
   both import them. One edge copy of the security-critical verify logic, not two. A new
   `_shared/session/session-request.ts` holds the request-shaped helpers both endpoints need (`expectedHtu`,
   `readReferenceCookie`, `buildVerifyDeps`) and the **fail-safe classification** `classifyVerifyFailure`
   (transient → hold, nonce → handshake, terminal → re-auth, retryable → re-mint), so the ADR-20261106
   fail-safe has exactly one definition across both planes. `auth-session` is refactored to consume these and
   its private copies are deleted.
2. **The `auth-data` endpoint is flag-gated inert.** `// @edge-auth required`; hard-gated on the **new
   `auth_data` cutover flag** — 404 until the flag ramps (no flag row ⇒ OFF today). On a request it verifies
   the device-bound session + DPoP proof (the shared verifier), authorizes the `{ resource, action }` for the
   verified principal itself (`decideDataAccess`, deny-by-default, the empty policy refuses everything), then
   would reach data only as the narrow role. It composes `_shared` (admin-client, feature-flags, http, audit);
   it hand-rolls no auth, CORS, or response.
3. **The narrow-role data seam fails closed** (`auth-data/narrow-db.ts`). `resolveNarrowDataUrl()` reads
   `AUTH_SVC_DB_URL` or returns null; `dataReachProvisioned()` is false today. Never `service_role`. The live
   connection (the Postgres driver + query) is a reviewed follow-up at cutover (P1). This point is unreachable
   regardless today, because the policy is empty.
4. **Token posture — the proxy trusts no client-tamperable token (OWASP JWT cheat sheet).** See the
   Security-decision record below. `verify_jwt = false` for `auth-data` in `config.toml`: the platform JWT gate
   is OFF so a forged/absent JWT cannot short-circuit the function, and the in-code verify (reference + DPoP
   proof) is the only authority. The data plane consumes no bearer/GoTrue JWT at all.
5. **The edge authorization kernel is a Deno-clean mirror** (`auth-data/data-access.ts`) of
   `domain/data-access/**`, pinned to the domain by a new parity test
   (`data-source/__tests__/data-access-edge-parity.test.ts`) that asserts verdict-for-verdict equality, so
   drift reds CI. The flag key literal `AUTH_DATA_FLAG_KEY` is pinned to `AUTH_CUTOVER_FLAGS.data` by the same
   test.
6. **The @security scenarios stay `@pending`, plus two new `@owasp:jwt` scenarios.** The endpoint is built, but
   the six (now eight) scenarios still await owner-assigned AUTH-BDD ids to become executable (ADR 20261207).
   The two added scenarios encode the JWT threat model: a forged/tampered bearer token authorizes nothing, and
   the DPoP proof is algorithm-pinned at the data plane. The proof-hardening controls are proven executable now
   at the unit layer (`dpop-crypto.test.ts`, via the shared verifier).

## Considered options

### The verify-logic sharing (the load-bearing choice)

1. **Promote the verifier to `_shared/session/`; both endpoints import it (chosen).** One edge copy of the
   security-critical logic, matching the repo's stated sharing layer (`arch-gate.config.json` names `_shared/`
   as where cross-function edge logic lives). Cost: moves ~5 files out of merged `auth-session` and rewrites
   its imports + the parity-test path — a mechanical, behavior-preserving refactor, re-proven by deno check +
   the session deno tests. Chosen because the session verifier is the spine every later flow (Login, Reset,
   Sign-out) consumes, and this is the only option where a change to `auth-session` cannot silently break a
   consumer.
2. **Cross-import `../auth-session/session-verify.ts` from `auth-data` (rejected).** Lightest (no merged-code
   move), and a precedent exists (the handoff producer/worker pair). Rejected: `auth-data` would reach into
   another function's *internal* files, the dependency-direction smell (CLAUDE.md question 3); a later
   `auth-session` refactor could break `auth-data` with nothing marking the coupling, and the coupling would
   spread as each later flow consumed the same internals.
3. **Duplicate the verifier into `auth-data` (rejected).** A second copy of security-critical session-verify
   logic that can drift from the first — the exact failure the single-source rule exists to prevent.

### Other decisions

4. **A new `auth_data` cutover flag vs reuse `auth_session` (new flag chosen).** The data plane cuts over
   independently of the session plane, matching the registry's one-key-per-flow pattern; reuse would couple two
   cutovers into one irreversible flip. `[owner decision, 2027-01-01]`
5. **Build the inert endpoint now vs defer the whole realization (build now).** The narrow-role object now
   exists in prod, and the endpoint is provable inert (flag off, empty policy, no secret). Deferring would
   leave the contract (05b-i) with no realized caller. Building the seam now fixes the *shape* (data is
   reachable only through the narrow role) before any live reach exists.
6. **Seed `DATA_ACCESS_POLICY` / wire the live Postgres driver now (rejected, unchanged from 05b-i).** The
   resource taxonomy is not in the spec and the role has no login credential; both are reviewed follow-ups.

## Pattern-selector record

- **Shared module (extract-to-`_shared`) over sibling-internal import or duplication:** the verify cluster
  becomes one imported module. Prevents two drifting copies of security-critical logic AND the silent coupling
  of reaching into a sibling's internals; cost: a behavior-preserving move of merged code. Simpler options
  skipped — cross-import (couples to internals) and duplicate (two copies) — both rejected above.
- **Fail-closed resource seam** (`narrow-db.ts`): the data-plane credential resolver returns null when the
  secret is absent, so the endpoint refuses rather than fall back to a broader credential. Prevents a
  service-role fallback (the skeleton-key risk, B1 T3); cost: the live reach needs owner provisioning. Rejected
  alternative: constructing a `service_role` client "for now" (the exact prime-directive-#5 violation).
- **Parse-then-authorize + deny-by-default allowlist** (inherited from 05b-i, mirrored at the edge): unchanged.
- **No pattern for the data driver**: deferred to cutover; a driver abstraction for a connection that does not
  exist yet would be over-engineering (CLAUDE.md).

## Security-decision record (OWASP threat modeling step 4)

- **Surface:** a member/admin data read or write reaching the data plane through the new `auth-data` edge
  endpoint. Entry: the HTTP request (cookie + `DPoP` header + JSON body `{ operation: { resource, action } }`).
  Trust boundary: the BFF authenticates *and* authorizes before any data is reached.
- **Sheets selected:** **JSON Web Token** (the token posture below), Identity Propagation Patterns (control 4 —
  a valid proof is not permission; control 9 — internal assertions never returned), Authorization
  (deny-by-default, least privilege), REST Security (input validation at the proxy edge), DoS (bounded body).

### JWT / token threat model (OWASP JSON Web Token cheat sheet)

The whole class of JWT attacks is addressed primarily by **not trusting a client-held JWT at all**, and
secondarily by hardening the one JWS the proxy does verify (the DPoP proof).

- **No bearer/GoTrue JWT is consumed for authorization.** `verify_jwt = false` turns the platform JWT gate OFF
  precisely so a forged or absent JWT cannot short-circuit the function; authentication is done in-code by the
  opaque reference + DPoP proof, which is device-bound and strictly stronger. A bearer token on the request is
  ignored and authorizes nothing. *This removes the attack surface for alg-confusion, `alg:none`, weak-secret,
  and `kid`/`jku` injection on the data path, because no such token is read.* — *mitigate (by elimination).*
  `[observed: supabase/functions/auth-data/index.ts reads no Authorization header; config.toml
  [functions.auth-data] verify_jwt = false. Limitation: structural + config, not yet an executable integration
  test — the @owasp:jwt scenario is @pending an owner id.]`
- **The one token verified is the DPoP proof (a JWS).** Its verification is the shared, parity-proven
  `dpop-crypto.ts` + `validateDpopClaims`:
  - **Algorithm pinned to ES256; `alg:none` and RS/HS/EC confusion refused before any key import.** — *mitigate.*
    `[proven: dpop-crypto.test.ts via the shared verifier; data-plane entry point reuses it, pinned by the new
    parity test]`
  - **Signature verified against the proof's embedded EC P-256 key**, and that key is bound to the session
    (`jkt`); a different key is a binding mismatch, not a new session. A **private key (`d`) in the header is
    refused.** — *mitigate.*
  - **Claims validated:** `htm`/`htu` (this method + URI), `iat` (clock-skew + max-age window), `jti`, and the
    server `nonce` (RFC 9449 §8). — *mitigate (proof-pre-generation, wrong-endpoint replay).*
  - **Replay is single-use:** `jti` is recorded server-side and the guard **fails closed** (`recordJtiIfNew`),
    so a captured proof cannot be replayed. — *mitigate.*
- **The session is an opaque reference, not a JWT.** No client-readable or -tamperable claims; the secret is
  compared to a server-side SHA-256 (a tampered cookie yields `session_unknown`), and the `__Host-` prefix
  forbids Domain/Path tampering and non-Secure origins. — *mitigate (token tampering / client-side mutation).*
- **Where a GoTrue JWT is still consumed** (session *creation*, in `auth-session`), its controls live in that
  endpoint; the **data plane consumes none** — the strongest posture. `[documented: 20261213-auth-rebuild-session-endpoint]`

### Other threats (from the B1 spec's T1–T8), addressed by this slice

- An authenticated-but-unauthorized operation — deny-by-default kernel refuses it (control 4). *mitigate.*
- A wrong-action / wrong-audience grant reused — audience + action + resource match. *mitigate.*
- A malformed operation past authorization — parse-before-authorize refuses it first. *mitigate.*
- An internal assertion leaking to the client (T6) — the decision carries only subject + operation; the
  endpoint returns only data. *mitigate.*
- A service-role fallback on the data reach (T3) — the narrow seam fails closed, never `service_role`. *mitigate.*

### Real guarantee vs what is tested

The structural guarantees are: (a) no client-held JWT is an authorization input on the data path (it is not
read); (b) the one verified JWS is algorithm-pinned and replay-guarded by the shared, parity-proven verifier;
(c) authorization is deny-by-default over an empty allowlist. The unit + parity + deno tests prove (b) and (c)
and the kernel verdicts; (a) is proven by code + config inspection. **Honest limit:** the end-to-end data-plane
guarantee (a live request flows verify → authorize → narrow-role reach, and no call reaches Supabase except
through this path) is `not-assessed` — the endpoint is inert (flag off, empty policy, no secret), and the
`@owasp:jwt` + authorization `@security` scenarios are `@pending` owner AUTH-BDD ids. P1 (the role's login
credential + `AUTH_SVC_DB_URL`) gates the live reach and is an owner/infra action, not code.

## Consequences

**Positive.** The BFF data-proxy endpoint exists, inert and provable: flag-gated 404, empty-policy deny-by-
default, fail-closed narrow seam, no `service_role`. The session verifier now has one shared home consumed by
both auth planes, so the spine every later flow depends on cannot drift into two copies, and the fail-safe
classification has one definition. The JWT posture is explicit and encoded (no bearer trust; hardened proof),
with two new `@owasp:jwt` scenarios committed. No live surface, no weakened auth.

**Negative / limits.**

- **The endpoint is inert and not end-to-end verifiable this slice.** Flag off, empty policy, no secret. The
  slice ships the *shape*, not a working proxy. `[documented — intended inertness]`
- **P1 (the narrow role's login credential + `AUTH_SVC_DB_URL`) still gates the live data-reach** and is an
  owner/infra action. `[not-assessed → observed when provisioned]`
- **The Postgres driver for the narrow reach is deferred** to the cutover slice (reviewed), so `narrow-db.ts`
  is a resolver + guard, not a live client yet. `[documented]`
- **The @security scenarios (now eight) are still `@pending`.** Owner-assigned AUTH-BDD ids make them
  executable; the controls are proven at the unit layer meanwhile. `[documented — the repo's unit-layer-now
  pattern, ADR 20261207]`
- **The auth-session refactor touched merged code.** It is behavior-preserving (the session deno tests pass
  unchanged) and low-risk (auth-session is itself inert behind its OFF flag), but it is a real change to
  shipped code, made as part of this slice rather than deferred. `[observed: 8/8 AUTH-SESSION deno tests pass
  after the refactor]`

## Confirmation

- **Edge type-check (the CI `deno-check` gate):** `[proven: DENO_NO_PACKAGE_JSON=1 deno check --no-lock
  --allow-import` on both `supabase/functions/auth-session/index.ts` and `supabase/functions/auth-data/index.ts`
  → exit 0 each, 2027-01-01]`
- **Deno tests (CI deno-test list):** the new `auth-data/data-access.test.ts` (10 kernel tests:
  deny-by-default, least-privilege, audience, malformed-before-authorize, frozen policy, flag key) and the
  unchanged `auth-session/session.test.ts` (8 tests) `[proven: deno test … → 18 passed / 0 failed, exit 0,
  2027-01-01]`. The auth-session pass proves the shared-verifier refactor is behavior-preserving.
- **Vitest (parity + data-source):** the new `data-access-edge-parity.test.ts` pins the edge kernel to the
  domain verdict-for-verdict and the flag key to `AUTH_CUTOVER_FLAGS.data` `[proven: npx vitest run
  src/features/auth-rebuild/data-source src/features/auth-rebuild/domain/data-access … → 9 files / 89 tests
  passed, exit 0, 2027-01-01]`.
- **BDD index + traceability:** the feature's two new `@owasp:jwt` scenarios are registered (INDEX.md 0/8) and
  correctly excluded from the executable set (still `@pending`). `[proven: node scripts/ci/check-bdd-runner.mjs
  → 35 features reconciled, datastore in sync; node scripts/ci/check-auth-requirement-traceability.mjs → OK,
  168 executable @auth scenarios all owner-id/foundation, 2027-01-01]`
- **Arch gate:** `[proven: npm run check:architecture → recorded in this ADR's commit, 2027-01-01]` (result
  written on commit; see the arch-review log entry for this change).
- **Inertness:** `auth-data` returns 404 with `auth_data` OFF (no flag row); `DATA_ACCESS_POLICY` empty;
  `AUTH_SVC_DB_URL` unset so `dataReachProvisioned()` is false. `[observed: index.ts flag gate; data-access.ts
  Object.freeze([]); narrow-db.ts, 2027-01-01]`
