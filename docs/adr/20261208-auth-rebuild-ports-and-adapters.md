# 20261208 — Auth rebuild: ports-and-adapters skeleton (PR 04)

- Status: Accepted
- Date: 2026-12-08
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — PR 04 "Auth service skeleton" (Release Plan); Decision Tracking D-5 (build order), D-52 (two PRs per flow)
- Related: 20261106-unfreeze-auth-layer (the rebuild program + the four-layer rule), 20261108-auth-activity-log (the gateway→edge event seam this mirrors), 20261207-auth-reason-code-closed-list (the identity-engine error vocabulary), 20261206-auth-rebuild-settings-registry (the single-source foundation pattern), 20261208-auth-flow-state-machine (the presentation-layer port authored alongside this), 20261208-auth-cutover-flags (the per-flow switch), 20261110-invokeedge-contract (the client→edge contract the identity-engine adapter uses)

## Context

The auth rebuild (ADR 20261106) replaces every layer above the database, flow by flow, behind feature
flags. PRs 01/01b/02 shipped the foundation (settings registry, executable-BDD cutover, reason-codes +
activity-log). The next buildable item is **PR 04 — the service skeleton**: the structural spine every
later flow PR (06–22) plugs into.

The `auth-rebuild` README fixes the shape — four layers, dependencies inward only
(`presentation → service → domain ← data-source`) — but only `domain/` and one `data-source/` gateway
exist so far. `service/` and `presentation/` do not exist, and there are no **ports** (the interfaces the
service depends on and the adapters implement). Without them, each flow PR would invent its own boundary,
reach straight for the Supabase SDK, or copy logic into an edge handler — the exact drift the four-layer
rule exists to prevent. `[observed: src/features/auth-rebuild tree read 2026-12-08 — service/ and presentation/ absent; only domain/{settings,reason-codes,activity-log} and data-source/auth-event-log.gateway.ts present]`

Two pieces of machinery the skeleton needs already exist and must be reused, not rebuilt:
- A `Result<TOk,TErr>` type at `src/features/auth/domain/auth-result.ts` — but in the **old** tree, which
  is deleted at the final cutover (PR 23). `[observed: file read 2026-12-08]`
- The built `auth-broker` edge function is the one place GoTrue messages are matched to codes
  `[observed: supabase/functions/auth-broker/ present]`; the mature email ports/adapters live under
  `supabase/functions/_shared/email/` `[reported: PR-04 grounding explorer, 2026-12-08]`.

## Decision

Author the ports-and-adapters skeleton under `src/features/auth-rebuild/`, **inert in production** (no
live flow imports it; every cutover flag defaults OFF — ADR 20261208-auth-cutover-flags).

1. **Re-home the `Result` type.** `domain/result.ts` owns `Result<TOk,TErr>` with `ok()`/`err()` and an
   `assertNever` exhaustiveness helper, mirroring the old type but owned by the rebuild. No import from
   `src/features/auth/**`, so nothing in the rebuild breaks when that tree is deleted at PR 23.
2. **Define the ports in `domain/ports/`** (pure interfaces, no I/O, no framework, no `request`/`response`):
   `identity-engine.port.ts`, `email-gateway.port.ts`, `session.port.ts`, and (see the sibling ADR)
   `flow-state-machine.port.ts`. Every port method returns `Result`; no throw crosses the boundary.
3. **Adapters live in `data-source/`** and are the only layer that reaches outward. The identity-engine
   adapter fronts the existing `auth-broker` through `invokeEdge` (ADR 20261110) and maps broker codes to
   the closed reason-code list (ADR 20261207). The session-store adapter is the **seam PR 05 fills**; it
   consumes the single-owner timeout policy (`src/lib/session-timeout-policy.ts`, ADR-0049) and encodes
   the revoked-vs-cannot-verify distinction (ADR 20261106-server-side-session-revocation). The email port
   is defined now; its adapter is a documented seam, because mail is sent server-side and the first real
   send lands with the flow PR that needs it (no second email stack — compose `_shared/email/`).
4. **`service/` holds one command handler per use case**, returning `Result`, testable in Node without a
   request. PR 04 ships one reference handler to prove the vertical slice compiles and is testable.
