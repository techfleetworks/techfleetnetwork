# 20261213 — Auth rebuild: unconfirmed-account cleanup + finish-joining reminders (Feature 2.5 Tasks 5 + 7, PR 12b)

- Status: Accepted
- Date: 2026-12-13
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — "2.5 Finish joining for stuck members" (Build Order 22). Decision Tracking
  **D-21 part C** (hard-delete rule, DECIDED 2026-12-13) and the **Task-7 reminders** decision (cadence
  day 3/7/14, 14-day cap, DECIDED 2026-12-13).
- Related: 20261213-auth-rebuild-finish-joining (PR 12 — the member-routing slice this follows; the deciders,
  events, and ledger entries this extends), 20261208-auth-rebuild-feature-1.1-settings-as-code (the one
  settings home this adds the cleanup/reminder tunables to), 20261208-auth-rebuild-reason-codes (the closed
  19-code list, NOT grown here), 20261108-auth-activity-log + 20261207-auth-activity-log-foundation (the D-65
  `event` surface the cleanup/reminder events validate through), 20261207-auth-requirement-traceability (the
  ledger this flips 7 scenarios executable in).

## Context

PR 12 shipped the **member-routing** half of Feature 2.5 (sign-in / sign-up-again / forgot-password / one-time
email all keep the account and issue a fresh code). It deliberately **split out** the one irreversible part of
the ticket for isolated review. This ADR records that part: the **destructive unconfirmed-account cleanup**
(D-21 part C) and the **capped finish-joining reminder series** (Task 7), both decided by the owner on
2026-12-13.

**D-21 part C (the hard-delete rule).** Hard-delete an account that **never confirmed AND never signed in**,
**30 days after the finish-joining email was sent**. The clock runs from the **email**, not from signup, so
D-21-B ("never delete a human account before that email") holds **structurally**: an account with no
finish-joining email on record is never eligible. Deleting a stuck account frees its address for a genuine
re-signup and minimizes retained PII — a **storage-limitation / data-minimization** retention rule (GDPR
Art. 5(1)(e); the same shape in the US state laws), not a feature that collects new data.

**Task 7 (the reminder series).** In addition to the one-time finish-joining email, send **capped, spaced
reminders on days 3 / 7 / 14** from that email, stopping once the account **confirms or is cleaned up**. The
whole series sits **inside** the 30-day delete window, so a reminder can never be scheduled for an account that
has already been deleted.

## Decision

Build Tasks 5 + 7 **contract-first + inert**, exactly as PR 12 and PRs 10/11: **pure domain deciders** (no I/O,
injected `now`, value-returning), proven by vitest units and driven identically by executable BDD, with the
scheduled edge function / batch worker / UI deferred to a later flagged realization slice. This PR decides
**eligibility and scheduling**; it performs **no deletion and no send**.

Two pure modules under `src/features/auth-rebuild/domain/signup/`, kept **separate** from the routing decider
so the one irreversible operation is reviewed on its own:

1. **`cleanup-decider.ts`**
   - `decideCleanupEligibility(account, ctx)` → `delete` **only** when every guard passes: never confirmed
     (0636), never signed in, a finish-joining email **was** sent (D-21-B), `≥ keepWindow` has elapsed since
     that email (0634/0635), and no confirmation code is still live (mid-confirmation skip → `cleanup_skipped`,
     0637). It is **fail-closed**: a confirmed/signed-in account, a null email timestamp, a future (clock-skew)
     timestamp, or any unprovable fact yields `keep`. The only delete path emits the `unconfirmed_removed`
     audit event.
   - `decideReminder(account, ctx)` → sends the **latest-due** cadence reminder not yet sent (one per run, so a
     missed run catches up without a burst), **stops on confirm**, sends **nothing past the cap**, and never
     fires without a finish-joining email anchor. Resume-safe via a running `remindersSentCount` — no
     double-send.
2. **`cleanup-accounts.ts`**
   - `planCleanupBatch(input, ctx)` runs the eligibility decider over a batch and returns the ids to delete
     **this run**, bounded by a **per-run blast-radius cap** (`maxDeletesPerRun`, fail-closed to 0 on a
     non-positive / non-finite value), with the rest deferred (resume-safe) — 0639.
   - `summarizeCleanupHealth(snapshot)` builds the admin cleanup-health view (eligible-now + removed-last-day +
     per-day), **counts only — no address field by construction** (0640). It composes with `summarizeStuck`
     (that owns the stuck population; this owns the deletion outcomes) so no fact is duplicated.

The cadence and window live in the **one settings home** (`auth-settings.registry` / `.schema`): a new
`cleanup` section (`keepWindowDaysAfterEmail: 30`, `reminderCadenceDays: [3,7,14]`, `reminderCapDays: 14`),
with load-time refinements enforcing that the cadence is strictly increasing, the last reminder is within the
cap, and **the cap is within the keep window** (so a bad combination fails fast). The deciders read the derived
`CLEANUP_KEEP_WINDOW_MS` / `REMINDER_CADENCE_MS` / `REMINDER_CAP_MS` — never a literal, so the settings
single-source gate stays green.

The cleanup/reminder events (`unconfirmed_removed`, `cleanup_skipped`, `finish_joining_reminder_sent`) join the
existing Feature-2.5 event vocabulary in `finish-joining-messages.ts` (the file already anticipated them). They
are **D-65 activity events**, PII-free, and do **not** grow the closed 19-code reason list.

