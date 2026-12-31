# 20261207 — Auth requirement traceability: an enforced scenario ledger, and the 1.14 reconciliation

- Status: Accepted
- Date: 2026-12-07
- Deciders: product owner (mdenner), engineering
- Ticket: (session) skeptical audit of the auth-rebuild subagent work — make the requirements structurally impossible to regress
- Related: 20261108-auth-activity-log (Feature 1.14 store/write-path), 20261207-auth-reason-code-closed-list (Feature 1.9 list), 20261206-auth-rebuild-test-cutover (the executable BDD surface), 20261207-auth-rebuild-pr03-measurement-deferred (the same reconcile-the-record pattern applied to PR 03), ADR 20261106 (the auth rebuild program)

## Context

The auth rebuild ships flow by flow (D-5 build order), two PRs per flow (build behind a flag, then
cutover — D-52). Each backlog ticket owns a fixed set of scenarios identified as `AUTH-BDD-####` on the
Auth Refactor Use Cases / BDD page: Feature 1.14 owns 33, Feature 1.9 owns 1. Those ids lived **only in
Notion prose**. Nothing in the repo tied a ticket's required scenario to executable coverage, and nothing
forced a deferred scenario to ever come back. Three gaps followed:

1. **No de-pending force.** A flow could be rebuilt (its `flows/*.feature` made executable) while the
   activity-log / reason-code scenarios it owes stayed `@pending` forever — the exact silent-drop class
   the auth audit already paid for (BUG-19, L-5, G-15: event kinds refused and dropped with no signal).
   `check-bdd-runner` only proves the auth surface is _live_ (≥1 auth feature executes); it never asserts
   that a specific owed scenario becomes executable when its flow lands.
