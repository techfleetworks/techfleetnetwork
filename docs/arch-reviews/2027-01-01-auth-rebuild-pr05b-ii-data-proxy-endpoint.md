# Arch review — Auth rebuild PR 05b-ii (BFF data-proxy endpoint + shared session verifier)

Canonical record: [`entries/20270101T120000Z-auth-rebuild-pr-05b-ii-data-proxy-endpoint-review.json`](entries/20270101T120000Z-auth-rebuild-pr-05b-ii-data-proxy-endpoint-review.json).
Branch `feat/auth-rebuild-data-proxy-endpoint` vs `origin/main`. Fresh-context subagent (general-purpose),
dispatched by judge-arch, over 19 changed code files × the four questions, grep battery run.

**Verdict: PASS after remediation — 3 findings (0 high, 1 med, 2 low), all fixed in this change and re-verified.**

## Scope
The inert edge `auth-data` endpoint (flag-gated 404 behind `auth_data` OFF; verify device-bound session + DPoP
proof → `decideDataAccess` deny-by-default → fail-closed narrow-role seam, never `service_role`), its Deno-clean
kernel mirror pinned by `data-access-edge-parity.test.ts`, the `narrow-db` credential seam, the new `auth_data`
flag, config.toml + ci.yml wiring, an OWASP JWT threat model (no bearer/GoTrue JWT trusted; the one verified JWS
— the DPoP proof — algorithm-pinned) with two `@owasp:jwt` `@pending` scenarios, and the load-bearing move: the
session verifier promoted from `auth-session/` to `_shared/session/` so both planes import one copy (Option A).
Additive/inert; no cutover.

## Matrix (the four questions)
| Question | Verdict |
|---|---|
| Boundary placement | cleared — `auth-data` handler is thin (verify → kernel → respond). **M1 fixed**: nonce-rotation extracted to shared `rotateSessionNonce`. |
| Data ownership | cleared — writes only via `store.writeSessionState` (the session store's public front door, the one owner of `auth_sessions`). |
| Dependency direction | cleared — grep battery clean: no `src/` import, no sibling-internal import, no web globals in pure modules; `auth-data` composes only `_shared`. |
| Error handling | cleared — fail-safe (ADR 20261106) preserved. **L2 fixed**: shared store threads `ownerFn`. **L3 fixed**: `narrow-db` fail-closed now proven. |

The four `_shared/session/{session-verify,session-domain,session-settings,dpop-crypto}.ts` are a pure `git mv`
(byte-identical, diff `R100`) — n/a, content cleared in the 2026-12-13 05a-ii review. The four `src/__tests__`
files are import-path-only — n/a.

## Findings (all fixed this change)
- **M1 (med, boundary)** — the DPoP nonce-rotation handshake was duplicated inline in `auth-data` and
  `auth-session`, contradicting Option A's own thesis. **Fix:** extracted `rotateSessionNonce` into
  `_shared/session/session-request.ts`; both handlers call it, then build their own 401.
- **L2 (low, error-handling)** — the now-shared store hardcoded `fn:"auth-session"` in its failure audit, so an
  `auth-data` write failure would trace to the wrong function. **Fix:** `createSessionStoreQueries(admin, ownerFn)`;
  `auth-data` passes its own `FN`.
- **L3 (low, over-engineering)** — `narrow-db`'s fail-closed guarantee was documented but untested. **Fix:**
  `narrow-db.test.ts` (3 Deno tests, wired into CI) asserts unset/empty `AUTH_SVC_DB_URL` → null + not provisioned,
  a set URL → returned verbatim with no broader-credential fallback. Documented → proven.

## Gates (re-run after remediation)
- `arch-gate --changed` → PASS, 23 files, 0 violations, exit 0.
- `deno check` (both entrypoints) → exit 0; `deno test` (auth-data data-access + narrow-db + auth-session) → 21/21.
- `vitest` (data-source + domain/data-access + cutover-flags) → 9 files / 89 tests passed.
- `check-bdd-runner` → 35 features reconciled, datastore in sync; `check-auth-requirement-traceability` → OK
  (the 2 new `@owasp:jwt` scenarios `@pending`, exempt).
