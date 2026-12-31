# Arch review — Auth rebuild PR 11 (Google sign-up command, Features 2.3 + 2.4 Google-path)

- Date: 2026-12-13
- Ref: `feat/auth-rebuild-signup-google` (authored on PR 10 tip `c30442136`, rebased onto `origin/main` `d49444fcd` once PR 10 (#559) merged)
- Review mode: fresh-context subagent (general-purpose), relayed by `judge-arch`
- Verdict: **PASS** — the four questions observed clean across every changed code file; 3 advisory findings (2 LOW docs, 1 INFO), the two LOW **fixed before commit**; no architectural violation.
- ADR: `docs/adr/20261213-auth-rebuild-signup-google.md`

## Scope

Contract-first build of the **Google** sign-up path. The owned **2.3** + **Google-path 2.4** BDD scenarios
authored as **executable** cucumber (35 executable in `google-oauth.feature`: 27 of ticket 2.3's 30, 8 of
ticket 2.4's Google-path), plus two **pure** deciders, the Google OAuth **port** interface, the Google
message/event/reason vocabulary, and the `oauth.attemptLifetimeMinutes` setting it reads. Additive and
**inert** (no production importer, no cutover flag yet); the edge orchestrator, the React return page, the
session store, and the admin auth-events view are deferred per the ADR to a realization slice. Notion-faithful
scope (ticket 2.3 owns 30; 2.4's Google-path = 8).

Code files reviewed (8): `domain/signup/google-decider.ts`, `domain/signup/google-messages.ts`,
`domain/ports/google-oauth.port.ts`, `domain/signup/__tests__/google-decider.test.ts`,
`domain/signup/signup-rules.ts` (changed — parameterized strip), `domain/settings/auth-settings.schema.ts`
(changed — `oauth`), `domain/settings/auth-settings.registry.ts` (changed — `oauth` + `OAUTH_ATTEMPT_LIFETIME_MS`),
`features/step_definitions/auth-google.steps.ts`. Non-code artifacts (acceptance/traceability):
`google-oauth.feature`, `auth-settings-as-code.steps.ts`, `INDEX.md`, `bdd-index.json`, `requirement-map.json`,
`requirements-snapshot.json`, `emit-bdd-index.mjs`, the ADR.

## The four questions (matrix verdicts, 8 files × 4 = 32 cells)

- **Boundary** — cleared. Both deciders are pure, value-returning, with injected `now`; all gate logic (the
  security-first return-leg order, the identity-resolution switch, the finish-leg safety order, the role-strip)
  lives in `domain/signup`. The port declares an interface only; `google-messages` is pure vocab tables; step
  defs are test glue. **INFO (F3, no change):** the finish-leg safety _sequence_ is hand-inlined just as the
  email decider inlines its own — consistent with the per-decider pattern (no shared `runSafetyGates`), a latent
  drift risk worth an `arch-encode` rule only if a third path repeats the sequence.
- **Data ownership** — cleared (1 LOW finding **F1**, FIXED). `decideGoogleFinishJoining` **reuses** the email
  predicates (`requiredConsentMet`, parameterized `stripPrivilegedFields`) rather than copying; `google-messages`
  **maps onto** the existing closed 19-code list (`service_unavailable` pre-exists) and grows nothing — CSRF/
  cancel refusals carry `null`, tracked by event; `OAUTH_ATTEMPT_LIFETIME_MS` is derived in the **one** registry
  (the sole home for a `*Ms` conversion). **F1:** a docstring in `google-messages.ts` claimed the unverified-email
  refusal reused `email_provider_unverified`, but the code maps it to `M-GOOGLE-ERROR` → `service_unavailable`
  (told apart by the activity event) — **corrected the comment** (the code was already self-consistent).
- **Dependency direction** — cleared. Grep battery clean: zero `request`/`response`/`session`/`cookie`/HTTP/
  `window`/`document`/`fetch`/`supabase`/`createClient` symbols in `domain/signup` or `domain/ports` (only
  doc-comment words). The decider imports only the settings registry, the rules, and message/reason types; the
  **port does not import the decider** (direction correct — the decider consumes pre-collapsed outcomes, the
  port is the forward-declared contract the realization slice implements); `Date.now()`/`Math.random()` are
  **absent** — time enters as injected `now`.
- **Error handling** — cleared. Every decider path returns a typed decision (no throw across a boundary, no
  swallow-to-`null`/`false`, no empty catch). The return leg **refuses** a CSRF/old/foreign/empty/unverified
  return (report); the finish leg **fails closed** on sanctions/age and on a safety-service _error_ (distinct
  `M-SERVER-ERROR` vs `M-SAFETY-BLOCK`, both → no account); `canonicalGoogleEvent` throws loudly on an
  undeclared synonym; the schema/registry parse fails fast at module load (`.strict()`, bounded `[1,60]`).

## Grep battery (run)

- `rg -i '(request|response|session|cookie|req.|res.|window|document|localStorage|fetch|supabase|createClient)' domain/signup domain/ports` → only doc-comment words; zero HTTP/DOM/DB symbols in logic.
- `rg '(Date.now|new Date|Math.random)' google-decider.ts google-messages.ts google-oauth.port.ts` → NO MATCHES (`now` injected via `GoogleReturnContext.now` / `GoogleFinishContext.now`).
- `rg 'google-decider|google-messages|google-oauth.port|decideGoogle|GoogleOAuthPort' src supabase` → the trio's own files + its `__tests__` + one **doc-comment** in `signup-rules.ts`; live importers only `auth-google.steps.ts` (a step def) and the vitest test — **no production/edge import** (inert; no cutover flag row → OFF).
- Closed reason list: `reason-codes.schema.ts` **untouched**; `GOOGLE_MESSAGE_REASON` maps only to `service_unavailable` or `null`; the list is not grown.
- `stripPrivilegedFields` parity: signature `(rawKeys, allowed = ALLOWED_SIGNUP_FIELDS)`; `decideSignup` still calls it one-arg, so PR 10 behaviour is unchanged; the Google leg passes `ALLOWED_GOOGLE_JOIN_FIELDS`. Role always `member` on the sole create path (D-45).

## Findings

### F1 — Docstring named a reason-code the code does not use (data-ownership, LOW) — FIXED

`google-messages.ts` claimed the unverified-email refusal reused `email_provider_unverified`; in fact it
surfaces `M-GOOGLE-ERROR` → `service_unavailable` and is told apart by its activity event
(`google_email_unverified` / `google_no_email`). Corrected the comment; no code change (the mapping was already
honest, and the closed list is not grown).

### F2 — ADR mislabeled the email command as "PR 11" (docs, LOW) — FIXED

The ADR "Related" section and stacking note called the email command PR 11. Corrected to PR 10, and the
stacking narrative updated to reflect that PR 10 merged (#559) and this PR rebased onto `main`.

### F3 — Safety-gate order is a parallel re-implementation (boundary, INFO) — no change

The predicates are reused, but the _sequence_ is inlined in each decider with no mechanical guard tying the
two orders together. Consistent with the established per-decider pattern; flagged as a latent drift risk —
extract a shared ordered-gate helper (or an `arch-encode` rule) only if a third path (e.g. login) repeats it.

## Cleared nits

- The `google-oauth.port` consumed by nothing yet — cleared: contract-first by design, matches the sanctions/
  marketing port precedent; the adapter is the deferred realization slice.
- `oauth.attemptLifetimeMinutes` = 10 — cleared as a flagged **proposed** config value (the bounded window is
  decided by D-46; only the minutes is a tunable), config-as-code in the one registry, surfaced to the owner.

## Gates

- **Mechanical:** `npm run check:architecture` (`arch-gate`) → **PASS**, 0 violations, exit 0.
- Typecheck `tsc --noEmit -p tsconfig.app.json` exit 0; ESLint on changed `.ts` `--max-warnings=0` exit 0.
- `vitest google-decider` 26/26; full `auth-rebuild` vitest 184; cucumber full run **191 scenarios / 986 steps**
  pass (incl. 35 executable Google scenarios); `check-bdd-runner` exit 0 (auth surface live, 147 executable);
  `check-auth-requirement-traceability` exit 0 (162 owner-decided across 7 tickets, snapshot matches, no rebuilt
  flow leaves a deferred scenario); `check-auth-rebuild-reason-codes-single-source` + `-settings-single-source`
  exit 0; `check-adr-number-collision` exit 0.

## Decision status

**D-46 verified DECIDED** (2026-11-08) — server-side PKCE, state bound to the starting browser, no browser code
exchange, opaque device-bound session (D-43). The ticket-2.3 prose still reads "waits on D-46" — **STALE**,
flagged to the owner; this PR builds to the decided architecture. **D-12, D-43, D-18, D-45, D-57, D-58, D-76**
confirmed decided. Nothing invented; all open-vs-decided states verified against the Decision Tracking page.
`oauth.attemptLifetimeMinutes` (10 min) is the one **proposed** config value pending owner confirmation.

## Note — the review was run on the pre-tag feature file

The judge-arch subagent reviewed the working tree before the Notion per-scenario tags were injected into
`google-oauth.feature`. The tag injection (and a repair of a tooling bug that had bloated 6 `@pending` tag lines
with escaped export text) changed only test/spec metadata — `n/a` to the production gate — and all BDD gates are
green after it. The production code the matrix covers is unchanged bar the F1 doc-comment fix.