### Compliance / data-lifecycle posture (the destructive half)

This is a scheduled destructive job on ~767 live users, so the compliance-data-lifecycle + owasp-secure-coding
controls are explicit:

- **Lawful basis / retention.** Storage limitation + data minimization. Retention rule for an unconfirmed,
  never-used account: until confirmed, or email + 30 days, whichever first. Recorded here as the decision of
  record.
- **Audit.** Every delete emits a tamper-evident `unconfirmed_removed` activity row (who = the system job,
  what = the account ref, when, outcome), and every mid-confirmation skip emits `cleanup_skipped`. No code,
  token, or raw email is ever in these rows (D-65 IDENT grammar).
- **Fail-closed + idempotent.** Uncertainty always keeps the account; re-running deletes nothing twice (an
  already-deleted id is simply absent next run).
- **Blast-radius bound + dry-run first.** `maxDeletesPerRun` caps a single run; the realization slice runs the
  plan in **dry-run (log-only)** before it ever deletes — the two controls the skills require for a destructive
  scheduled job.
- **Deletion propagation (deferred to realization, stated now).** When the realization slice performs the
  delete it must propagate across the primary store, caches, search indexes, and the documented
  backup-expiry window; the reminder/one-time-email send-logs age out on the same schedule. This decider
  decides eligibility only; it does not itself propagate.

### Inertness

Both modules are imported by **no** production code (only the vitest tests and the cucumber steps). The job
rides the **existing** OFF cutover flags; it adds **no new flag key or row**. No scheduled function, cron, or
UI is wired. Nothing changes for live members until a later flagged realization slice performs the delete/send.

## Scope: what became executable, and what is still flagged

| Bucket                                                                                               | Count | Scenarios                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------- |
| **Un-pended → executable now** (D-21-C cleanup + bot case)                                           | 7     | 0016, 0634, 0635, 0636 (`@security` confirmed-guard), 0637, 0639, 0640                                                 |
| **Proven at the UNIT layer** (no authored Use-Cases scenario / id — flagged for owner id assignment) | —     | never-deletes-a-signed-in account; never-before-the-email; mis-set-cap-deletes-nothing; the day-3/7/14 reminder series |
| **Absent on the Use Cases page — flagged to the owner, not invented**                                | 2     | 0032 (listed pass-now, no body), 0641 (cleanup-failure alert — decision D-15, alerting out of scope)                   |

The 7 cleanup scenarios flip from `deferred` (auth-finish-joining program) to `executable` in the
requirement-map; ticket 2.5 now reads 21 executable / 2 deferred and **stays in-progress only** because 0032
and 0641 have no authored Notion scenario. The reminder-series behavior and the extra deletion guards are
owner-decided but have **no AUTH-BDD id** on the Use Cases page; they are proven by `cleanup-decider.test.ts` /
`cleanup-accounts.test.ts` and the cadence is settings-as-code, and executable `@auth` BDD for them awaits
owner-assigned ids (flagged — this session does not edit Notion or invent ids).

## Consequences

**Positive.** The destructive policy is a pure, fail-closed, fully unit- + BDD-covered decision before any job
exists, so the realization slice inherits a proven, auditable contract. A confirmed, signed-in, un-emailed, or
within-window account provably cannot be deleted. The cadence/window are one typed source with cross-field
invariants checked at load. The closed reason-code list and settings single-source are untouched.

**Negative / deferred.** No account is actually deleted and no reminder is actually sent until the realization
slice lands (the deciders are inert). Deletion propagation across caches/indexes/backups is specified here but
realized later. The reminder series and two deletion guards lack Notion ids and ride on unit coverage until the
owner assigns ids.

**Risks.** A realization that deletes without honoring the decider (e.g. a direct query) would bypass every
guard — mitigated by making eligibility a single pure function the orchestrator must call, with dry-run-first
and the blast-radius cap. A clock-skew `now` could mis-time a delete — mitigated by the fail-closed future-
timestamp guard (kept, not deleted) and the `≥ window` boundary test.

## Alternatives considered

- **Fold the cleanup into PR 12.** Rejected (see the PR 12 ADR): a destructive hard-delete on a 767-user prod
  DB earns isolated review.
- **Measure the 30-day clock from signup, not the email.** Rejected: D-21-C decides the clock runs from the
  email, which makes D-21-B structural (no email ⇒ never eligible). The pre-decision scenario wording
  ("unconfirmed for the keep time") is realized as time-since-email in the steps.
- **No per-run cap (delete all eligible in one pass).** Rejected: an eligibility bug could empty the table; the
  blast-radius cap + dry-run-first is the standard guard for a destructive scheduled job.
- **A reminder decider that re-sends missed reminders in a burst.** Rejected: sends the latest-due only and
  advances past skipped entries, so a missed run never produces a burst of stale reminders.
- **Invent ids/bodies for the reminder series or the extra guards to make them executable BDD.** Rejected:
  violates "never invent scenarios/ids"; proven at the unit layer and flagged to the owner instead.

## Compliance / safety

No auth, RLS, validation, or types weakened. No PII in events or the health view (D-65 IDENT grammar; no
address field by construction). One Supabase client unchanged (no client touched — pure domain). The
destructive path is fail-closed, audited, idempotent, blast-radius-bounded, and dry-run-first; the retention
basis (storage limitation) and deletion-propagation requirement are recorded for the realization slice.