5. **Every adapter failure is reported, never swallowed** (recover / retry / report), mirroring
   `auth-event-log.gateway.ts`.

## Considered options

1. **An explicit ports-and-adapters skeleton, Result re-homed (chosen).** The service depends on
   interfaces; adapters front the proven existing surfaces (`auth-broker`, `_shared/email`, the session
   policy). Each flow PR implements against a fixed boundary instead of inventing one. Cost: the up-front
   scaffolding and one more `Result` definition until the old tree is deleted.
2. **Reuse the old tree's `Result` and skip formal ports; let each flow PR wire the SDK directly.**
   Rejected: it recreates the pre-rebuild drift (logic leaking toward I/O and edge handlers), and the
   `auth-rebuild → auth` import it introduces must be unwound before PR 23 deletes the old tree — a
   dependency pointing at code scheduled for deletion.
3. **Generate a single mega-adapter now wired to every GoTrue call.** Rejected as over-engineering: no
   live flow consumes it yet (D-5 builds flows later), so it would be speculative structure with no
   present requirement — the "don't build for a future you don't have" rule.

## Consequences

- **Every later flow PR has a fixed boundary to build against** — ports in `domain/`, adapters in
  `data-source/`, handlers in `service/` — so a flow cannot quietly put business logic in an edge handler
  or reach for the SDK from the domain. `judge-arch` and the arch gate hold the direction.
- **The rebuild owns its `Result`**, so deleting the old tree at PR 23 cannot break it. The short-term
  cost is two `Result` definitions coexisting until then; they are independent by design.
- **The skeleton is inert**: no production route imports it and every `auth_<flow>` flag resolves OFF, so
  the 767 live users are unaffected. Proven by the inertness check in the PR (no live import; flags OFF).
- **Honest limit — exhaustiveness is a TypeScript guarantee, not an ESLint rule.** The `auth-result-exhaustive`
  rule named in the old file's comment does not exist in `eslint.config.js`
  `[observed: grep across eslint.config.js + scripts/lint, 2026-12-08 — no such rule registered]`. The
  re-homed `Result` relies on TS's `never` check via `assertNever`; a `switch` that misses a case fails
  `tsc`, not lint. This ADR records that so no future change claims a rule that isn't there.
- **Confirmation.** The ports/adapters ship with executable `@auth` BDD scenarios (happy + failure +
  boundary, incl. the revoked-vs-cannot-verify safety case), and the identity-engine adapter is covered by
  a unit test that proves broker-code → reason-code mapping. The arch gate (`npm run check:architecture` +
  `judge-arch` PASS) gates the boundary.
- **The session fail-safe is structural, not path-dependent.** `session-store.gateway` wraps the reader
  and refresher in `try/catch → err(cannot_verify)`, so a reader that THROWS/REJECTS (PR 05's Postgres
  reader does network I/O) is handled identically to one that resolves `unavailable`: never a forced
  sign-out. Only a positive `revoked` fact reaches the sign-out branch. Proven by SS-007/SS-008 (rejecting
  reader/refresher) and the `@security:critical` "cannot be reached at all" BDD scenario. This closes the
  June-2026 lockout class by construction for every flow PR that consumes the port.
- **Known bounded limits (reviewed, ticketed — not blockers for an inert skeleton):**
  (a) `identity-engine.gateway#toIdentityError` reads the broker's typed `{code}` off the raw edge-error
  `Response` (`e.cause.context`) because `EdgeInvokeError` normalizes only `status`/`retriable`, not the
  parsed non-2xx body. This is the ONE rebuild site that knows transport (by this ADR's design), centralized
  in one helper, and passes `check-no-raw-functions-error-shape.mjs`. The clean owner-side fix — have
  `invokeEdge` attach the parsed error body to `EdgeInvokeError` so the adapter reads a typed field — touches
  the shared edge seam (used repo-wide) and is deliberately OUT of PR 04's scope; it is a tracked follow-up.
  (b) `callBroker` uses `silentReport:true` for all routes (correct for business outcomes); the flow PR that
  wires this adapter MUST record/aggregate SYSTEM-caused reasons (`service_unavailable`, `unexpected`) via
  the PR-02 activity-log, or a persistent broker outage is invisible to operators.
