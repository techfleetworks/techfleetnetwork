# Arch review — Auth rebuild PR 10 (email sign-up command, Features 2.1 + 2.4)

- Date: 2026-12-13
- Ref: `feat/auth-rebuild-signup` (vs `origin/main` tip `01c4248a2`)
- Review mode: fresh-context subagent (general-purpose), relayed by `judge-arch`
- Verdict: **PASS** — 2 LOW findings (F1 dependency, F2 boundary), **both FIXED before commit**; 36 code cells observed clean after the fixes.
- ADR: `docs/adr/20261212-auth-rebuild-signup.md`

## Scope

Contract-first build of the **email** sign-up command. The owned **email-path** BDD scenarios authored as
**executable** cucumber (38 executable in `sign-up.feature`: 22 of ticket 2.1's 28, 7 of ticket 2.4's 17,
plus the 9 Feature-1.14 sign-up emission scenarios de-pended by this rebuild), plus the **pure** signup
decider, the pure input rules, the **sanctions** and **marketing** port interfaces, and the
`consent.noticeVersion` settings field it reads. Additive and **inert behind `auth_signup` (default OFF)**;
the Google path (PR 11), the edge function, the account+consent migration, the EmailOctopus/sanctions
adapters, and the React screens are deferred per the ADR to a realization slice. Notion-faithful scope
(verified from both ticket pages: 2.1 owns 28, 2.4 owns 17).

Code files reviewed (9): `domain/signup/signup-decider.ts`, `domain/signup/signup-rules.ts`,
`domain/signup/signup-messages.ts`, `domain/signup/__tests__/signup-rules.test.ts`,
`domain/ports/sanctions-screen.port.ts`, `domain/ports/marketing-subscribe.port.ts`,
`domain/settings/auth-settings.schema.ts`, `domain/settings/auth-settings.registry.ts`,
`features/step_definitions/auth-signup.steps.ts`. Non-code artifacts (acceptance/traceability):
`sign-up.feature`, `auth-settings-as-code.steps.ts`, `INDEX.md`, `bdd-index.json`, `requirement-map.json`,
`requirements-snapshot.json`, `emit-bdd-index.mjs`, the ADR.

## The four questions (matrix verdicts, 9 files × 4 = 36 cells)

- **Boundary** — cleared (1 low finding **F2**, FIXED). All sign-up decision logic (the security-first
  gate order, the account-state switch, the input rules, the role-strip) lives in `domain/signup` as pure
  value-returning functions. Ports declare interfaces only; step defs are test glue. **F2:** an orphaned
  `M-SET-NEW-PASSWORD` message was declared in the sign-up vocabulary but returned by no decider path and
  not declared by the confirm flow that actually renders it — **removed** (the decider expresses D-56
  purely via `actions.setPasswordAtConfirm` / `invalidatesEarlierPasswords`; the confirm flow owns that
  string).
- **Data ownership** — cleared. The decider owns the decision and its `actions`; `signup-messages.ts`
  **maps onto** the existing closed 19-code reason-code list (`weak_password`, `captcha_required`,
  `rate_limited`, `service_unavailable`, `unexpected` all pre-exist) and grows nothing;
  `consent.noticeVersion` is single-sourced in the settings registry; the decider has **no** marketing
  outcome field, so a subscribe failure can never block or roll back sign-up (recover/report).
- **Dependency direction** — cleared (1 low finding **F1**, FIXED). Grep battery clean: zero
  `request`/`response`/`session`/`cookie`/HTTP/`window`/`document`/`fetch`/`supabase`/`createClient`
  symbols in `domain/signup` or `domain/ports` (only doc-comment words and one test prose string). The
  decider imports only the settings registry, the rules, and message/reason types; `Date.now()` is
  **absent** — time enters as an injected `now`. **F1:** the decider's flattened sanctions enum shared the
  name `SanctionsOutcome` with the port's object-shaped type (a one-name-per-concept / D-6 drift at the
  fail-closed seam) — **renamed** to `ResolvedSanctions`; the port keeps `SanctionsOutcome`.
