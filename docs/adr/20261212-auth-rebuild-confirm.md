# 20261212 — Auth rebuild: the one confirm-email flow (Feature 2.2, PR 08)

- Status: Accepted
- Date: 2026-12-12
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — "2.2 Confirm my account" (Build Order 18); Use Cases, BDD, and Flow Charts (the 41 owned scenarios); Decision Tracking D-11, D-21, D-25, D-30, D-37, D-47, D-51, D-56, D-65, D-72, D-73.
- Related: 0064-code-based-signup-confirmation (the click-to-confirm page class this reuses, D-11), 20261208-auth-rebuild-feature-1.1-settings-as-code + 20261206-auth-rebuild-settings-registry (the code-length/lifetime owner this consumes and extends), 20261208-auth-rebuild-reason-codes (the closed list this maps to without growing), 20261108-auth-activity-log + 20261207-auth-activity-log-foundation (the `event`/`record_event` surface D-65 writes to), 20261208-auth-flow-state-machine (the FlowMachinePort the UI narrows), 20261208-auth-cutover-flags (the `auth_confirm` switch), 20261206-auth-rebuild-test-cutover (the executable-BDD contract this adds to).

## Context

Confirmation is the single largest loss of new members the audit measured: 36 of 90 email sign-ups in 30
days were never confirmed, and none of the 36 ever signed in (D-1). The root cause is **HB-3** — the code
length was 8 in the dashboard while the confirm box accepted 6, so a correct code could never be typed — plus
codes created/replaced by more than one path (BUG-1/3, NEW-4) and a replaced code shown as "expired" (BUG-2).

D-5 puts confirm (Feature 2.2) right after the session foundation in the build order. The decided shape is:
one confirm flow that typing a code and clicking a link **both share** (D-11/D-21), so the two paths cannot
drift; the code length comes from **one setting** (D-37: 8 digits, fixing HB-3); seven wrong tries cancel the
code (D-25); only the newest code works and no background job replaces a code (D-21/D-82); one code confirms
**once** (TOCTTOU); a resend has a clear wait (D-72: 60 s) and per-address caps (D-51); every step records a
cause-tagged event with one request id, no secrets, emails hashed (D-65); and the member-facing responses are
constant across account states (D-30). 41 owner-decided scenarios on the Use Cases page specify this.

What exists already: the cutover flag key `auth_confirm` (PR 04), the settings registry with `code.length`
(8) and `code.lifetimeMinutes` (PR 01), the closed reason-code list (Feature 1.9), the activity-event schema
with the `email_confirmation` flow (Feature 1.14), the FlowMachinePort (PR 04), and the committed **@pending**
confirm spec placeholder. What did **not** exist: the confirm decision logic, the confirm operational values
(try limit, resend wait, lockout), the member-facing message vocabulary, and executable coverage.

The owner's explicit priority for this PR: the Notion BDD must become **executable** CI checks, not prose.

## Decision

Build the confirm flow **contract-first and inert**, behind `auth_confirm` (default OFF; no production route
imports it — the PR 04/05a pattern). This PR (08) ships the tested contract; the server I/O realization is a
follow-on slice (below), exactly as 05a split contract from realization.

1. **One pure decider owns every confirm decision** (`domain/confirm/confirm-code.ts`, `Result`/value-returning,
   no I/O). `checkCodeInput` classifies the box against the one `code.length` (empty / incomplete / ready /
   overflow — a too-long paste is never truncated, D-64/0064). `submitCode(state, raw, now, …)` decides a
   submission security-first: empty/incomplete never count and never reach the engine; a consumed code is
   refused (single-use); at the try limit the code is cancelled before the engine; overflow counts as one wrong
   try; an expired code is refused; a wrong code counts one try; the right code confirms and consumes.
   `decideResend(state, now, …)` enforces the 60 s wait, issues the newest code (tries reset), and returns the
   same neutral M-CHECK-EMAIL for an already-confirmed account (D-30). Every time-dependent decision takes an
   injected `now`, so expiry/wait/limit are proven deterministically.
2. **Length, lifetime, try limit, resend wait, and lockout are ONE setting each** (`code.{length, lifetimeMinutes,
tryLimit, resendWaitSeconds, lockoutMinutes}` in the auth-settings registry; derived `CONFIRM_*_MS` in the
   one settings file). The UI slot count, the email, and the engine all read `code.length`, so HB-3 cannot recur;
   the single-source guard forbids a second copy.
3. **Three distinct vocabularies, one home each** (`domain/confirm/confirm-messages.ts`): member-facing message
   codes (`M-…`, keyed UI text), the canonical D-65 `event` identifiers (`signup_confirmed` /
   `code_wrong_or_expired` / `code_try_limit_reached` / `email_sent`), and the **existing** closed reason-codes
   (confirm failures map to `email_not_confirmed` / `rate_limited` / `account_locked` — the closed 19-code list is
   **not** grown). Where Notion names one concept two ways (`code_accepted`≡`signup_confirmed`,
   `code_failed`≡`code_wrong_or_expired`), `CONFIRM_EVENT_SYNONYMS` records the collapse — one name per concept.
4. **Executable BDD is the acceptance** (`flows/confirm-signup.feature`, replacing the @pending placeholder).
   40 of 41 owned scenarios run in the blocking `bdd` job against the production decider; placeholders resolve to
   canonical D-72 values at step time. Concurrency scenarios drive the decider **serialized** (the outcome a
   row-locked transaction produces) and name the DB guarantee that enforces it in production.
