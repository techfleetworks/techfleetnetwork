# Architecture review — Auth rebuild PR 01: settings registry

- **Date:** 2026-12-06
- **Change ref:** `feat/auth-rebuild-foundation` (vs `origin/main`)
- **Scope:** Config-as-code settings registry for the new `src/features/auth-rebuild/` module (decisions D-71 single zod contract, D-72 session-timeout values). Inert strangler foundation — nothing wired to a live flow.
- **Review mode:** fresh-context subagent (general-purpose), relayed by `judge-arch`.
- **Verdict:** **PASS** — matrix complete (11 files × 4 questions), 0 findings, 2 low nits cleared-with-reason.

## Matrix (file × question)

All 44 cells `cleared` or `n/a` with evidence. Summary per question:

| Question | Verdict |
|---|---|
| Boundary placement | **cleared** — schema + values live in `domain/settings`; no logic in a handler/UI; nothing wired to a flow (inert). |
| Data ownership | **cleared** — registry owns the D-72 values on a *disjoint* identifier set (`idleMs`/`absoluteMs`/`warningLeadMs` under `session`). It deliberately does **not** redeclare `SESSION_IDLE_TIMEOUT_MS` / `SESSION_ABSOLUTE_TIMEOUT_MS` / `SESSION_IDLE_WARNING_MS`, which stay owned by `src/lib/session-timeout-policy.ts`. A different, inert model — not a mirror. |
| Dependency direction | **cleared** — schema imports only `zod`; registry imports only its own schema. No `request`/`response`/`session`/`cookie`/`window`/`document`/`localStorage`/React/`fetch` anywhere in `domain/`. |
| Error handling | **cleared** — `authSettingsSchema.parse()` throws at module load (fail-fast report at startup). No empty catch, no `return null/false`, no console swallow. Guards use the shared `_guard.mjs` (fail-closed / zero-scan). |

## Grep / execution battery (evidence, run live)

1. `rg -i "(request|response|session|cookie|window|document|localStorage|react|fetch)" src/features/auth-rebuild/domain/` → only `session` as a field name + test strings; zero web/DOM/framework imports.
2. Empty-catch / `return null|false` / console-swallow grep over `src/features/auth-rebuild` → **No matches**.
3. `rg "SESSION_IDLE_TIMEOUT_MS|SESSION_ABSOLUTE_TIMEOUT_MS|SESSION_IDLE_WARNING_MS" src/features/auth-rebuild` → 2 hits, both inside the registry's explanatory comment stating it deliberately does not redeclare them.
4. `node scripts/ci/check-auth-rebuild-settings-single-source.mjs` → `OK — 2 files scanned, 0 violations`, exit 0.
5. `node scripts/ci/check-session-timeout-single-owner.mjs` → `OK — 749 files scanned, 0 violations`, exit 0 (ADR-0049 single owner intact with the new module present).
6. `npx vitest run auth-settings.registry.test.ts check-auth-rebuild-settings-single-source.smoke.test.ts` → 2 files / 15 tests passed (ASR-001..008 unit + ARS-G1..G7 discrimination).

## Nits cleared-with-reason (low)

- **`DeepReadonly<T>` + `deepFreeze` for a single consumer** (`auth-settings.registry.ts`): KEEP. Enforces a real immutability invariant that shallow `Object.freeze` would miss; pinned by regression test ASR-002 and justified in the ADR. Not speculative abstraction (no factory/manager/interface).
- **Guard Rule B bans any `* 1000` outside the settings files, module-wide** (`check-auth-rebuild-settings-single-source.mjs`): does-not-matter-now. The module is 3 source files today; revisit only if a consumer legitimately needs a non-duration `* 1000` (bytes, percent).

## Gates

- **Mechanical (arch-gate):** `node scripts/ci/arch-gate.mjs --changed` → PASS, 2 files scanned, 0 violations, exit 0.
- **Typecheck:** exit 0.
- **Lint:** blocked by an `@eslint/config-array` nested-`minimatch` tooling bug (`expand is not a function`) that fires on any invocation in this environment — environment-only, not a code defect. Deferred to CI's `eslint .`.

Generated from `docs/arch-reviews/log.jsonl` entry 6.
