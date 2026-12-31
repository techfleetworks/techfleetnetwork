# 20261213 — Auth rebuild: finish joining for stuck members (Feature 2.5, PR 12)

- Status: Accepted
- Date: 2026-12-13
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — "2.5 Finish joining for stuck members" (Build Order 22). Use Cases, BDD,
  and Flow Charts (the owned scenarios); Decision Tracking D-21 (A + B + C all decided — C on 2026-12-13),
  the Task-7 reminders decision (2026-12-13), D-20, D-26.
- Related: 20261212-auth-rebuild-signup (the email sign-up command — PR 10 — whose confirm-code machinery and
  signup messages/events this routes INTO, not duplicates), 20261213-auth-rebuild-signup-google (PR 11; the
  same contract-first + inert discipline), 20261208-auth-rebuild-reason-codes (the closed 19-code list this
  maps onto without growing), 20261108-auth-activity-log + 20261207-auth-activity-log-foundation (the `event`
  surface D-65 writes; the finish-joining events validate through that contract), 20261206-auth-rebuild-test-cutover
  (the executable-BDD contract this adds to), 20261207-auth-requirement-traceability (the requirement-map /
  snapshot ledger this reconciles ticket 2.5 into).

## Context

Hundreds of members were left **stuck unconfirmed** by the old auth system: their account exists, but their
email was never confirmed, and the old flows gave them no way out. Sign-in told them the password was wrong
(it was not — the account was simply unconfirmed), and sign-up told them the account already existed. They
were trapped between two doors, and support had to intervene by hand.

Ticket 2.5 turns the four natural entry points — **sign in**, **sign up again**, **forgot password**, and a
one-time **"finish joining" email** — into a single path that issues a **fresh confirmation code while keeping
the account and the password**, so a stuck member can finish joining themselves. The governing decision is
**D-21**, which has three parts:

- **D-21 part A — one finish-joining email, sent once (DECIDED 2026-11-07).** Each stuck account gets at most
  one proactive finish-joining email, ever. The send is resume-safe and rate-limited so it never blocks live
  sign-up/reset mail.
- **D-21 part B — never delete a human account before that email is sent (DECIDED).** A stuck _human_ account
  is never removed by this flow. Every entry path keeps the account; `keepAccount` is invariantly true.
- **D-21 part C — the bot/unconfirmed-cleanup rule (DECIDED 2026-12-13).** Hard-delete a **never-confirmed,
  never-signed-in** account **30 days after the finish-joining email** (the 30-day clock runs from the email
  send, honoring part B — the email always goes first). Only never-confirmed-AND-never-signed-in accounts are
  eligible, and only after email + 30 days; this frees the address for a genuine re-signup (ties into 2.6) and
  minimizes retained PII. Task 7 (the capped, spaced reminder emails, up to 14 days) is likewise DECIDED
  (2026-12-13): KEEP the reminder series IN ADDITION to the one-time email, inside the 30-day window, stopping
  once an account confirms or is cleaned up.

Two support-side decisions also apply: **D-20** (an admin with two-step login may resend a confirmation email
for a member who asks — per-action RBAC, the code is never shown to the admin, the action is audited) and
**D-26** (finishing through a password reset never signs the member in; they sign in fresh).

### Sequencing: a destructive job split to a tight follow-up

