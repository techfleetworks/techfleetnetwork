# 20261212 — Auth rebuild: the one confirm-email flow (Feature 2.2, PR 08)

- Status: Accepted (amended 2026-12-12 — D-25 stranger-lockout RULED: "lock the code, not the member"; all 41 scenarios now executable)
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
   refused (single-use); **at/over the try limit the code is LOCKED — M-TOO-MANY, refused before the engine,
   even for the right code** (D-25 ruling 2026-12-12 — the decider refuses before checking correctness, so it
   cannot reveal whether the code was right); overflow counts as one wrong try; an expired code is refused; a
   wrong code counts one try; the right code confirms and consumes. `decideResend(state, now, …)` enforces the
   60 s wait, issues the newest code (tries reset), returns the same neutral M-CHECK-EMAIL for an
   already-confirmed account (D-30), and — the D-25 ruling — lets a member whose code is locked **resend a
   fresh code immediately**, never blocked by the lock (bounded only by the wait + caps). Every time-dependent
   decision takes an injected `now`, so expiry/wait/limit are proven deterministically.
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
   **All 41** owned scenarios run in the blocking `bdd` job against the production decider (0083 un-deferred by the
   2026-12-12 D-25 ruling); placeholders resolve to canonical D-72 values at step time. Concurrency scenarios drive the decider **serialized** (the outcome a
   row-locked transaction produces) and name the DB guarantee that enforces it in production.
5. **Realization follow-on (not this PR):** the `supabase/functions/auth-confirm` endpoint (verify_jwt=false,
   `withAuditWrapper`, zod-validate → one command → `record_event`), the `auth_confirm_attempts` persistence that
   makes single-use/try-limit/resend-dedupe **serialized** at the DB (unique single-use key, row lock, dedupe
   window), the click-to-confirm page (token-hash, D-11), the synchronous-send-with-rollback (D-73), and the
   React screens wired to the endpoint. The screens' **inert** shell (the 8-slot OTP driven by `code.length`) may
   land here for review against Figma 822:2 / 824:231 without a live route.

## D-25 stranger-lockout — RULED (owner, 2026-12-12 — "lock the code, not the member")

D-25 decided _that_ seven wrong tries lock the code "for one hour, server-side", but had left the build details
**deferred** and one sub-question open: **how the lock avoids letting a stranger lock a real member out** (a
stranger who knows a victim's email could burn seven tries to lock the victim's confirm flow). PR 08 surfaced it,
built the member-protective part, and left AUTH-BDD-0083 `@pending:D-25` rather than invent the trade-off.

**The owner ruled on 2026-12-12: lock the code, not the member.** After `code.tryLimit` wrong tries the submitted
**code** is locked (M-TOO-MANY, refused before the engine even for the right code), but the **member** is never
locked out: pressing "Send me a new code" always issues a fresh code immediately, try count reset, bounded only by
the resend wait and the per-address caps (D-51). There is **no account- or flow-level lockout**, so a stranger can
never deny a real member service by burning their tries. This is the member-protective reading, and it keeps the
two owned scenarios consistent rather than in conflict:

- **AUTH-BDD-0083** — un-deferred, now **executable**: the over-limit submit shows M-TOO-MANY, the code is dead,
  and a fresh code is available **right away** (the one wording reconciliation: the placeholder spec read "after
  {n} minutes", which the ruling overrides — the member is never time-gated).
- **AUTH-BDD-0572** — **stands unchanged**: a resend after the limit issues a new code immediately. This is now the
  decided behaviour, not a conflict.
- **AUTH-BDD-0571 / 0581** — the member-facing message on the over-limit submit moves from the generic `M-CODE-FAIL`
  to the lock's `M-TOO-MANY`. These two were **not** named in the ruling, but they assert on the _same_ over-limit
  state as 0083; because the pure decider returns one message per state, "0083 as written" (M-TOO-MANY) forces them.
  Their security properties are unchanged (no more than the limit reach the engine; the code is cancelled; the
  `code_try_limit_reached` event is still recorded) — only the keyed message changes. Flagged to the owner.

The lock length stays config-as-code (`code.lockoutMinutes` = 60) for the realization slice (the DB attempts-table
TTL that keeps a locked code un-submittable); the pure decider needs no timer, because an over-limit code is dead
and a resend replaces it. The decider was **not** changed to block resend — that would be the rejected hard-lockout.

## Considered options

1. **Resolve D-25 myself (rejected in PR 08 — now RULED by the owner).** PR 08 refused to invent the trade-off and
   deferred 0083 with a named authority. The owner ruled on 2026-12-12 ("lock the code, not the member"); this
   follow-up implements that ruling. The alternative the owner rejected was a **hard flow lockout** (block even a
   fresh code request for an hour), which would have blocked brute force but enabled a stranger DoS; the ruling
   chose the member-protective lock-the-code behaviour instead. The decision was the owner's, as the rule requires.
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

**Positive.** All 41 owner scenarios are executable in CI (0083 un-deferred by the D-25 ruling); HB-3 cannot recur
(one length, guarded); the confirm decision logic is pure and fully unit-proven at the time/limit/single-use/lock
edges; the closed reason-code list is unchanged (M-TOO-MANY maps to the existing `account_locked`); the D-25
stranger-lockout sub-question was decided by the owner, not guessed, and the member-protective ruling means a
stranger cannot DoS a real member.

**Negative / limits.**

- **The over-limit message for 0571 / 0581 was reconciled beyond the two scenarios the ruling named** (`M-CODE-FAIL`
  → `M-TOO-MANY`), because they assert on the same over-limit state as 0083 and the pure decider shows one message
  per state. Security properties unchanged; only the keyed message changed. Flagged to the owner. `[documented]`
- **The "code locked for 1 hour" TTL is not enforced in the pure decider** — an over-limit code is simply dead and a
  resend replaces it, so the decider needs no timer; the 1-hour un-submittable window is a DB/edge concern that
  lands with the realization slice (the attempts-table TTL reads `code.lockoutMinutes`). `[documented → observed when
the endpoint + attempts table land]`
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

Executable now, in the blocking `bdd` job: all 41 confirm scenarios drive the production decider
(`flows/confirm-signup.feature` → `features/step_definitions/auth-confirm.steps.ts`), green under the strict
runner (107 scenarios / 434 steps across the suite). Unit (vitest, 23 cases):
`domain/confirm/__tests__/confirm-code.test.ts` pins the code-length classification, the expiry edges (±1 s), the
try-limit (last-allowed try, over-limit → **M-TOO-MANY**, ≤ limit reach the engine), **lock-the-code-not-the-member
(a resend after the limit issues a fresh code at once, tries reset)**, single-use, empty-vs-overflow counting, the
60 s resend window, and already-confirmed resend. Traceability: ticket 2.2's 41
ids are reconciled in `requirement-map.json` + `requirements-snapshot.json`; `check-auth-requirement-traceability`
and `check-bdd-runner` are green, and `check-auth-rebuild-settings-single-source` confirms no second copy of a
confirm value. The architecture gate and `judge-arch` review cover the change.
