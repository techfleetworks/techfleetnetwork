# Session-lifecycle classification: a pure decision over the lifetime math (Feature 3.3)

- Status: accepted
- Date: 2027-01-01
- Deciders: auth-rebuild (mdenner1234)
- Feature: 3.3 "Sessions that last" — idle / absolute sign-out classification
- Extends: 20270101-auth-revocation-decision-bdd-executable (the same extract-a-pure-decision pattern),
  D-23 (idle counts while closed), D-72 (the confirmed session durations)

## Context and problem statement

The session-lifecycle feature (`src/features/auth-rebuild/flows/session-lifecycle.feature`, 11
scenarios) was committed-but-`@pending`: it had no step definitions, so its behaviour was documented
but not executed in CI. The pure lifetime math already existed (`session-lifetime.ts`:
`computeSessionDeadlines`, `advanceIdleDeadline`, `isExpired`), but `isExpired` returns a bare boolean
— it does not say **why** a session ended. The member-facing requirement (D-23 / D-72, and the
session-end screens of Feature 1.10) needs the distinction: an idle timeout and the absolute 30-day
backstop show different messages. Nothing in the domain produced that classification, and nothing
tested it.

Two of the 11 scenarios are decidable purely server-side from the deadlines and "now"
(AUTH-BDD-0325 absolute backstop, AUTH-BDD-0323 idle measured on the server clock). The other nine
belong to other layers (the browser refresh loop, MFA re-challenge, the revocation decision already
shipped in #591), so they cannot be made executable here without owning code they do not own.

## Decision drivers

- No second copy of the idle/absolute mapping — one decision both Node (cucumber) and the edge can
  import, so a test cannot pass while the shipped path regresses (the #591 discipline).
- Keep `session-lifetime.ts` dependency-free arithmetic; the reason-code vocabulary must not leak into
  it.
- Member-facing messages are owned by the reason-code registry (Feature 1.9, CODEOWNERS), not invented
  per flow.
- Make only what is server-side-decidable executable; do not fake the client layers.
- Nothing live: Feature 3.3 is behind the rebuild's flags; no cutover here.

## Considered options

1. **A pure `decideSessionLifecycle` decision module over the existing deadlines (chosen).** Maps a
   `SessionDeadlines` + `nowMs` to `{ outcome, reasonCode }`. `session-lifetime.ts` stays pure; the
   reason mapping lives in exactly one place; the two server-side scenarios wire to it directly.
2. **Add the idle-vs-absolute reason to `isExpired` / `session-lifetime.ts`.** Rejected: it fuses the
   reason-code vocabulary into the arithmetic module, giving it a dependency it deliberately avoids
   (boundary/dependency-direction drift).
3. **Decide it in the edge adapter only.** Rejected: the classification is domain policy consumed by
   both the edge and the member-facing screens; putting it in the edge would force a copy for the
   screens. The edge keeps its separate SECURITY reason (`session_expired`); this member-facing split
   is domain.
4. **Leave the feature `@pending`.** Rejected: the lifetime math and the decided durations (D-72,
   "confirmed final by the owner 2026-12-05") are available now; the two server-side behaviours can and
   should be proven.

## Decision outcome

Chosen: **option 1**, shipped as a **FOUNDATION slice**. New module
`src/features/auth-rebuild/domain/session/session-lifecycle-decision.ts` exporting
`decideSessionLifecycle(deadlines, nowMs): { outcome, reasonCode }`, unit-proven (8 tests) and driving
the intended member-facing idle-vs-absolute split. The two drafted reason codes ride with it.

The session-lifecycle **feature file stays fully `@pending`** in this PR. Making its scenarios
executable is owner-gated and deferred — see "Owner-gated full rebuild" below — so this slice ships the
decision, its reason codes, and its unit tests, **not** the BDD wiring. This keeps the foundation the
full rebuild needs available and proven, without a half-rebuild that the traceability gate rejects.

### Owner-gated full rebuild (deferred, not done here)

`check-auth-requirement-traceability` (ADR 20261207) Rule A forbids rebuilding a flow while any
owner-enumerated scenario stays deferred to it. `requirement-map.json` defers six scenarios to the
session-lifecycle flow — `AUTH-BDD-0504`/`0505` (ticket 1.1, refresh-token rotation and reuse
detection) and `AUTH-BDD-0312`/`0343`/`0817`/`0749` (ticket 1.14, one activity-log event per session
step, plus event retention) — and the feature file's own `0325`/`0323` are **not registered owner ids**
in the map. So flipping this flow to executable requires: registering `0325`/`0323` as owner ids, and
authoring those six scenarios executable. That is owner-governed requirements work across two other
tickets; it is deliberately out of scope for this foundation slice.

### Sub-decision: ABSOLUTE-FIRST precedence (load-bearing)

`advanceIdleDeadline` caps the idle deadline at the absolute backstop, so a session active right up to
its 30-day limit has `idleExpiresAtMs === absoluteExpiresAtMs`. At that instant both checks are true.
The member hit the absolute bound (AUTH-BDD-0325 "the absolute backstop ends even an active session"),
so absolute must win; checking idle first would mislabel an active-to-the-end session as an idle
timeout. For a genuinely idle session the idle deadline is strictly earlier (8h < 30d), so idle is
reported. Covered by unit test LC-004 and proven discriminating (mutation test below).

### Sub-decision: two new member-facing reason codes are a DRAFT, pending owner review

`session_idle_timeout` and `session_absolute_limit` extend the reason-code registry (Feature 1.9)
beyond its legacy 19-code superset, because the session-end screens render an idle-vs-absolute message
keyed by reason. They are added to `reason-codes.schema.ts` (the closed list), `reason-codes.registry.ts`
(drafted member-facing message + cause `system`), and the RC-009 invariant test (which still pins the
closed list EXACTLY: legacy 19 + these enumerated additions, so an unreviewed or misspelled code still
fails). All three files sit under the CODEOWNERS-governed `reason-codes/` path, so the owner reviews the
wording. The message text is a first draft; the code IDs are fixed by the feature.

## Consequences

- Positive: the idle-vs-absolute classification is owned in one pure module, unit-proven (8 tests) and
  BDD-executable (2 scenarios), with no duplicate mapping. `session-lifetime.ts` stays pure.
- Positive: the reason-code additions flow through the owner-review gate instead of being hard-coded in
  a flow.
- Negative / limitation: this is the server-side-decidable slice only. The refresh loop, idle warning,
  admin re-challenge, and "return to prior page" tail remain `@pending` (their owning layers). The
  drafted message wording is not owner-approved yet. No edge adapter consumes `decideSessionLifecycle`
  in this change; the member-facing screens (Feature 1.10) will. Nothing is live (flags off).

## Verification

- `observed`: vitest → 22 passed (8 lifecycle-decision LC-001..LC-008 + 14 reason-codes incl. RC-009),
  on the foundation change set.
- `observed` (discrimination / mutation): forcing `decideSessionLifecycle` to always return `active`
  reds 6 of 8 unit tests; reverting restores green — the tests detect a gutted decision.
- `observed`: `npm run check:architecture` → PASS on the foundation change set.
- `observed`: judge-arch fresh-context review → PASS (every cell cleared / n-a with evidence).
- `observed`: `check-auth-requirement-traceability` passes because the feature file stays `@pending`
  (the flow is not rebuilt); making 0325/0323 executable is the deferred owner-gated work above.
- `not-assessed`: the member-facing message wording is not owner-approved, and the BDD executability of
  0325/0323 is deferred. Both upgrade when the owner registers the ids and opens the full rebuild.
