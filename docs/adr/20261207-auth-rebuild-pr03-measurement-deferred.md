# ADR 20261207 — Auth rebuild PR 03 (Measurement baseline) deferred to the observability refactor (D-74)

- Status: Accepted
- Date: 2026-12-07
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — Feature 1.5 "Monitoring Activity"; Release Plan row PR 03 "Measurement baseline"; Decision Tracking D-6 (KPI cause split), D-7 (KPI targets, superseded for MVP), D-36 (baselines run), D-66 (alerting out of MVP), D-70 (KPI registry deferred), **D-74 (no KPI collection or monitoring in the MVP)**
- Related: 20261207-auth-reason-code-closed-list (sibling foundation slice; already cites D-74), 20261108-auth-activity-log (the event store PR 03 would have read), 20261106-unfreeze-auth-layer (the rebuild program)

## Context

The auth rebuild Release Plan schedules each flow as a numbered PR. The PR 03 row reads
"Measurement baseline — KPI events and dashboards so every switch has a before and after (D-6, D-7)"
and was still marked `Not started` on 2026-12-07, after PRs 01, 01b and 02 merged. Feature 1.5
"Monitoring Activity" (the backing ticket, last edited 2026-11-10) describes its substance: a daily
success rate per flow computed from the `auth_activity_log` events, a no-data signal
(M-HEALTH-NO-DATA), an events-missing reconciliation signal, and three executable scenarios
(AUTH-BDD-0907, 0910, 0911).

That substance is runtime KPI collection and runtime monitoring. The decision record has since
removed exactly that from the MVP, and the Release Plan row was never reconciled against it:

- **D-70 (owner, 2026-11-09)** defers the KPI _registry_ (meters, goals, gate levels) to the later
  alerting and observability refactor that D-66 names; the Vision Board KPI tables stay the KPI
  definition source until then.
- **D-74 (owner, 2026-11-10)** extends D-70: _"no performance or load testing and no KPI collection
  or monitoring in the MVP. The only verification the MVP runs is the deterministic CI checks that
  fire on new code pushes (the BDD-derived gates)... The latency, uptime, throughput,
  confirmation-rate, and delivery KPI targets in D-7, and all runtime metric collection, move to the
  later alerting and observability refactor."_ D-74 explicitly marks **D-7 superseded for the MVP**.
  `[observed: Decision Tracking page, D-74 and the D-7 superseded note, read 2026-12-07]`
- **D-66 (owner, 2026-11-09)** already set zero alerting in the MVP.

So PR 03's two readers are both out of the MVP: there is no dashboard, release check, or alert that
would consume a collected KPI (the admin-facing display is itself Feature 5.3, not this ticket), and
D-74 removes the collection as well. Building the daily-rate collector and the no-data /
reconciliation monitors now would be building a producer with no MVP consumer — the "future we do
not have" that the architecture rules forbid — and would contradict the newest owner decision on
this exact topic. The owner confirmed this reading on 2026-12-07 and chose to defer PR 03.

Two things that _look_ like measurement but are not KPI collection stay in the MVP, and are already
shipped, so they are explicitly **not** reopened by this ADR:

- the 90-day `auth_activity_log` retention — a data-lifecycle rule, landed in PR 02 (#544);
- the 80 percent mutation score — a CI gate that runs on code pushes, already enforced.

## Decision

**Defer auth-rebuild PR 03 "Measurement baseline" in its entirety to the later alerting and
observability refactor (D-66, D-70, D-74). No KPI-collection or monitoring code, schema, migration,
or dashboard is built in the MVP.** This ADR is the in-repo reconciliation of the stale Release Plan
PR 03 row against D-74.

Concretely:

1. **No build this round.** No daily-success-rate collector, no M-HEALTH-NO-DATA detector, no
   events-missing reconciliation job, and no admin dashboard. The three Feature 1.5 scenarios
   (AUTH-BDD-0907, 0910, 0911) stay committed `@pending` specs in the observability program's
   worklist, exactly as the reason-code ADR left AUTH-BDD-0928.
2. **Baselines are already recorded (D-36).** Q9 and Q11 were run and recorded on the Notion
   "07 Queries Used (Receipts)" page with CSVs under `docs/audit/auth-2026-11/data/`; Q10 was
   deferred because the legacy GoTrue logs collapse every failure into one generic code. The
   before/after that the Release Plan row sought is covered by these point-in-time baselines, not by
   a live collector. `[documented: D-36; receipts page]`
3. **The event foundation is untouched.** PR 02 (#544) shipped `auth_activity_log`, the single
   `record_event` service-role write path, request-id correlation, email hashing, and 90-day
   retention. PR 03 would only have _read_ those events; nothing in the foundation is changed or
   removed here.
4. **Next buildable item is PR 04 (Auth service skeleton).** The Release Plan dependency `PR 22
depends on 03` is satisfied by this deferral: the daily-health surface in Epic 5 moves with the
   observability program, not ahead of it.

**Pattern-decision record.** Forces: a scheduled PR whose substance a later owner decision removed
from the MVP, with no MVP consumer for its output. Candidates: (a) build the ticket as written
(contradicts D-74, adds an unread producer — rejected); (b) build only a deterministic per-push CI
slice such as an event-idempotency guard (no distinct invariant beyond what PR 02's store and the
flow PRs' own emission tests will cover — rejected as premature and reader-less); (c) defer the whole
PR and record the reconciliation (chosen). The pattern here is _deliberately no new structure_ — the
correct response to "build for a future you do not have" is to not build it, and to write down why so
the next engineer reading the Release Plan does not re-add it. Verified by: this ADR, the Release Plan
and ticket status updates, and the absence of any KPI-collection file in the diff.

## Alternatives considered

- **Build Feature 1.5 as written** (daily rate + no-data + reconciliation + 3 BDD tests). Rejected:
  directly contradicts D-74 (newest owner decision), and produces runtime metrics no MVP surface
  reads (the display is Feature 5.3, also deferred with the observability program).
- **Build a reduced "D-74-surviving" slice** (e.g. an `auth_activity_log` idempotency guard as a
  deterministic CI check). Rejected: event idempotency is already the store's responsibility from PR
  02, and per-flow emission guards belong to each flow's own build PR (06–22); a standalone slice now
  adds a file with no owner and no distinct invariant.
- **Leave the Release Plan row as `Not started` and skip silently.** Rejected: the stale D-7
  reference would invite a future session to build the superseded scope. The reconciliation must be
  durable and in-repo (this ADR) and reflected in the plan of record (Notion).

## Consequences

- PR 03 ships as **this ADR only** — a documentation change, no code or schema. The architecture
  gate has no new code/schema to review; `npm run check:architecture` stays green, and judge-arch
  has no boundary, data-ownership, dependency-direction, or error-handling surface in the diff.
- The Release Plan PR 03 row and the Feature 1.5 ticket are updated to `Deferred` with a pointer to
  this ADR and to D-74, so the plan of record matches the decision record.
- The before/after measurement intent is preserved by the D-36 baselines (recorded) plus whatever
  the observability refactor later collects; no measurement capability is lost, only postponed.
- When the observability refactor starts, it owns: the KPI registry (D-70), KPI collection and
  runtime monitoring (D-74), alerting (D-66), and the Feature 1.5 scenarios 0907 / 0910 / 0911 and
  Feature 5.3 display. This ADR is the entry point to that scope.
- Immutability: if the owner later re-scopes measurement into the MVP, supersede this ADR; do not
  edit it.
