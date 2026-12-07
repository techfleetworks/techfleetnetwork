# 20261206 — Auth rebuild: test cutover (make the auth BDD executable, retire the old-impl suite)

- Status: Accepted
- Date: 2026-12-06
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor Decision Tracking — D-5 (build order), D-48/D-50/D-52 (freeze old suite, gate new code by new BDD, delete old with the flow); Build Plan Epic 1
- Related: 20261110-gherkin-executable-runner (the executable runner this amends), 20261206-auth-rebuild-settings-registry (the one executable auth feature today), 20261106-auth-rebuild-keep-users (the rebuild)

## Context

The executable Gherkin runner (ADR 20261110) deliberately EXCLUDED auth: its guard
`check-bdd-runner.mjs` required every `@auth` feature to have status `excluded-auth` and zero
executable scenarios, and `cucumber.mjs` filtered `not @auth`. That made sense while every auth
`.feature` was an unwired draft during the freeze.

The auth rebuild now owns auth and ships its first wired auth feature — the settings registry
(`auth-settings-registry.feature`, ADR 20261206-auth-rebuild-settings-registry), which executes
against the production registry/schema/guard. With auth excluded, that executable proof could not
run in the gate. Meanwhile the old-implementation auth test suite (20 Vitest files under
`src/features/auth/testing/**`, `src/features/auth/**/__tests__/**`, and `src/test/features/auth/**`,
including the `auth-flow-lockdown` and `auth-mfa-lockdown` characterization contracts) still gated
CI against the OLD code. The decision record (D-50/D-52) is explicit: the old code stays frozen with
its suite until its flow is cut over, then the old suite is retired as its replacement lands —
"there is no window where neither suite gates."

The owner directed, in this session, two things: (1) retire the old-impl auth suite now, wholesale;
(2) replace its coverage with NEW tests authored from the rebuild's own requirements and BDD, so the
behavioural contract tracks the latest design rather than the old implementation.

## Decision

1. **Auth runs in the BDD gate.** `cucumber.mjs` default profile drops `not @auth` (keeps
   `not @pending`). `@auth` becomes a pure _category_ tag; a wired `@auth` feature executes like any
   other. The `excluded-auth` status is retired from `emit-bdd-index.mjs`.
2. **The guard's auth rule is INVERTED, not removed.** `check-bdd-runner.mjs` rule 3 no longer
   asserts "auth never executes"; it now asserts the auth contract stays **LIVE** — whenever any
   `@auth` feature exists, at least one must execute (≥1 executable scenario). This guards the exact
   new risk the cutover creates: the auth behavioural contract silently reverting to zero live
   coverage. Individual `@auth` features may still be `@pending` (incremental rebuild); the SET must
   stay live. A new discrimination case (`BDD-R5`) proves the guard reds when the only auth feature
   is made `@pending`; `BDD-R6` proves it passes when an auth feature executes; `BDD-R7` proves an
   untagged-but-pending `auth-rebuild` feature still reds, so the rule detects auth by PATH, not only
   the `@auth` tag (a new auth feature cannot dodge the live-surface rule by omitting the tag).
3. **The old-impl auth suite is retired.** All 20 old auth Vitest files are deleted, with their
   couplings (`raw-invoke-grandfather.json`, `auth-warn-snapshot.json` entries). `auth-prober.ts`
   (prober library, non-test) is kept, now orphaned by its deleted contract test — flagged as a
   dead-code follow-up, not silently removed in this change.
4. **New coverage, accurate to the latest design.** The executable settings-registry tests are
   strengthened to full strict + boundary discrimination (ASR-001..014). The live flows — sign in,
   sign up, confirm, password reset (request/complete), recovery link, sign out, session lifecycle,
   two-step, Google OAuth, and enumeration resistance — are authored as **committed `@pending` BDD**
   under `src/features/auth-rebuild/flows/**`, from the Decision Record (D-1..D-80) + the D-72 value
   registry. They are tracked in the datastore and go executable as each flow's rebuild lands (D-5).
   Where a draft scenario contradicts a later decision (D-68 backlog: 0845 vs D-63d; 0870/0881 vs
   D-67; guardian scenarios vs D-57) or an item is OPEN, it is listed in the feature header and
   deliberately NOT encoded — no guessed resolution.
5. **CLAUDE.md** is updated: the mandate to keep the (now deleted) lockdown contracts green is
   replaced by "keep the auth behavioural contract (the executable `auth-rebuild` BDD) green, and the
   guard keeps it live", with the transitional truth stated plainly (see Consequences).

