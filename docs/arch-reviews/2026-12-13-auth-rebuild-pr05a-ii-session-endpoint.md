# Arch review — PR 05a-ii: auth-rebuild BFF session endpoint + DPoP device-bound sessions

- **Date:** 2026-12-13
- **Ref:** `feat/auth-rebuild-session-bff` (vs `origin/main`)
- **Review mode:** fresh-context subagent (`general-purpose`), dispatched and relayed by `judge-arch`; 4 findings then remediated in-context and re-verified.
- **Verdict:** **PASS after remediation** — 5 findings (0 high, 2 med, 2 low, 1 info). **F1–F4 fixed in this PR** and re-verified; F5 acknowledged non-blocking. Matrix clean post-fix.

## Scope

The realization of the 05a-i session-store contract: the edge `auth-session` BFF endpoint (`create` / `verify` / `revoke`), additive and **inert behind the `auth_session` cutover flag (default OFF)**. Includes the WebCrypto DPoP adapter + CSPRNG generators, the client device-key (non-extractable P-256 in IndexedDB), the RFC 9449 §8 server-nonce handshake (`nonceIfFresh` in the domain + a Deno-clean edge mirror pinned by the parity test), the single combined idle+nonce hot-row write (ADR 20261213), and the expand-only `auth_sessions.last_nonce` / `last_nonce_at` migration + pgTAP. No cutover.