With D-21-C and Task 7 decided (2026-12-13), **all** of Feature 2.5 is owner-decided. The owner delegated
sequencing: fold the cleanup into this PR, or ship Tasks 1–4 first and the deletion job as a tight follow-up.
**Decision: split.** The cleanup realization is a **DESTRUCTIVE scheduled hard-delete on a 767-user production
DB**; bundling it with the low-risk member-routing deciders would force a reviewer to scrutinize a destructive
data-lifecycle policy and a routing slice in one diff. So **PR 12 ships the member-routing slice (Tasks 1–4,
14 scenarios, gate-green)**; the cleanup/deletion job + reminder series ship as **PR 12b** with full
owasp-secure-coding-bdd + compliance-data-lifecycle care (exact-match eligibility, per-deletion audit record,
idempotent, dry-run/observability before it deletes, fail-closed if eligibility can't be proven), a realization
ADR citing D-21-C, and `@security` guard scenarios ("never deletes a human / never before the email / never a
signed-in or confirmed account"). This is the PR-08/08b split precedent (one flow, two PRs under one ticket).
Scope is taken from the Notion Use Cases page (the authoritative scenario source), not the AC prose; AC#1's
count is reconciled by the owner.

## Decision

Build Feature 2.5 **contract-first + inert**, exactly as PRs 10/11 were: a **pure domain decider** (no I/O,
injected `now`, value-returning) proven by vitest units and driven identically by executable BDD, with the
edge orchestrator, the batch worker, and any UI deferred to a realization slice. **The decided surface is a
stuck-account ROUTING decision** — it decides how to route a stuck member into the **already-built confirm
flow** (Feature 2.2, `confirm-code.ts`); it does not re-implement confirmation.

Three pure modules under `src/features/auth-rebuild/domain/signup/`:

1. **`finish-joining-decider.ts`** — three deciders:
   - `decideStuckEntry(input, ctx)` over the four entry paths. Every outcome **keeps the account** (D-21-B) and
     issues a fresh code (or a reset link for forgot-password). Sign-in with the right password →
     `recode_issued` + `M-CONFIRM-FIRST` (never `M-LOGIN-FAIL` — a stuck account is not a wrong password);
     sign-up-again → `recode_issued` + `M-CHECK-EMAIL`, keeping the first password; forgot-password →
     `reset_link_sent` + `M-RESET-SENT`, `signsInOnConfirm: false` (D-26); one-time email →
     `email_sent`/`email_skipped` (sent at most once). A missing `passwordMatches` fails safe (no sign-in).
   - `decideStuckConfirmed(entry)` → the confirmation outcome (`stuck_account_confirmed`, signed in unless the
     entry was a reset, support note preserved).
   - `decideAdminResend(input)` (D-20) → `sent` only for a two-step admin acting on a stuck account, with an
     audit record and `adminSeesCode: false`; `deduped` when a resend is already in flight (two admins at once
     → at most one email); `refused` (no step-up → `mfa_required`; not stuck → null).
2. **`stuck-accounts.ts`** — the admin health view and the one-time-email batch: `summarizeStuck(snapshot)`
   (counts by age + resolved-per-day, a `stale` flag when a recount is running, **no address field by
   construction**) and `planFinishJoiningBatch(input)` (resume-safe: sends only candidates not already
   emailed; `sendBudgetThisRun = max(0, hourlyLimit − sentThisHour − liveHeadroom)` so the batch never blocks
   live mail — D-21-A).
3. **`finish-joining-messages.ts`** — the three-vocabulary pattern: member M-codes
   (`M-CONFIRM-FIRST`/`M-LOGIN-FAIL`/`M-CHECK-EMAIL`/`M-RESET-SENT`), D-65 activity **events**
   (`stuck_signin_attempt`, `stuck_recode_issued`, `stuck_account_confirmed`, `finish_joining_email_sent/…_skipped`,
   `admin_resent_confirmation`, …) with a SYNONYMS map + `canonicalFinishJoiningEvent()`, and a
   `FINISH_JOINING_MESSAGE_REASON` map onto the **existing** closed 19-code reason list (M-LOGIN-FAIL →
   `invalid_credentials`; the routing/policy messages carry `null` — deliberately partial).

### No new port (deliberate)

The decider adds **no** new port. The data a stuck account needs (status, prior password-match result, prior
email-sent flag, admin step-up state) is internal account state the orchestrator already reads for the
sign-in/confirm flows; it is not an external service. This matches the signup-decider precedent, which adds a
port (`sanctions-screen`, `marketing-subscribe`) only for a genuinely external dependency. Inventing a
`stuck-account.port` for internal reads would be speculative generality (over-engineering) with a single
caller that does not yet exist.

### Inertness

The three modules are imported by **no** production code (verified: the only importers are the vitest tests and
the cucumber steps). A stuck member has no live finish-joining path yet. The flow rides the **existing** OFF
cutover flags (`auth_signin` / `auth_signup` / `auth_confirm` / `auth_reset`, all default OFF in
`cutover-flags.ts`); it adds **no new flag key and no flag row** — a new flag would need the cutover ADR. The
realization slice (edge orchestrator + batch worker) is deferred to its own PR.

## Scope split (owner-confirmed 2026-12-13)

| Bucket                                                                                           | Count | Scenarios                                                                                                                                            |
| ------------------------------------------------------------------------------------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Executable now** (Tasks 1–4, D-21 A+B / D-20 / D-26)                                           | 14    | 0001, 0002, 0003, 0004, 0006, 0022, 0023, 0024, 0025, 0026, 0027, 0029, 0031, 0033                                                                   |
| **`@pending` → PR 12b** (cleanup/deletion job + bot case; D-21-C decided, realization split out) | 7     | 0016, 0634, 0635, 0636, 0637, 0639, 0640                                                                                                             |
| **Absent on the Use Cases page — flagged to the owner, not invented**                            | 2     | 0032 (listed pass-now, no body; tracked to the finish-joining program), 0641 (cleanup-failure alert, deferred decision D-15 — alerting out of scope) |

All 23 ticket-owned ids are in the requirement-map + snapshot ledger (14 executable, 9 deferred); the
traceability gate reconciles them. The 7 `@pending` cleanup scenarios are deferred to the auth-finish-joining
realization **program** and flip executable in PR 12b. The 2 absent ids are recorded deferred with explanatory
notes and reported to the owner for Notion reconciliation (this session does not edit Notion).

## Consequences

**Positive.** Stuck members can finish joining through any of the four doors they already try, with no account
or password loss and no support intervention. The decision logic is pure and fully unit- + BDD-covered before
any orchestrator exists, so the realization slice inherits a proven contract. The closed reason-code list and
the settings single-source are untouched. The ledger tracks the PR-12b realization backlog un-droppably.

**Negative / deferred.** No stuck member is actually helped until the realization slice lands (the deciders are
inert). The cleanup/deletion job, the reminder emails, and the bot-stuck handling ship in the PR 12b follow-up
(all owner-decided; split out only for isolated review of a destructive job). Two ticket-listed scenarios have
no authored body and depend on owner reconciliation.

**Risks.** If the orchestrator, when built, routes a stuck account to the wrong confirm leg, a member could be
signed in on a reset (violating D-26) — mitigated by `signsInOnConfirm`/`signedIn` being decided in the pure
layer and asserted by BDD. The batch budget math must reserve live headroom; `planFinishJoiningBatch` encodes
and tests that invariant.

## Alternatives considered

- **Build the whole ticket now, cleanup included.** Deferred, not rejected: D-21-C is decided, so the cleanup
  is buildable — but a destructive hard-delete on a 767-user prod DB earns isolated review, so it ships as the
  tight PR 12b follow-up rather than bundled into the routing slice.
- **Duplicate the confirm leg inside the finish-joining decider.** Rejected: the confirm flow (`confirm-code.ts`)
  already owns code issuance/verification. 2.5 routes into it; a second copy is the exact drift the arch gate
  forbids.
- **Add a `stuck-account.port`.** Rejected as over-engineering (see "No new port").
- **Invent bodies for 0032/0641 to hit AC#1's count.** Rejected: violates "never invent scenarios"; the owner
  reconciles the ticket.

## Compliance / safety

No auth, RLS, validation, or types weakened. No PII in events (D-65 IDENT grammar; the health summary has no
address field by construction). One Supabase client unchanged (no client touched — pure domain). The admin
resend is two-step gated and audited, and never exposes the code (D-20).