**Pattern-decision record.** Forces: a wired auth feature must be able to prove itself in CI
`[observed: auth-settings-registry runs 6 cases]`; the owner retired the old suite and wants new
coverage tracking the latest design `[reported: owner, this session]`; the cutover must not create a
silent "no auth coverage" false-green `[inferred from D-50]`. Lifetime forces: 767 live users; 10+
flow rebuilds (PRs 06-22) each needing their spec present. Candidates: (a) delete the old `not @auth`
rule outright (auth fully normal) — rejected: loses the guard's protection against auth coverage
silently vanishing; (b) forbid any `@pending` `@auth` feature (auth must always be fully wired) —
rejected: blocks the incremental, pending-first rebuild the build order requires; (c) **invert the
rule to "≥1 auth feature executes"** — chosen: keeps a real, discriminating guard while allowing
incremental wiring. Failure/rot prevented: the auth contract going dark unnoticed. Security
trade-off: the enumeration/anti-takeover invariants are now captured as committed specs (D-30/D-12),
executable as flows land; no secret is encoded. Operational cost: the pending backlog grows (98
scenarios) — visible and tracked, not silent. Simpler alternative rejected: (a) above. Verify correct
application: `check-bdd-runner` rule 3 + `BDD-R5`/`BDD-R6`/`BDD-R7`. Real guarantee: the guard (fails closed on
a dark auth contract) + the strict cucumber runner (an unwired step is a hard failure).

## Consequences

- **Good:** the wired auth BDD executes in the blocking gate now; the auth contract can never silently
  drop to zero live coverage (guarded, with a discrimination test); the latest decided behaviour of
  every flow is captured in-repo as reviewable committed specs, replacing tests of the old design.
- **Trade-off / honest gap (the reason this is NOT yet "impossible to fail" for the live flows):**
  the retired suite was the executable regression net for the OLD, still-live `src/features/auth/**`
  flows (sign-in/up/reset/MFA) — one of its tests, `auth-flow-lockdown`, was written after a real
  incident that locked out ~55 members. The new executable coverage is the settings registry (inert);
  the live-flow coverage is `@pending` until each flow is rebuilt (PRs 06-22). So between now and each
  flow's cutover, a change to the OLD auth flow code has no executable gate. The rule-3 guard enforces
  that _an_ auth feature runs, which is necessary but NOT sufficient — it cannot tell "settings
  covered" from "login covered". Mitigation: changes to `src/features/auth/**` must be proven by a
  fresh repro (CLAUDE.md updated to say so), and the pending specs make the re-coverage worklist
  explicit and ordered.
- **Owner-accepted:** the wholesale retirement and the transitional gap were put to the owner three
  times in this session with the live-flow evidence, and confirmed each time.

## Verification

- `src/test/smoke/check-bdd-runner.smoke.test.ts` (BDD-R1..R7): real repo reconciles; drift reds;
  all-pending reds; **auth-dark reds (R5); auth-live passes (R6); untagged-pending auth-rebuild reds
  by path (R7)** — the inverted rule 3 discriminates by both tag and module path.
- `src/features/auth-rebuild/domain/settings/__tests__/auth-settings.registry.test.ts` (ASR-001..014):
  exact D-72 values, frozen, self-contract; every strict boundary (root / session / bounds) and both
  sides of each threshold (WCAG floor inclusive, backstop strict `>`, warning-lead strict `<`).
- `node scripts/ci/check-bdd-runner.mjs` → 26 features reconciled, 11 executable, auth contract live.
- `npm run test:bdd` → 21 scenarios pass; the 11 `@pending` flow features are skipped, not executed.
- `npm run typecheck` exit 0 after the deletions (no broken imports repo-wide).
- `npm run check:architecture`, lint, and `judge-arch` run before merge.

## Remaining

- As each flow slice lands (D-5), wire its `@pending` spec to step definitions and drop `@pending`;
  the rule-3 guard already holds the contract live meanwhile.
- Reconcile the D-68 backlog (draft scenarios that contradict later decisions) at the Notion source.
- Decide the fate of the orphaned `src/features/auth/testing/auth-prober.ts` (its only consumer, the
  contract test, was deleted) — remove it with the prober's own cutover or re-cover it.
- Resolve the OPEN items listed in each flow feature header before those scenarios are written.