The edge files (`session-domain` / `session-verify` / `session-store.queries` / `dpop-crypto`) are deliberate **Deno-clean mirrors** of the domain, kept in lockstep by `edge-parity.test.ts` (ADR 20261207, the edge can't import `src/` under `DENO_NO_PACKAGE_JSON=1`). A mirror is not an ownership violation; the parity battery pins each mirrored value and runs `verifySessionEdge` vs the domain `verifySession` over 14 scenarios.

## Review matrix (12 code/schema files × 4 questions = 48 cells, all cleared/`n/a` post-remediation)

| File                                              | Boundary                                                                                     | Data ownership                                                                               | Dependency direction                                                                      | Error handling                                                                                                                      |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `functions/auth-session/index.ts`                 | cleared post-fix — handler thin; mint + verify are extracted injected kernels (F2, F4 fixed) | cleared — `userId` from verified JWT never body (D-44, ln 164); nonce written only via store | cleared — composes `_shared`; `has_role` RPC not a `user_roles` read; edge boundary legit | cleared post-fix — F1 (silent admin→member on unchecked `has_role` error) now fails closed 503 + audit; verify→HTTP mapping correct |
| `functions/auth-session/session-verify.ts`        | cleared — `verifySessionEdge` + `decideCreateEdge` pure orchestration kernels                | cleared — no write; parity-pinned                                                            | cleared — self-contained (session-domain only)                                            | cleared — fail-safe preserved; replay fails closed; `decideCreateEdge` replay-before-mint                                           |
| `functions/auth-session/session-store.queries.ts` | cleared — adapter; idle+nonce are ONE `.update()`                                            | cleared — the one owner of `auth_sessions`/`auth_dpop_jti`                                   | cleared — Supabase client at boundary                                                     | cleared post-fix — F3: `writeSessionState` now REPORTS (audit `warn`) while staying best-effort                                     |
| `functions/auth-session/session-domain.ts`        | cleared — pure policy mirror                                                                 | cleared — parity-pinned to the domain source                                                 | cleared — imports only session-settings                                                   | cleared — `Result`-returning, no throw                                                                                              |
| `functions/auth-session/dpop-crypto.ts`           | cleared — crypto adapter at boundary                                                         | n/a — no shared fact                                                                         | cleared — WebCrypto only, no `src/` import                                                | cleared — returns `null` on failure; alg pinned before key import                                                                   |
| `domain/dpop/dpop-proof.ts`                       | cleared — pure claim rules + `nonceIfFresh` freshness policy                                 | n/a — no writes                                                                              | cleared — grep clean; `SessionRefusalReason` type import only                             | cleared — typed `Result`, never throws                                                                                              |
| `domain/ports/session-store.port.ts`              | cleared — read port                                                                          | cleared — `lastNonce`/`lastNonceAtMs` read fields of the one owner                           | cleared — type-only import                                                                | cleared — `unavailable` modeled for fail-safe                                                                                       |
| `service/verify-session.command.ts`               | cleared — thin orchestration, no write                                                       | cleared — single row read; nonce resolved from it                                            | cleared — grep clean; domain/port imports only                                            | cleared — `cannot_verify` fail-safe; replay fails closed                                                                            |
| `data-source/device-key.ts`                       | cleared — pure-crypto split from the IndexedDB seam                                          | n/a — client key material                                                                    | cleared — WebCrypto/IndexedDB legit at data-source; no react/request/response             | cleared — throws typed error; gateway maps to `cannot_verify`                                                                       |
| `data-source/__tests__/create-policy.test.ts`     | cleared — `@security` unit of the mint kernel                                                | n/a — test                                                                                   | cleared — imports the edge kernel only                                                    | cleared — asserts replay-before-mint fail-closed + invalid-proof refused                                                            |
| `migrations/20261213120000_…sql`                  | n/a — schema                                                                                 | cleared — nonce on the owning row, service-role-only, 1:1                                    | n/a                                                                                       | n/a — NULL-safe `CHECK`; no existing-row rewrite                                                                                    |
| `tests/auth_sessions_test.sql`                    | n/a — test                                                                                   | cleared — proves server-only, client-denied, length-bounded; `plan(23)`                      | n/a                                                                                       | n/a                                                                                                                                 |

Over/under-engineering: the two extractions (`decideCreateEdge`, `issueNonceChallenge`/`respondToVerifyFailure`) **remove** duplication and a proof gap — they mirror the already-accepted `verifySessionEdge` shape, no speculative abstraction added.

## Findings (most-severe first) — F1–F4 fixed in this PR

### F1 — `@error-handling` `@severity:med` — `functions/auth-session/index.ts`

Unchecked `has_role` RPC error → an admin, on a transient failure, was silently minted a **member** session (deliberately _longer_-lived: member idle 8h / abs 30d vs admin 30min / 8h), weakening the short-admin-session control (D-23/D-72) with no signal.
**Evidence:** `handleCreate` destructured only `{ data: isAdmin }`.
**Fixed:** read `roleError`; on error emit an `error` audit event and return **503 `cannot_verify`** (retryable), never a wrong-audience mint. `index.ts:171-186`.

### F2 — `@under-engineering` `@severity:med` — `functions/auth-session/index.ts`

The security-sensitive **mint** path (mint-for-self D-44, replay-before-insert ordering) was inlined in the handler with **no executable coverage**, while verify is parity+BDD proven. The owner's standing rule requires an executable `@security` test per security control.
**Evidence:** create orchestration inline; `edge-parity.test.ts` covers verify only; ADR 20261213 listed no create scenario.
**Fixed:** extracted the mint decision into **`decideCreateEdge`** (`session-verify.ts`) — a pure kernel that takes `userId` as a typed input, so it **structurally cannot** read a request body. Added **`create-policy.test.ts`** (`@security`, 16 assertions): mint-for-self (same proof + two callers → two subjects; identity-less proof → the caller's subject), replay-before-mint fail-closed (replay → `dpop_replay`; store unavailable → `cannot_verify`; jti reserved for the proof-max-age window before any mint), self-bind (`boundJkt` = proof `jkt`), invalid proof refused before the store is touched.

### F3 — `@error-handling` `@severity:low` — `functions/auth-session/session-store.queries.ts`

`writeSessionState` is intentionally best-effort (a lost nonce just re-handshakes) but swallowed its `catch` **and** never read the Supabase `{ error }`, so a persistent write failure (e.g. a column-grant regression) would degrade every request to a nonce re-handshake with zero signal.
**Evidence:** empty `catch`; `.update()` result not inspected.
**Fixed:** on both the returned `{ error }` and a thrown error, fire a `warn` `auditEdgeEvent` (`p_user_id: null` for the service-role write); still returns void, never fails the verify.

### F4 — `@under-engineering` `@severity:low` — `functions/auth-session/index.ts`

The `dpop_nonce_required` challenge block and the failure-tail mapping were copy-pasted in `handleVerify` and `handleRevoke` (patch-instead-of-refactor drift).
**Fixed:** extracted `issueNonceChallenge(store, reference)` and `respondToVerifyFailure(store, reference, failure, onTerminal)` (the only op-specific case, _terminal_, is a callback); both handlers call them. `index.ts:119-156`.

### F5 — `@boundary` `@severity:info` — `functions/auth-session/index.ts`

`respond()` sets `Access-Control-Expose-Headers` inline (so the browser can read the rotated `DPoP-Nonce`). This is a **response** header, not the preflight allow-list the scoped CORS rule guards (composed from `_shared`, carrying `x-trace-id`), so `check-edge-cors-trace` passes. **Not a violation.**
**Acknowledged, non-blocking.** Optional follow-up: add an `exposeHeaders` option to the `_shared` response builder so even this is composed.

## Grep battery (run; representative output)

1. `rg -ni '\b(request|response|session|cookie|req\.|res\.|window|document|localStorage)\b'` on the domain/service files (`dpop-proof.ts`, `session-store.port.ts`, `verify-session.command.ts`) → only doc-comments, the domain noun `session`/`SessionRefusalReason`, and type imports. No web `Request`/`Response` object, no `req.`/`res.`, no `window`/`document`/`localStorage`. **CLEAN.**
2. `rg -n 'catch\s*\(|catch\s*\{|return null|\.catch\('` on `verify-session.command.ts`, `index.ts`, `session-store.queries.ts` → command: none (typed `Result`); `index.ts`: `readReferenceCookie` returns `null` for an absent cookie (legit), `parseJsonBody` catch reports 400; `queries`: `writeSessionState` now reports (F3), `recordJtiIfNew` else→`unavailable` fails closed. No hidden-failure swallow.
3. Inline authz/CORS on `index.ts` → no `.from("user_roles")` read (audience via `has_role` RPC); no inline `Access-Control-Allow-Origin` (preflight from `_shared/http.ts handleCors`). Only inline `Access-Control-*` is `Expose-Headers` (F5, a response header; the gate passes).

## Gates

- **Mechanical (`arch-gate --changed`):** PASS — 20 changed files scanned, 0 violations, exit 0 (re-run after remediation).
- **Other:** `deno check` (edge isolation) exit 0; eslint changed `.ts` exit 0 (0 warnings); vitest `create-policy` + `edge-parity` + `verify-session.command` + `device-key` 47/47; `check-no-inline-role-authz` exit 0; `check-edge-cors-trace` exit 0; migration order/collision/expand-contract + ADR collision + `check-bdd-runner` + `check-auth-requirement-traceability` exit 0. Typecheck + full `npm run test` re-run post-remediation (via PowerShell; the Bash-tool run hit a Cygwin fork error — exit 127, a spawn failure, not a test failure).
