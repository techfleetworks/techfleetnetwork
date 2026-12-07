# auth-rebuild — the from-scratch auth rebuild (strangler)

This module is the ground-up rebuild of TFN auth (login, sign up, password reset,
sessions, MFA) decided in **ADR 20261106** (rebuild every layer above the database,
keep the same users and database, replace and delete the old code, switch flow by flow
behind a feature flag). The permanent decision record for the rebuild lives in Notion
("Auth Refactor Decision Tracking", D-1..D-80); this module is where that design becomes code.

## Status: foundation only — INERT in production

Nothing in `src/features/auth-rebuild/**` is wired into a live flow yet. The old auth
(`src/features/auth/**`, `src/lib/session-timeout-policy.ts`, the sign-in/up/reset UI) stays
the production code until each new flow is switched on behind its flag. So this module can
carry the **decided** settings and shapes without changing behaviour for the ~767 live users.

Build order follows the Build Plan (D-5): foundation first (the settings registry and the
reason-code list), then session refresh, then confirm, then the rest.

## Layers (ADR 20261106 — four layers, dependencies point inward only)

```
presentation → service → domain ← data-source
```

- `domain/` — the rules and values, no I/O, no framework. The settings registry lives here.
- `service/` — one command handler per use case (later slices).
- `data-source/` — one gateway per outside system (later slices).
- `presentation/` — thin screens + one state machine per flow (later slices).

## Shipped so far

- `domain/settings/auth-settings.schema.ts` — the single zod contract for auth settings (D-71).
- `domain/settings/auth-settings.registry.ts` — the one typed home for auth settings, with the
  decided D-72 session values, validated at load. Guarded by
  `scripts/ci/check-auth-rebuild-settings-single-source.mjs`.

## Queued (next slices)

- `domain/reason-codes/` — the one closed reason-code list, cause-tagged system/person/external
  (KPIs ADR / D-6). Needs the exact decided taxonomy before it is written.
- Rate-limit / lockout / captcha / password-policy settings added to the registry.
- Session store (hardened C, D-43), flows, state machines, gateways, UI, and the cutover flags.