2. **No ticket honesty.** Feature 1.14 was marked "Done" with acceptance criterion AC#2 reading "31 of 33
   scenarios pass now." That criterion was written before the two-PR / D-5 rollout was adopted, under
   which per-flow emission lands with each flow. In reality PR 02 (#544) shipped the **foundation** — the
   closed cause-tagged reason-code list, the dedicated `auth_activity_log` store (admin-only RLS,
   server-side email hashing, 90-day prune, one `record_event` write path), 8 executable foundation BDD
   scenarios, and the pgTAP DB invariants — and **none of the 33 enumerated per-flow scenarios is
   executable yet**. The repo's own `features/INDEX.md` records the foundation features as `partial`
   (4/7, 4/5). So "Done / 31 of 33" materially overstated the state.
3. **No single enforced source of truth.** The plan-of-record (Notion), the decision record, and the
   in-repo executable coverage were reconciled only by hand (as the PR 03 ADR did once). Hand
   reconciliation is exactly what drifts.

## Considered options

1. **An in-repo requirement manifest + a fail-closed traceability gate (chosen).** `features/auth-rebuild/
requirement-map.json` lists every `AUTH-BDD-####` a ticket owns, its status (`executable` | `deferred`),
   and — when deferred — the authority that un-defers it (a `flow` feature, a `decision` like D-70/D-15, or
   a named `program`). `scripts/ci/check-auth-requirement-traceability.mjs` enforces de-pending, anchoring,
   completeness, and ticket honesty on every push. The manifest becomes the enforced source of truth; the
   `AUTH-BDD-####` id already in each scenario's title makes the ticket↔repo link mechanical.
2. **Rely on the scenario-title ids and `check-bdd-runner` alone, with no manifest.** Rejected: the index
   tracks feature counts, not which _owner-decided requirement_ is covered; it cannot express "ticket 1.14
   owes these 33" nor force a flow rebuild to un-defer them, nor keep a ticket from reading "done" prematurely.
3. **Keep reconciling in Notion prose (one-off, like the first PR 03 pass).** Rejected: that is the drift
   this exists to kill — a human must notice, every time, across three sources, forever.

## Decision

Adopt option 1. Specifically:

- Add `features/auth-rebuild/requirement-map.json` — the authoritative ledger of all 34 owner-decided
  scenarios (33 for 1.14, 1 for 1.9), with per-ticket `status` and `expectedScenarioCount`.
- Use the repo's **existing** convention — the `AUTH-BDD-####` id embedded in the scenario title — as the
  traceability anchor (every flow feature already writes ids this way; no second `@id:` tag convention is
  introduced). A new `collectScenarioIds()` export in `emit-bdd-index.mjs` reads them, reusing the one
  feature parser (`parseFeature`) so the id/pending logic can never diverge from the index, and inheriting
  feature-level `@pending` so a scenario inside a pending feature is never counted executable. It is kept
  out of `buildIndex()`'s serialized output, so the committed `bdd-index.json` shape and
  `check-bdd-runner`'s byte-equality are unchanged.
- Add `scripts/ci/check-auth-requirement-traceability.mjs` (ci-lane: bespoke, wired in the `bdd` job),
  enforcing, fail-closed:
  - **A (de-pending):** for any `flow` whose feature is now executable/partial (being rebuilt), no scenario
    may remain deferred to it — the flow PR must author it executable (its id in the scenario title) and
    flip its entry. A finer scenario-level reverse check also reds if any single deferred scenario is
    authored executable before its entry is flipped.
  - **B (valid + anchored + complete):** every scenario has a known ticket, a valid status, and a valid
    deferral authority; an `executable` entry must resolve to a real non-`@pending` scenario whose title
    declares its id; ticket status must be a known value; per-ticket counts must equal
    `expectedScenarioCount`.
  - **C (ticket honesty):** a ticket reads `done` only when every scenario it owns is executable or
    owner-deferred by a **decision** — never flow- or program-deferred.
- **Reconcile Feature 1.14** to `in-progress` (foundation delivered; the 33 per-flow/admin scenarios mapped
  to their flows/programs), in the manifest and in the backlog ticket. AC#2's "31 of 33 now" is superseded
  by the D-5 build order and D-52 two-PR model for the MVP, the same way ADR
  20261207-auth-rebuild-pr03-measurement-deferred reconciled PR 03. Feature 1.9 stays `done`: its one owned
  scenario (AUTH-BDD-0928) is owner-deferred by decision (D-70/D-66), so rule C is satisfied.

## Consequences

- **The silent-drop class is gone by construction.** A flow cannot be rebuilt while the events it must emit
  stay `@pending`; CI reds until they are authored executable and flipped in the manifest.
- **"Done" cannot outrun the work.** A ticket that still owes flow/program scenarios cannot read `done` in
  the enforced ledger — the overstatement that triggered this change is now mechanically impossible.
- **A required scenario cannot silently vanish by accident.** The per-ticket `expectedScenarioCount` fails
  the build if a mapped scenario is dropped (or an extra one slips in) without also editing the count. A
  _deliberate_ removal plus a matching count decrement in one commit would pass the gate — that is a scope
  change, so the manifest is under CODEOWNERS (owner review on `requirement-map.json`) as the human control
  on it. The gate stops the accident; owner review stops the quiet scope change.
- **Cost / obligation.** Every flow PR must update the manifest (flip its owed scenarios to executable) as
  part of its definition of done — a small, enforced tax that replaces an unenforced hope. No new tagging
  convention is added: flow authors keep embedding the `AUTH-BDD-####` id in the scenario title as they
  already do.
- **Rule A fires on `partial`, by design.** The first executable scenario in a flow feature trips rule A
  for every scenario deferred to that flow, so emission coverage lands _with_ the flow, not after it. Under
  the D-52 two-PR model (build behind a flag, then cutover) this means the build PR should keep the flow
  feature fully `@pending` until the cutover PR authors the flow's executable scenarios and its owed
  emission scenarios together — the gate deliberately refuses a half-rebuilt flow that drops its events.
- **Honest limit.** `program`-deferred scenarios (the audit_log security slice 0892/0993; the admin-history
  view 0908/0952) have no flow feature to key rule A off, so their un-deferral is not auto-triggered by a
  feature status — they are still held by rule B (valid authority) and rule C (they block 1.14 "done"),
  but a human lands them with their program. This is a smaller, named residual, not a silent gap.
- **Confirmation.** `scripts/ci/check-auth-requirement-traceability.mjs` runs in the blocking `bdd` job and
  is pinned by `src/test/smoke/check-auth-requirement-traceability.smoke.test.ts`, whose discrimination
  cases prove the gate detects a rebuilt flow with a deferred scenario and a single deferred-but-executable
  scenario (A), a "done" ticket owing flow work (C), a count mismatch / undeclared authority / an
  executable entry with no non-`@pending` titled anchor (including one hidden inside an `@pending` feature)
  / an invalid ticket status (B), and fails closed on a missing or malformed manifest; neutralizing the
  guard reds its test (verifiable-quality-gates). No `auth_activity_log` / reason-code behavior from PR 02
  is changed by this PR.
