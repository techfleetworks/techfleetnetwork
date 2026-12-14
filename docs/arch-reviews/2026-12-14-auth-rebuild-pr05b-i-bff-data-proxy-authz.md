# Arch review — PR 05b-i: auth-rebuild BFF data-proxy authorization contract

- **Date:** 2026-12-14
- **Ref:** `feat/auth-rebuild-bff-data-proxy` (vs `origin/main`)
- **Review mode:** fresh-context subagent (`general-purpose`), dispatched and relayed by `judge-arch`; grep battery run; every ADR claim verified under grep.
- **Verdict:** **PASS** — full 5×4 matrix observed clean, **0 findings**, nothing to waive.

## Scope

The **authorization** half of the Full BFF proxy (ADR 20261118), built contract-first and **inert**, mirroring the 05a-i → 05a-ii split. This slice is the pure domain kernel, imported by no production module:

- `decideDataAccess(principal, rawOperation, policy)` — parse-then-authorize, **deny-by-default** over an explicit allowlist; a grant must name the `resource` and `action` AND include the already-authenticated principal's `audience`, else `err("not_authorized")`. Encodes Identity Propagation **control 4 — a valid proof is not permission**.
- `parseDataOperation` — the anti-corruption edge; a closed `read` | `write` action set; a malformed body → `err("malformed_operation")` **before** any policy runs.
- `data-access-reason.ts` — the security-event deny vocabulary, the structural **sibling of `session-reason.ts`**, deliberately separate from the CODEOWNERS-governed member-facing `domain/reason-codes/` list.
- `data-access-bff.feature` — 6 committed `@security` scenarios, feature-level `@auth @pending`, registered in `emit-bdd-index.mjs` + `INDEX.md` and correctly excluded from the executable set. The control is proven **executable now at the unit layer** (`authorize-data-access.test.ts`, 9 tests), per the repo's unit-layer-now pattern.

`DATA_ACCESS_POLICY` ships `Object.freeze([])` — empty, fail-closed, deny-all. Live data-reach, the edge endpoint, and the per-resource grants are **deferred to the P1-gated realization slice 05b-ii**. No cutover, no flag, no `bff_data_timeout` setting (correctly deferred to 05c per the registry's own note).

## Review matrix (5 changed code files × 4 questions = 20 cells, all cleared/`n/a` with evidence)

| File                                               | Boundary                                                                                  | Data ownership                                                                                              | Dependency direction                                                                                | Error handling                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `domain/data-access/data-access-reason.ts`         | cleared — pure closed `as const` vocabulary + type guard, in `domain/`                     | cleared — security-event vocabulary, NOT `REASON_CODES`, not smuggled into `domain/reason-codes/` (grep)   | cleared — zero imports                                                                               | n/a — value list + honest boolean guard, no failure path                                             |
| `domain/data-access/data-operation.ts`             | cleared — parse-then-authorize anti-corruption edge in domain                             | cleared — `DATA_ACTIONS` the single home of the closed verb set; resources deliberately not enumerated     | cleared — imports only `../result`; no request/response/zod/HTTP                                     | cleared (REPORT) — every refusal `err("malformed_operation")`, typed Result, fail-closed, no swallow  |
| `domain/data-access/authorize-data-access.ts`      | cleared — pure authorization decision, reusable by the 05b-ii seam (litmus met)           | cleared — `DATA_ACCESS_POLICY` the single allowlist, `Object.freeze([])`; does not duplicate the RLS rules | cleared — only `../result` + siblings + `type SessionAudience` (type-only, erased); decision carries no audience/credential (T6) | cleared (REPORT) — deny-by-default `err("not_authorized")`; parse error via `isErr`; no leaky oracle   |
| `domain/data-access/__tests__/…test.ts`            | cleared — unit proof at the layer that owns the control                                    | cleared — INJECTED test policy; production `DATA_ACCESS_POLICY` asserted empty                              | cleared — imports only vitest + the two modules under test                                           | cleared — disconfirming-first; exact whole-`Result` `toEqual` makes the T6 no-audience-leak executable |
| `scripts/ci/emit-bdd-index.mjs`                    | cleared — 5-line data addition to the `FEATURE_AUDIENCES` map, no logic                    | cleared — the feature→audience fact has one home; `INDEX.md` is its generated mirror, consistent           | n/a — build-script data, no import change                                                            | n/a — declarative data addition, no failure path                                                     |

Over/under-engineering: **none.** The policy store is a frozen array literal (a strategy/factory for a one-element-eventually list would be over-engineering — the ADR's pattern-selector record says so); no premature flag or `bff_data_timeout` setting; no under-engineering (the control lives in domain, not a future handler).

## Findings

**None.** 0 findings across all 20 cells.

The only pre-review defect was a **typecheck** failure (8 `tsc` errors that vitest's esbuild type-stripping did not surface): `if (!x.ok)` did not narrow `.error` access under `tsconfig.app/test`, plus a direct `DataAccessDecision → Record<string, unknown>` cast (TS2352). Fixed **before** the review ran — `authorize-data-access.ts` uses the repo's `isErr(parsed)` pattern (matching `verify-session.command.ts:137`), and the test was rewritten to exact whole-`Result` `toEqual` assertions (which also made the T6 guard executable rather than prose). Re-run: typecheck OK across all 3 projects (789/2/1133 files, 0 errors); vitest 9/9 pass.

## Grep battery (run)

1. `rg -ni '\b(request|response|session|cookie|req\.|res\.|window|document|localStorage|fetch|axios)\b' domain/data-access/` → all hits are prose comments or the type-only `import type { SessionAudience }`; no web object, no browser globals. **CLEAN.**
2. `rg -n 'catch\s*\(|catch\s*\{|return null|return false|\.catch\('` on `domain/data-access/` → **No matches.** Every path returns a typed `Result`. **CLEAN.**
3. `rg -n 'zod|z\.' domain/data-access/` → 2 hits, both comments documenting the deliberate absence (edge-mirrorable, ADR 20261207). **CLEAN.**
4. `rg -n 'not_authorized|malformed_operation' src/ supabase/` → exactly 4 files, all in `domain/data-access/`; absent from `domain/reason-codes/` and `supabase/`. Single home. **CLEAN.**
5. Inertness: `rg` for every exported symbol + `data-access/` over `src/`+`supabase/` → every reference is inside the module's own files or its `__tests__`; **zero production importers.** **CLEAN.**

## Gates

- **Mechanical (`arch-gate --changed`):** PASS — 6 changed code files scanned, 0 violations, exit 0 (re-run on the final staged set).
- **Other:** typecheck exit 0 (3 projects, 0 errors); vitest `authorize-data-access.test.ts` 9/9; `check-bdd-runner` exit 0 (34 features; `@pending` feature registered + excluded); `check-auth-requirement-traceability` exit 0 (6 new `@pending` `@security` scenarios correctly exempt from the owner-id rule); `check-auth-rebuild-settings-single-source` + `check-auth-rebuild-reason-codes-single-source` exit 0 (0 violations each); `check-adr-number-collision` exit 0; prettier `--check` on the 6 touched files clean. (A Bash-tool run hit a Cygwin fork error — exit 127 — twice; environment flakiness, not a gate failure; gates re-run clean.)

## Honest limit

All verdicts are static-read + grep `observed` on the working tree as of 2026-12-14. The end-to-end guarantee (no data call reaches Supabase except through this kernel with the **narrow Postgres role D-4**) is `not-assessed` and correctly deferred to 05b-ii, which is **gated on the owner/infra P1 (spike 13.1) provisioning** — not a defect of this inert slice.
