# 20261206 — Auth rebuild: a single zod-validated settings registry (D-71 / D-72)

- Status: Accepted — superseded **as the Feature 1.1 decision record** by [20261208-auth-rebuild-feature-1.1-settings-as-code](20261208-auth-rebuild-feature-1.1-settings-as-code.md) (2026-12-08). The registry pattern decided here (D-71 one zod contract, D-72 session values, the single-source drift gate, inert strangler) is **retained unchanged and extended** by that ADR; only the mis-anchoring of Feature 1.1 to D-71/D-72 and the session-only scope are corrected there. Feature 1.1's governing decisions are D-69/D-47/D-3/D-4.
- Date: 2026-12-06
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor Decision Tracking — D-71 (one zod contract), D-72 (session values); Build Plan Epic 1 (foundation first)
- Related: 20261106-auth-rebuild-keep-users (the from-scratch rebuild), 20261106-auth-domain-model (domain values live in one place), 0049-session-idle-timeout-single-owner (its VALUES are superseded by a later flagged slice, not by this one)

## Context

The audit's biggest root cause was settings drift (problem P1, 20 findings): auth settings
lived outside the code — in the Supabase dashboard — where they drift and nothing checks them
(the 8-digit-vs-6-slot confirmation-code break is the canonical example). The decision record
fixes this two ways: **D-71** makes one zod schema the single contract source for auth shapes
(types inferred with `z.infer`, no codegen), and **D-72** fixes the session-timeout values
(member idle 8 h, admin idle 30 min, warning 60 s, member absolute 30 days, admin absolute 8 h).

The from-scratch auth rebuild (ADR 20261106) needs a single typed home for these settings. The
current live values live in `src/lib/session-timeout-policy.ts` (60 min idle / 7 day absolute,
one audience, no admin/member split) and differ from D-72 on purpose. This module is built in a
new namespace (`src/features/auth-rebuild/`) and is inert in production (strangler), so it can
carry the decided values without changing behaviour for the ~767 live users.

## Decision

A **settings Registry** (Fowler, *PoEAA*) backed by a **single zod contract**:

1. **One contract (D-71).** `domain/settings/auth-settings.schema.ts` is the only shape for auth
   settings. The `AuthSettings` type is `z.infer` of that schema — no second shape, no codegen.
   The schema enforces invariants (durations are positive integer ms; a role's absolute bound
   exceeds its idle; the warning lead sits at or above the WCAG 2.2 timing floor and below the
   shortest idle).
2. **One home for the values (D-72).** `domain/settings/auth-settings.registry.ts` holds the
   decided values and `parse`s them against the contract at module load, so a wrong-shaped or
   out-of-range value fails at startup, never in a live flow. The export `AUTH_SETTINGS` is
   frozen; every consumer imports it.
3. **A drift gate.** `scripts/ci/check-auth-rebuild-settings-single-source.mjs` fails CI if any
   other file in the module hardcodes a duration or redeclares `AUTH_SETTINGS`. It is built on the
   shared scan harness (no hand-rolled walk) and has a discrimination test that neutralizes each
   rule and confirms the guard then reds.
4. **Inert / strangler.** Nothing wires `AUTH_SETTINGS` into a live flow in this slice. The old
   `session-timeout-policy.ts` stays the production owner of the live timeouts. Adopting the D-72
   values into live behaviour (and plumbing the admin/member split, which needs the server-side
   session store, D-43) is a later, feature-flagged slice with its own ADR **superseding ADR-0049's
   values**. This ADR does not change ADR-0049.

**Pattern-decision record.** Forces: one source of truth for every auth setting (settings drift,
P1) `[observed: audit P1, 20 findings]`; must not create a second live clock for session timeouts
(`src/lib/session-timeout-policy.ts` owns them and is guarded by ADR-0049)
`[observed: session-timeout-policy.ts:18-21, check-session-timeout-single-owner.mjs]`; must be
enforceable by a CI gate. Lifetime forces: every auth flow and the whole rebuild consume this;
767 → 10× users; audit/compliance want setting changes in version control. Candidates: bare
exported consts (today's style — no validation, no units, scatter), a class/DI container
(no second implementation, no runtime swap → YAGNI), or a zod-validated Registry. Decision:
the Registry. Failure/rot prevented: two homes drifting, and an unvalidated/typo'd duration
shipping. Security trade-off: settings-as-code (no dashboard-only values), no secrets in the
registry, session absolute bound keeps sessions bounded (OWASP). Operational cost: one extra
load-time parse (negligible); a new guard to maintain. Simpler alternative rejected: bare consts
— they are exactly what drifted. Adopt safely: new namespace, inert behind the strangler, no live
wiring. Verify correct application: the drift gate + its discrimination test, plus the registry
unit tests. Real guarantee: the zod parse (throws on bad value) + the `z.infer` types + the CI
drift gate.

## Consequences

- **Good:** one audited source of truth for auth settings; a bad value fails fast at load, not in
  a live flow; the decided D-72 values are captured in code now, reviewed, without touching prod.
- **Trade-off:** for the strangler window there are two session-setting homes — the live
  `session-timeout-policy.ts` and this inert registry. They use different identifiers, live in
  different modules, and each is kept single-source by its own guard, so they cannot be confused
  for one clock. The duplication ends when the session flow is cut over and the old module retires.
- **No prod regression:** nothing imports `AUTH_SETTINGS` in a live path, so behaviour for the 767
  live users is unchanged by this slice.

## Verification

- `src/features/auth-rebuild/domain/settings/__tests__/auth-settings.registry.test.ts` (ASR-001..008):
  the registry exposes the exact D-72 values, is frozen, satisfies its own contract; the schema
  rejects a below-floor warning lead, an absolute not beyond idle, a non-positive/non-integer
  duration, a too-long warning lead, and unknown keys.
- `src/test/smoke/check-auth-rebuild-settings-single-source.smoke.test.ts` (ARS-G1..G7): the guard
  passes a clean tree, catches a hardcoded duration / a raw ms literal / a redeclared `AUTH_SETTINGS`,
  fails closed on a missing root and on a zero-match tree, and passes the real repo.
- `npm run check:architecture`, `tsc`, and lint clean (run before merge).

## Remaining (foundation follow-on)

- The one closed reason-code list, cause-tagged system/person/external (KPIs ADR / D-6), in
  `domain/reason-codes/` — needs the exact decided taxonomy before it is written.
- Rate-limit, lockout, captcha, and password-policy settings added to the same registry + contract.
- The flagged value-adoption slice: wire the server session store (D-43), adopt the D-72 values into
  live behaviour, and supersede ADR-0049's values.