5. **Realization follow-on (not this PR):** the `supabase/functions/auth-confirm` endpoint (verify_jwt=false,
   `withAuditWrapper`, zod-validate → one command → `record_event`), the `auth_confirm_attempts` persistence that
   makes single-use/try-limit/resend-dedupe **serialized** at the DB (unique single-use key, row lock, dedupe
   window), the click-to-confirm page (token-hash, D-11), the synchronous-send-with-rollback (D-73), and the
   React screens wired to the endpoint. The screens' **inert** shell (the 8-slot OTP driven by `code.length`) may
   land here for review against Figma 822:2 / 824:231 without a live route.

## The one open decision — surfaced, not invented (D-25 stranger-lockout)

D-25 decided _that_ seven wrong tries lock "the code and its flow for one hour, server-side", but recorded the
build details as **deferred** and left one sub-question open: **how the lock avoids letting a stranger lock a
real member out** (a stranger who knows a victim's email could burn seven codes to lock the victim's confirm
flow). This surfaces concretely as a conflict between two owned scenarios:

- **AUTH-BDD-0083** (signup-email): after seven wrong tries → `M-TOO-MANY`, the code is dead, and a new code
  cannot be asked for **until 60 minutes pass** (a hard flow lock).
- **AUTH-BDD-0572** (brute-force): after the limit cancels the code, pressing "Send me a new code" issues a new
  one **immediately**, try count reset.

A hard lock blocks brute force but enables a stranger DoS; immediate resend protects the member but weakens the
lock. **This PR implements the decided, member-protective part** (seven tries cancel the code; immediate resend
recovers it — 0571/0572 executable) and **leaves AUTH-BDD-0083 `@pending:D-25`**. The lock value is pinned as
config-as-code (`code.lockoutMinutes` = 60) so the hardening slice reads it, but no lock behaviour is built.
The sub-question is referred to the owner; it is **not** resolved here.

## Considered options

1. **Resolve D-25 myself and build the lock (rejected).** It is the owner's security-policy trade-off, explicitly
   open; inventing a resolution would violate the project's no-scope-decisions rule and could ship a stranger-DoS
   vector. Deferring 0083 with a named authority is the honest encoding.
2. **A second message/event list for confirm (rejected).** The repo already forbids a second reason-code list
   (Feature 1.9 single-source). Confirm's M-codes are a UI message layer, and its events are the existing
   activity `event` field; failures reuse existing closed reason-codes. Nothing is added to the closed list.
3. **Home the try-limit/resend-wait in a new limits registry now (rejected for this PR).** D-72 homes
   `code_try_limit`/`resend_wait_seconds` in Feature 1.11 (the limits feature), which is unbuilt. Building a
   parallel registry is premature; the values are confirm-code operational values and live in the existing
   `code.*` settings home (one source, config-as-code, D-47) **now**, and move to 1.11 when it lands. Recorded as
   a deviation-with-reason, not a silent choice.
4. **Contract-first + inert, realization follows (chosen).** Mirrors 05a. The owner's priority (executable BDD)
   and the decided domain are proven now; the server I/O and persistence — which cannot change a live user's
   behaviour while `auth_confirm` is OFF — follow, against a fixed contract.

## Consequences

**Positive.** 40 of 41 owner scenarios are executable in CI; HB-3 cannot recur (one length, guarded); the
confirm decision logic is pure and fully unit-proven at the time/limit/single-use edges; the closed reason-code
list is unchanged; the open D-25 sub-question is visible to the owner with a named deferral authority instead of
a guessed answer.

**Negative / limits.**

- **AUTH-BDD-0083 stays `@pending:D-25`** until the owner decides the stranger-lockout sub-question; the 1-hour
  lock is not built. `[documented]`
- **Code lifetime discrepancy, not resolved here:** the canonical D-72 registry lists `code_lifetime` = 10 min,
  but the merged settings registry carries `lifetimeMinutes` = 60 (owner 2026-12-09). This PR consumes whatever
  the registry holds (boundary tests read the setting, so they are correct either way) and does **not** change the
  merged value; the 10-vs-60 reconciliation is a settings-owner question, flagged, not decided here. `[reported]`
- **Serialized-not-concurrent proof:** the domain proves the _serialized_ outcome of the concurrency scenarios
  (0528/0529/0581/0702). True same-instant concurrency is enforced by the DB in the realization slice (single-use
  unique key, row lock, resend dedupe window); until then there is no live caller, so no race exists to lose.
  `[documented → observed when auth_confirm_attempts + the endpoint land]`
- **D-72 home deviation:** `code_try_limit` / `resend_wait_seconds` live in the settings registry, not Feature
  1.11; they move when 1.11 is built. `[documented]`

## Confirmation

Executable now, in the blocking `bdd` job: 40 confirm scenarios drive the production decider
(`flows/confirm-signup.feature` → `features/step_definitions/auth-confirm.steps.ts`), green under the strict
runner. Unit (vitest): `domain/confirm/__tests__/confirm-code.test.ts` pins the code-length classification, the
expiry edges (±1 s), the try-limit (last-allowed try, cancel-at-limit, ≤ limit reach the engine), single-use,
empty-vs-overflow counting, the 60 s resend window, and already-confirmed resend. Traceability: ticket 2.2's 41
ids are reconciled in `requirement-map.json` + `requirements-snapshot.json`; `check-auth-requirement-traceability`
and `check-bdd-runner` are green, and `check-auth-rebuild-settings-single-source` confirms no second copy of a
confirm value. The architecture gate and `judge-arch` review cover the change.
