# Arch review -- Auth rebuild PR 08 (confirm-email flow, Feature 2.2)

- Date: 2026-12-12
- Ref: `feat/auth-rebuild-confirm` (vs `origin/main` tip `c75ac11b1`)
- Review mode: fresh-context subagent (general-purpose), relayed by `judge-arch`
- Verdict: **PASS** -- 0 findings; 2 low nits cleared-with-reason; 24/24 code cells observed clean.
- ADR: `docs/adr/20261212-auth-rebuild-confirm.md`

## Scope

Contract-first build of the confirm-email flow: the 41 owned BDD scenarios authored as **executable**
cucumber (40 executable-green, `AUTH-BDD-0083` `@pending:D-25`), plus the **pure** confirm decider and
the settings fields it reads. Additive and **inert behind `auth_confirm` (default OFF)**; no edge
function, migration, or React wiring (deferred per the ADR to a later realization slice).

Code files reviewed (6): `domain/confirm/confirm-code.ts`, `domain/confirm/confirm-messages.ts`,
`domain/confirm/__tests__/confirm-code.test.ts`, `domain/settings/auth-settings.schema.ts`,
`domain/settings/auth-settings.registry.ts`, `features/step_definitions/auth-confirm.steps.ts`.
Non-code artifacts (acceptance/traceability): `confirm-signup.feature`, `INDEX.md`, `bdd-index.json`,
`requirement-map.json`, `requirements-snapshot.json`, the ADR.

## The four questions (matrix verdicts)

- **Boundary** -- cleared. All confirm decision logic (submit/resend deciders, input classification)
  lives in `domain/confirm` as pure value-returning functions. Step defs are test glue with no business
  rule of their own; settings live in `domain/settings`. Nothing in a handler or UI.
- **Data ownership** -- cleared. The decider owns the submit/resend decision and the next state.
  `confirm-messages.ts` **maps onto** the existing closed 19-code reason-code list
  (`email_not_confirmed`, `rate_limited`, `account_locked`, `service_unavailable` all pre-exist) and
  grows nothing. The settings registry is the single home for the new `code.*` values and the derived
  `CONFIRM_*_MS` (guard `check-auth-rebuild-settings-single-source` green).
- **Dependency direction** -- cleared. Grep battery clean: zero `request`/`response`/`session`/`cookie`/
  HTTP/`window`/`document`/`fetch`/React/supabase in `domain/confirm` or the step file. The decider
  imports only the settings registry and message types. `Date.now()` is **absent** -- time enters as an
  injected `now` parameter.
- **Error handling** -- cleared. Every decider path returns a typed decision (no throw across a
  boundary, no swallow-to-`null`/`false`, no empty catch). `canonicalConfirmEvent` throws loudly on an
  undeclared synonym (fail-closed report). Step-def `??` are test-world defaults, not production
  swallowing.

## Grep battery (re-runnable, from worktree root)

```
rg -i '(request|response|session|cookie|window|document|localStorage|fetch|axios)' src/features/auth-rebuild/domain/confirm
  -> only the word "request"/"wait window" in comments/test names; zero HTTP/DOM symbols
rg '(from .react|supabase|createClient)' src/features/auth-rebuild/domain/confirm
  -> NO MATCHES (no React, no Supabase client constructed)
rg 'catch{}|.catch(()=>|return (null|false);' src/features/auth-rebuild/domain/confirm features/step_definitions/auth-confirm.steps.ts
  -> NO MATCHES
rg '(\*1000|Ms|setTimeout|Date.now())' src/features/auth-rebuild/domain/confirm
  -> only CONFIRM_*_MS injected defaults + one /1000 ms->sec display conversion; Date.now() ABSENT
rg 'domain/confirm' src --glob '!**/auth-rebuild/**'  -> NO PRODUCTION IMPORTS (only importer is the step file)
node scripts/ci/check-auth-rebuild-settings-single-source.mjs      -> OK, 28 files, 0 violations, exit 0
node scripts/ci/check-auth-rebuild-reason-codes-single-source.mjs  -> OK, 28 files, 0 violations, exit 0
```

## Two nits (cleared with reason, not findings)

1. `CONFIRM_LOCKOUT_MS` (registry) is exported but currently unused -- pinned config for the deferred
   D-25 lockout slice. **KEEP**: a decided value pinned as config-as-code, the honest encoding of a
   surfaced-but-deferred decision rather than invented behaviour. Revisit if the hardening slice does
   not land.
2. D-72 canonically homes `code_try_limit`/`resend_wait_seconds` in the unbuilt Feature 1.11 limits
   registry, not `code.*`. **Does-not-matter-now**: recorded in the ADR as a deviation-with-reason with
   a move-when-1.11-lands plan. Documented, not silent.

## Surfaced, not invented

- `AUTH-BDD-0083` (hard 1-hour stranger lockout) stays `@pending:D-25`: the open owner sub-question. The
  member-protective decided part (7 wrong tries cancel the code; immediate resend) is executable
  (`0571`/`0572`).
- `lifetimeMinutes=60` vs canonical D-72 `code_lifetime=10` is flagged in the ADR Consequences as a
  settings-owner question. Boundary tests read the setting, so they hold either way; the PR does not
  change the merged value.

## Gates

- Mechanical: `npm run check:architecture` -> PASS, scanned 7 changed files, 0 violations, exit 0.
- `typecheck` (tsc --noEmit) exit 0; `eslint` changed `.ts` exit 0.
- `vitest src/features/auth-rebuild` -> 141/141 across 14 files.
- Cucumber `bdd` -> 106 scenarios / 429 steps pass, incl. 40 executable confirm scenarios.
- `check-bdd-runner` exit 0 (auth surface live); `check-auth-requirement-traceability` exit 0
  (87 scenarios across 4 tickets; snapshot matches).
