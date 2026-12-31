# 20261207 — Auth rebuild: one closed, cause-tagged reason-code list (D-6 / D-41 / D-70)

- Status: Accepted
- Date: 2026-12-07
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Feature 1.9 "Reason code list"; Decision Tracking D-6 (cause split), D-41 (collapse the 19-vs-18 lists), D-70 (KPI registry deferred, reason list kept), D-74 (no KPI/load testing in MVP); Auth KPIs ADR (20261106)
- Related: 20261206-auth-rebuild-settings-registry (the sibling foundation slice and single-source pattern), 20261106-auth-rebuild-keep-users (the from-scratch rebuild), 20261108-auth-activity-log (the event store that will carry these codes + cause tags)

## Context

The audit found the same failure labelled differently in different places, and some failures
guessed or swallowed, so a count cannot be trusted and a real problem hides as "unknown" (Vision
Board problems P3/P9). Two in-repo lists express the failure vocabulary today: the 19-code
identity-engine list (`src/features/auth/domain/auth-codes.ts`, `AUTH_ERROR_CODES`) and the 18-code
auth-broker list (`supabase/functions/auth-broker/schemas.ts`, `AUTH_ERROR_CODE`). The broker 18 is
a strict subset of the domain 19 (the domain list adds `account_exists`)
`[observed: both files read 2026-12-07; broker enum = 18 entries, domain = 19]`.

The decision record settles the shape: **D-6** splits failures by cause — our system, the person,
or an outside service — and makes an unknown failure count as our system, so a new or hidden failure
can only make the numbers look worse, never better. **D-70** defers the KPI registry (meters, goals,
gate levels) to the later observability refactor and keeps Feature 1.9 as the reason-code list only;
the Vision Board KPI tables remain the KPI source until then. **D-74** keeps all KPI collection and
load/performance testing out of the MVP (the only MVP verification is the per-push CI checks).

## Decision

One **closed, cause-tagged reason-code list**, owned by the rebuild domain, mirroring the settings
registry's single-source pattern (schema + frozen registry + a drift gate):

1. **One closed list (TR-1/TR-7).** `domain/reason-codes/reason-codes.schema.ts` declares the closed
   set `REASON_CODES` (the 19-code domain superset) and the `reasonCodeSchema` zod enum. An off-list
   code fails `.parse`. This file declares the NEW rebuild identifiers (`REASON_CODES`/`ReasonCode`),
   never the old `AUTH_ERROR_CODES`, so the old single-owner guard stays satisfied.
2. **One message + one cause per code (TR-2/TR-3).** `reason-codes.registry.ts` holds one entry per
   code — exactly one member-facing message and exactly one cause tag (`system`/`person`/`external`).
   It is `parse`d against the contract at module load and deep-frozen, so an incomplete list, a
   duplicate, a missing message, or a bad tag fails at startup, never in a live flow. The catch-all
   `unexpected` is pinned to cause `system` by the schema (TR-2: unknown counts as our system).
   Screen text is served from `REASON_CODE_MESSAGES`, keyed by code; auth screens never carry copy.
3. **A safe default (TR-7/TAC-6).** `reason-codes.mapping.ts` maps any arbitrary label — an old
   dropped code, an upstream GoTrue string, `null` — to a guaranteed closed-list code, defaulting to
   `unexpected` (cause `system`). Feature 1.3 (a later PR) maps each identity-engine error through here.
4. **A single-source gate (TR-5).** `scripts/ci/check-auth-rebuild-reason-codes-single-source.mjs`
   (critical lane, auto-wired via the derived matrix) fails CI if any other file in the module
   redeclares the list / a derived map or hand-rolls a second `z.enum` of reason codes. Built on the
   shared scan harness; a discrimination smoke test neutralizes each rule and confirms the guard reds.
5. **Owner review of cause tags (TR-6/TAC-5).** `.github/CODEOWNERS` assigns
   `domain/reason-codes/` to the owner, so adding a code or changing a cause tag requires owner
   review (a wrong tag would hide a system failure). Making this a merge block requires enabling
   "Require review from Code Owners" in branch protection — an owner repo-settings action.
6. **Deferred (D-70).** No KPI registry file and no gate-levels-from-registry here (Tasks 1 & 3). The
   one owned scenario (AUTH-BDD-0928, alert levels) stays a committed `@pending` spec.

**Pattern-decision record.** Forces: one closed vocabulary with one message + one cause per code,
many consumers, cause-tag changes are security-sensitive `[observed: Notion 1.9 TR-1..TR-8; two
in-repo lists]`. Lifetime forces: every rebuilt auth flow (PRs 06–22) and the activity log (1.14)
consume this; the later KPIs split on the cause tag. Candidates: a bare `const[]` union (no load-time
completeness/cause invariant, no owner-review hook), a class/DI (no runtime swap → YAGNI), or the
zod-schema + frozen-registry + drift-gate triple. Decision: the triple (same as settings). Failure/rot
prevented: the same failure wearing different labels, an untagged failure hiding as "unknown", and a
second drifting copy. Security trade-off: unknown ⇒ system (fail-safe for the KPIs); messages carry no
secrets/PII; owner-review gate on cause tags. Operational cost: one load-time parse + one guard to
maintain. Simpler alternative rejected: a bare union — exactly what drifted into two lists. Adopt
safely: new namespace, inert (no live screen wired yet; rebuild screens consume later). Verify: the
registry unit tests + the drift gate's discrimination test + the executable BDD. Real guarantee: the
zod parse (throws on an incomplete/off-list/untagged list) + the `z.infer` types + the CI drift gate.

## Consequences

- **Good:** one audited source of failure reasons and messages; counts mean the same thing
  everywhere; a new/hidden failure can only look worse, never better; screen text has one home.
- **Trade-off (strangler):** during the rebuild window the old `AUTH_ERROR_CODES` (19) and
  `AUTH_ERROR_CODE` (18) lists still exist in frozen old code. The new list is the canonical one and
  the mapping is the bridge; the old lists retire as their consumers (Feature 1.3, the flows) are
  cut over. The new list uses different identifiers in a different module, each single-source-guarded.
- **No prod regression:** nothing wires `REASON_CODE_MESSAGES` into a live screen in this slice.

## Verification

- `src/features/auth-rebuild/domain/reason-codes/__tests__/reason-codes.registry.test.ts`
  (RC-001..014): completeness/one-message/one-cause; deep-frozen; rejects a dropped/duplicate/off-list
  code and an untagged entry; pins `unexpected` to `system`; the closed list equals the domain 19 and
  is a superset of the broker 18; off-list/null maps to `unexpected`.
- `src/test/smoke/check-auth-rebuild-reason-codes-single-source.smoke.test.ts` (RCG1..7): the guard
  passes a clean tree, catches a redeclared list / derived map / second `z.enum`, fails closed on a
  missing root and a zero-match tree, and passes the real repo.
- `src/features/auth-rebuild/domain/reason-codes/reason-codes.feature` (executable @auth): one
  message + one cause per code; a bad list fails at load; an unknown label maps to `unexpected`/system;
  the single-source gate reds on a second list. AUTH-BDD-0928 is committed `@pending` (deferred, D-70).
- `npm run check:architecture`, `tsc`, lint, `check-bdd-runner`, `check-guards-wired`,
  `check-guard-has-test` all clean (run before merge).
