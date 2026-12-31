# Arch review — PR 08b: confirm-email D-25 ruling ("lock the code, not the member")

- **Date:** 2026-12-12
- **Ref:** `feat/auth-rebuild-confirm-lockout` (vs `origin/main` c5ebfb979)
- **Review mode:** fresh-context subagent (general-purpose), relayed by `judge-arch`
- **Verdict:** **PASS** — 0 four-questions findings across 12 code cells; 2 advisory copy/comment notes surfaced and **fixed in this PR**.

## Scope

Follow-up to #557. The owner ruled the open D-25 stranger-lockout sub-question on 2026-12-12:
**"lock the code, not the member."** After the try limit the submitted code is locked (over-limit submit
shows **M-TOO-MANY**, refused before the identity engine even for the right code), but the member is never
locked out — a resend always issues a fresh code immediately (try count reset), bounded only by the resend
wait + per-address caps (D-51). No account/flow-level lockout. `AUTH-BDD-0572` (immediate resend) stands.

The merged decider already did "cancel the code + allow immediate resend", so the change is minimal: the
over-limit **message** `M-CODE-FAIL` → `M-TOO-MANY`, `AUTH-BDD-0083` un-`@pending` + executable, and the
forced `0571/0581` message reconciliation. `decideResend` is unchanged from main (comment-only in the diff).

## Review matrix (3 code files × 4 questions = 12 cells, all cleared)

| File                    | Boundary                                                                   | Data ownership                                                                                                                             | Dependency direction                                                         | Error handling                                                                                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `confirm-code.ts`       | cleared — one message literal in the pure decider; no rule in a handler/UI | cleared — mapping single-sourced in `confirm-messages.ts`; M-TOO-MANY already maps to the existing `account_locked`; closed list not grown | cleared — grep battery empty; no new import; `now` injected; no `Date.now()` | cleared — over-limit path still REPORTS (refuses before engine, `sentToEngine=false`, records `code_try_limit_reached`); only the message changed                                                                              |
| `confirm-code.test.ts`  | cleared (unit test of domain in isolation)                                 | cleared                                                                                                                                    | cleared (imports domain only)                                                | cleared — asserts M-TOO-MANY + `sentToEngine=false` + lock-the-code-not-the-member (resend after limit → `sent`, tries 0)                                                                                                      |
| `auth-confirm.steps.ts` | cleared (test glue; mutates only the World)                                | cleared                                                                                                                                    | cleared (drives `submitCode`/`decideResend`, no transport)                   | cleared & **improved** — "not sent to the identity engine" now asserts the engine-reach fact (`lastSentToEngine === false`), decoupled from the message (0571 shows M-TOO-MANY, 0587 shows M-CODE-FAIL; both share "not sent") |

Over/under-engineering: **right-sized** — a one-literal behavioural edit plus comment/spec/test reconciliation;
no lock machinery, timer, field, parameter, or import added for a ruling that explicitly requires none.

## Key verifications (all proven by diff / re-runnable)

1. **Over-limit security preserved** — step 3 still refuses before the engine and records
   `code_try_limit_reached`; only the member-facing message changed.
2. **"Lock the code, not the member" correct** — `decideResend` unchanged (comment-only hunk); an over-limit
   code is dead (M-TOO-MANY) yet a resend right after the limit still returns `sent`, tries reset. No
   resend-blocking, no `lockedUntil`, no new param/import.
3. **Steps assertion strictly better** — asserting the engine-reach fact (not a message) is correct; each
   message is still separately asserted.
4. **0571/0581 reconciliation forced, not scope creep** — the pure decider returns one message per state;
   "0083 as written" (M-TOO-MANY) forces the same over-limit state's message for 0571/0581.
5. **Anti-enumeration / D-30** — M-TOO-MANY vs M-CODE-FAIL reveals rate-limit/lock state, not account
   existence (reachable only by a party already driving tries against a known pending confirm).
6. **Inert** — no new Supabase client; flag OFF; no production route imports `domain/confirm`.

## Advisory notes surfaced by the review — both FIXED in this PR

- **A** (`confirm-messages.ts:43`): the M-TOO-MANY member copy read "ask for a new one **later**", which
  contradicts the ruling (immediate resend) and 0083's "right away". → Copy now
  _"Too many tries, so this code is locked. Ask for a new one to keep going."_
- **B** (`confirm-messages.ts:32`): trailing comment still said "(D-25 — @pending behaviour)". → Updated to
  cite the D-25 ruling.

(The copy/comment edit is a display-string + comment change with no four-questions impact: no logic, no
mapping change; M-TOO-MANY still maps to the pre-existing `account_locked`.)

## Gates

- **Mechanical:** `node scripts/ci/arch-gate.mjs --changed` → PASS, 8 changed files, 0 violations, exit 0.
- **Other:** typecheck exit 0; eslint changed `.ts` exit 0; vitest `domain/confirm` 23/23; cucumber
  107 scenarios / 434 steps (all 41 confirm, 0083 executable); `check-bdd-runner` exit 0 (82 executable,
  auth surface live); `check-auth-requirement-traceability` exit 0 (51 executable / 36 deferred, snapshot
  matches); `bdd-index.json` byte-identical; both single-source guards 0 violations.
