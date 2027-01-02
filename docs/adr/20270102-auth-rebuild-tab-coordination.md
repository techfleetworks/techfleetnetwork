# 20270102 — Auth rebuild: cross-tab session coordination reducer (Feature 3.3, Task 4)

- Status: Accepted
- Date: 2027-01-02
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Feature 3.3 "Sessions that last", Task 4 "Handle many tabs without signing anyone out by mistake". Decision Tracking D-43 (server-owned session store is the single source of validity; the browser holds an opaque reference).
- Related: 20270101-auth-session-lifecycle-decision (the sibling pure session module this matches in shape, and the source of `LifecycleOutcome`), 20261108-auth-sessions-hardened-c (the "server is the authority" model this obeys), 20261207-auth-requirement-traceability (why the @pending scenarios stay @pending), 20270102-auth-rebuild-sec3-fragment-strip (the Task 6 sibling slice).

## Context

With several tabs open, a session change in one tab must reach the others: an idle or absolute sign-out
in one tab should sign out every tab (AUTH-BDD-0332), a token refresh in one tab should be adopted by the
others instead of each racing its own refresh (AUTH-BDD-0331 / 0352 / 0781 / 0832), and dismissing the
idle warning in one tab should close it everywhere (AUTH-BDD-0314). The TR fixes the transport — a
`BroadcastChannel` with a storage-event fallback for the support matrix — and fixes the load-bearing
constraint: this coordination is **client-only and holds no authority**; the server session store remains
the single source of a session's validity (hardened C, D-43). It is a UX-correctness and optimisation
layer, not a security boundary.

There was no cross-tab coordination module in the rebuild layer. `[observed: git grep over
src/features/auth-rebuild for broadcastchannel/cross-tab/storage-event found only an unrelated
password-reset feature line]`

## Decision

Add one pure domain module, `src/features/auth-rebuild/domain/session/tab-coordination.ts`,
`decideTabCoordination(state, message)`, that maps the pair "(what this tab knows) + (the peer message
that arrived)" to exactly one action: `sign_out` (carrying the `SignOutCause`), `adopt_reference`,
`close_idle_warning`, or `ignore` (with a reason). It is the decision half only — no I/O, no
`BroadcastChannel`, no `window`. The adapter that owns the channel and the side effects is built with the
session-flow cutover, behind `auth_session`.

The precedence encodes the "no authority" rule directly:

1. **Own echo first** — a tab never acts on a message it broadcast itself (`message.origin === selfTabId`).
2. **A signed-out tab ignores every peer message** — nothing on the channel revives it; only a fresh
   server sign-in does. A lost or duplicated broadcast can cost a redundant server round-trip, never a
   wrong authorisation.
3. A peer sign-out signs this tab out, carrying the cause through for the reason screen (Task 3 / 1.9).
4. A peer "stay signed in" closes this tab's idle warning.
5. A peer refresh is adopted **only when its reference is strictly newer**; an equal or older version is
   stale, so two tabs that refreshed together converge on the newer reference and neither loops.

`SignOutCause` reuses `LifecycleOutcome` (`idle_timeout` / `absolute_limit`) from
`session-lifecycle-decision` rather than re-spelling the vocabulary, plus `manual` and `revoked`.

## Alternatives considered

- **Put the coordination logic in the BroadcastChannel adapter (no pure module).** Rejected: the
  precedence rules (self-echo, no-revive, strictly-newer) would then only be testable by driving a real
  channel across tabs, and a second entry point would re-implement them. A pure reducer is unit-testable
  and has one home — the same split as `session-lifecycle-decision`.
- **Let the channel carry authority (a peer "you are valid" message keeps a tab signed in).** Rejected
  outright: it would make a forged or replayed broadcast a way to revive a dead session. The server store
  is the only authority (D-43); the channel only mirrors, never grants.
- **Adopt a peer reference on `>=` (equal counts).** Rejected: equal-version adoption lets two tabs
  ping-pong "adopt" messages and re-broadcast forever. Strictly-newer makes convergence terminal.
- **Last-writer-wins with timestamps instead of a monotonic reference version.** Rejected as heavier and
  clock-dependent for no gain here; a monotonic version is enough to order refreshes and is what the
  server store already advances.

## Consequences

- **The multi-tab rules are unit-proven now** and mutation-discriminating: relaxing strictly-newer to
  `>=` reds the stale-reference case. `[observed: mutation `>`→`>=` → 1 of 10 tests fails; restore → 10
pass]` No browser or channel is needed to test them.
- **Consumer-ahead, by the established pattern.** Like the lifecycle-decision (20270101) and SEC-3
  (20270102) modules, this foundation ships ahead of its adapter, which lands with the session-flow
  cutover. No live code path changes; nothing ships to members.
- **The Task 4 scenarios (0313, 0314, 0331, 0332, 0352, 0781, 0832) stay `@pending`** — they flip
  executable when the adapter drives this reducer end-to-end across real tabs; de-pending a subset of the
  `session-lifecycle` flow now would break the traceability gate (as it blocked PR #592).
- **The "no authority" invariant is encoded, not just documented** — rules 1 and 2 make a lost,
  duplicated, or hostile broadcast unable to revive a dead tab or regress a reference.

## Verification

All 2027-01-02, on branch `feat/auth-rebuild-tab-coordination` vs `origin/main`:

- **Unit tests:** `vitest run tab-coordination.test.ts` → 10 passed / 10. `[observed]`
- **Mutation proof:** flipping the refresh rule `message.referenceVersion > state.referenceVersion` to
  `>=` → 1 of 10 tests fails (TC-005, the equal/older-is-stale case); restore → 10 pass. `[observed]`
- **Mechanical arch gate:** `npm run check:architecture` (`arch-gate --changed`) → PASS, 0 violations, 2
  staged `.ts` files. `[observed]`
- **Critical-lane gates (run locally to avoid a CI round-trip):** `check-auth-url-token-discipline`,
  `check-crypto-cipher-policy`, `check-jwt-alg-hardening`, `check-auth-requirement-traceability` all OK;
  traceability unchanged (244 / 9). `[observed]`
- **Type + format:** `tsc --noEmit` exit 0; `prettier --check` clean. `[observed]`
- **Fresh-context judge-arch review:** recorded in `docs/arch-reviews/entries/`.
