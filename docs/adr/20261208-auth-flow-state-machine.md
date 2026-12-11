# 20261208 — Auth rebuild: the flow state-machine port (XState v5)

- Status: Accepted
- Date: 2026-12-08
- Deciders: product owner (mdenner), engineering
- Ticket: (Notion) Auth Refactor — PR 04 "Auth service skeleton"; Decision Tracking D-5 (build order)
- Related: 20261208-auth-rebuild-ports-and-adapters (the skeleton this port belongs to), 20261108-auth-activity-log (which names "the XState flow-machine ADR" as a hard dependency — this is that ADR), 20261106-unfreeze-auth-layer (four layers; the machine is the presentation-layer coordinator)

## Context

ADR `20261108-auth-activity-log` refers to "the XState flow-machine ADR (20261108) names as a hard
dependency," but no such ADR or machine exists — it is a dangling self-reference.
`[observed: docs/adr read 2026-12-08 — no flow-machine ADR; grep "createMachine"/"setup(" over src/features/auth-rebuild → 0 hits]`
Each auth flow (sign-in, sign-up, reset, confirm, MFA) is a multi-step process with the same backbone:
validate input, maybe solve a captcha, submit, maybe answer an MFA challenge, set the session, land
signed-in — or fall into a terminal failure carrying one reason code. The old tree documents exactly this
shape as a target (`src/features/auth/README.md`) but never built it.
`[observed: README read 2026-12-08]` Without a shared machine, each flow PR would hand-roll its own
`useState` step logic, and the steps would drift between flows.

`xstate@^5` and `@xstate/react@^6.1.0` are already dependencies
`[observed: package.json read 2026-12-08]`, so the machine reuses them — no new dependency.

## Decision

Define a **flow-state-machine port** in `domain/ports/flow-state-machine.port.ts` and ship one reference
XState v5 machine under `presentation/` implementing it. The port is the contract; later flow PRs each
supply a machine for their flow.

1. **The canonical states** (the backbone every flow narrows from):
   `idle → validating → awaiting_captcha → submitting → awaiting_mfa → setting_session → signed_in`, with
   a terminal `failed` sink carrying one `ReasonCode` and the correlation id. A flow that doesn't use a
   step (e.g. no MFA) simply never enters it.
2. **The machine coordinates; it does not do I/O.** It invokes the ports (identity-engine, session) passed
   in as actors/input; it never imports the Supabase SDK, `request`/`response`, or the DOM. This keeps the
   presentation layer dependent on `domain` (ports), not on `data-source`.
3. **Transitions are driven by `Result`.** An actor returns `Result`; `ok` advances, `err` routes to
   `failed` with the reason code — so a failure can never silently no-op a transition.
4. **Reuse XState v5** (`setup(...).createMachine(...)`); no new dependency, no hand-rolled reducer.

## Considered options

1. **An XState v5 state-machine port + one reference machine (chosen).** A single explicit state model per
   flow, typed, testable in isolation (feed events, assert state), reusing a dependency already present.
   Pattern = State (GoF) realized by a library the repo already ships. Cost: a learning surface for the
   XState DSL.
2. **Hand-rolled `useReducer`/`useState` step logic per flow.** Rejected: it re-implements a state machine
   badly, scatters the step model across flows, and makes the "which transitions are legal" question
   un-answerable without reading every component — the drift the shared backbone prevents. It would also
   duplicate what an existing dependency already does.
3. **A third-party flow/wizard library.** Rejected: adds a dependency for something `xstate` (already
   present) does, and `xstate` is the shape the rebuild already documented as its target.

## Consequences

- **One state model, reused by every flow PR.** The legal transitions live in one typed machine per flow,
  not in scattered component state; a new flow narrows the shared backbone instead of inventing steps.
- **The machine is testable without a browser or a request** — feed it events, assert the next state — so
  each flow's step logic is proven by fast unit tests, not only by UI e2e.
- **No new dependency** (`xstate@5` already shipped); nothing changes for production users (the machine is
  inert until a flow PR wires a screen to it behind its flag).
- **Honest limit.** PR 04 ships the port and one reference machine only; it is wired to no live screen, so
  this ADR proves the shape, not a working flow. Each flow PR (06–22) supplies and wires its own machine.
- **Confirmation.** The reference machine ships with unit tests that drive it through the happy path and
  into the `failed` sink on an `err` Result, and an `@auth` BDD scenario for the state backbone. The arch
  gate holds the dependency direction (presentation → domain ports, never → data-source).
