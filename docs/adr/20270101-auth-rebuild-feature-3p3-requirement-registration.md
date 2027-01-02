# Register Feature 3.3 into the enforced requirement ledger (snapshot + map)

- Status: accepted
- Date: 2027-01-01
- Deciders: auth-rebuild (mdenner1234)
- Feature: 3.3 "Sessions that last" (Epic 3, build order 14)
- Relates to: ADR 20261207-auth-requirement-traceability (the ledger + gate), D-5 build order

## Context

`check-auth-requirement-traceability` enforces that every owner-decided auth scenario is tied to
executable coverage or an authority that will un-defer it, reconciled against a reviewed hand-export of
the Notion tickets (`requirements-snapshot.json`) and the enforced ledger (`requirement-map.json`).
Feature 3.3 was **absent from both files** — the enforced ledger had no 3.3 ticket and none of its 59
owner-enumerated scenarios, even though the owner ticket ("3.3 Sessions that last", Notion, fetched
2026-12-14) authoritatively lists all 59 across 10 use cases. The session-lifecycle feature file carried
a handful of draft ids that never matched that authoritative set. So the single most load-bearing flow
of the rebuild had no owner-backed entry in the source of truth, and any attempt to make it executable
tripped the gate ("invented scenario cannot ship").

## Decision

Register Feature 3.3 faithfully into **both** files from the owner ticket:

- `requirements-snapshot.json`: a `3.3` ticket (`name`, `owned[59]` with `disposition: "owned"`) — the
  reviewed hand-export shape. CODEOWNERS `@mdenner1234` reviews it.
- `requirement-map.json`: a `3.3` ticket block (`expectedScenarioCount: 59`, `in-progress`) and 59
  scenario entries, each `status: "deferred"`, `authorityType: "flow"`, `authority: "session-lifecycle"`.

All 59 are deferred to the **session-lifecycle flow** as their single authority, because Feature 3.3 is
realized by that flow (D-5 build step 2). The flow feature stays `@pending`, so Rule A is satisfied; each
scenario flips executable when 3.3 is rebuilt.

### Why one flow authority for all 59 (not per-scenario)

The owner ticket records that 19 of the 59 also need work from later tickets (3.6, 5.1, 1.4, 1.10, 1.12,
3.4), but it gives aggregate counts, not a per-scenario flow mapping. Assigning a different authority per
scenario would require that mapping, which is not in the ticket. The faithful, gate-valid choice is a
single `flow: session-lifecycle` authority (the flow that owns 3.3), with the cross-ticket dependency
recorded as a ticket-level note. The per-scenario refinement is a later, owner-reviewed change if wanted.

## Consequences

- The enforced ledger now carries Feature 3.3's full 59-scenario surface; the flow can no longer be
  rebuilt while silently dropping any of them (Rule A). `check-auth-requirement-traceability` passes
  (244 scenarios, 9 tickets, ledger matches snapshot).
- This is registration only — no behaviour, no scenarios made executable, nothing live. The 3.3 rebuild
  remains gated on the owner's Technical Requirements (not yet written) and the open D-43
  Realtime-identity gap (Tasks 7–10).
- `not-assessed`: the precise authority for the 19 cross-ticket-dependent scenarios (kept as
  `session-lifecycle` here); it upgrades when the owner/Use-Cases page supplies the per-scenario mapping.

## Verification

- `observed`: `check-auth-requirement-traceability` → OK, 244 scenarios / 9 tickets, ledger matches the
  snapshot for all 9; its discrimination smoke test → 20 passed.
- `observed`: `check-bdd-runner` in sync; `check:architecture` PASS; both JSON files parse; prettier clean.
- `documented`: the 59 ids, categories, audiences, and titles transcribed verbatim from the owner ticket.