- **Error handling** — cleared. Every decider path returns a typed `SignupDecision` (no throw across a
  boundary, no swallow-to-`null`/`false`, no empty catch). The email-send-failure path **reports**
  (`outcome: "refused"` + `account_created` + the fail event + `compensateDelete: true`, the D-73
  rollback); sanctions **fail closed** (only `clear` passes); marketing is recover/report;
  `canonicalSignupEvent` throws loudly on an undeclared synonym; the schema/registry parse fails fast at
  module load (`.strict()`).

## Grep battery (run)

- `rg -i '(request|response|session|cookie|req.|res.|window|document|localStorage|fetch|supabase|createClient)' domain/signup domain/ports` → only doc-comment words + the test prose string `"a request carrying only the allowed fields"`; zero HTTP/DOM/DB symbols in logic.
- `rg '(catch{}|.catch(()=>|return null|false)' domain/signup domain/ports` → NO MATCHES (the only `throw` is `canonicalSignupEvent` failing loud on an unknown event).
- `rg decideSignup -l` → only the decider, `sign-up.feature`, `auth-signup.steps.ts`, the ADR — **no production/edge import** (inert; `auth_signup` has no flag row → OFF).
- Closed reason list: the 5 codes the decider/messages map to all pre-exist in `reason-codes.schema.ts`; the list is not grown; policy/validation refusals carry `null`, not a mislabeled KPI code.
- Sanctions fail-closed (`ctx.sanctions === "clear"`), role always `member` (`stripPrivilegedFields` reads keys not values; `roleGranted` hard-coded on the sole create path).

## Findings (both FIXED before commit)

### F1 — Duplicate exported type name `SanctionsOutcome` (dependency, low) — FIXED

The decider's flattened enum and the port's object-shaped type shared one name in one feature. Renamed the
decider's enum to `ResolvedSanctions` (the port stays the sole owner of `SanctionsOutcome`), with a
doc-comment naming the orchestrator's collapse as the realization-slice seam.

### F2 — Orphaned `M-SET-NEW-PASSWORD` message (boundary, low) — FIXED

Declared in the sign-up vocabulary but emitted by no decider path and absent from the confirm flow that
renders it. Removed from the sign-up vocabulary (key + text + reason map); two doc-comments remain that
correctly attribute the string to the confirm flow.

## Cleared nits

- No `default: assertNever` on the account-state switch — cleared: all 6 variants return, so TS2366 makes
  adding a variant a compile error; consistent with the precedent `confirm-code.ts`.
- Ports consumed by nothing yet — cleared: contract-first by design, matches the confirm precedent; the
  adapters are the deferred realization slice.

## Gates

- **Mechanical:** `arch-gate --changed` → PASS, 0 violations, exit 0 (re-run after the F1/F2 fixes).
- Typecheck `tsc --noEmit -p tsconfig.app.json` exit 0 (no signup errors); ESLint on changed `.ts` exit 0.
- `vitest domain/signup` 16/16; cucumber full run **150 scenarios / 742 steps** pass (incl. 38 executable
  sign-up scenarios); `check-bdd-runner` exit 0 (auth surface live); `check-auth-requirement-traceability`
  exit 0 (132 owner-decided across 6 tickets, snapshot matches, no rebuilt flow leaves a deferred
  scenario); `check-adr-number-collision` exit 0.

## Decision status

**D-51 verified DECIDED** (3/hr/address + 6/day ceiling + per-sender cap) — Task 3 is **not** blocked;
nothing is `@pending:D-51`. The decider models the budget-exceeded **outcome** (`M-EMAIL-BUSY` →
`rate_limited`); the per-send **limit values** are config-as-code in the realization slice. D-56, D-81
confirmed decided. Nothing invented; all open-vs-decided states verified against the Decision Tracking page.
