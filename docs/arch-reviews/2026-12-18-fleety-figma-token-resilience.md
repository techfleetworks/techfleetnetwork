# Arch review — fix/fleety-figma-token-resilience (tal-9000)

- **Date:** 2026-12-18
- **Ref:** `fix/fleety-figma-token-resilience` (vs `origin/main`)
- **Verdict:** **PASS** — full 8×4 matrix observed clean, 0 findings, nothing to waive.
- **Entry:** `entries/20261218T194454Z-fleety-figma-token-resilience-review.json` (canonical, machine-readable).

## Scope

tal-9000 — Fleety's Figma Personal Access Token expired, so deliverable-review board reads failed. The old
failure was indistinguishable from "the member didn't share the board": members were told to fix their
sharing (wrong), ops got no signal, and other unreadable links dead-ended. This change makes a dead token a
first-class, typed, **loud + honest** condition, told apart from a board the token genuinely can't see, and
makes any unreadable deliverable a nudge rather than a dead end. Rotating the token stays the owner's
operational step; the code makes the outage loud and honest instead of silent and misattributed.

**Code files reviewed (8):** `handoff-produce/figma.ts`, `_shared/figma-health.ts` (new),
`_shared/material-fetch.ts`, `fleety-review/index.ts`, `fleety-review/lib.ts`, `techfleet-chat/index.ts`,
`techfleet-chat/material-frame.ts`, `environment-readiness/index.ts`.

## Matrix (8 files × 4 questions = 32 cells, all cleared / n/a with evidence)

| File                             | Boundary | Ownership       | Dependency | Error handling        |
| -------------------------------- | -------- | --------------- | ---------- | --------------------- |
| handoff-produce/figma.ts         | cleared  | n/a (read-only) | cleared    | cleared               |
| _shared/figma-health.ts          | cleared  | cleared         | cleared    | cleared               |
| _shared/material-fetch.ts        | cleared  | cleared         | cleared    | cleared               |
| fleety-review/index.ts           | cleared  | cleared         | cleared    | cleared               |
| fleety-review/lib.ts             | cleared  | n/a (pure)      | cleared    | cleared               |
| techfleet-chat/index.ts          | cleared  | cleared         | cleared    | cleared               |
| techfleet-chat/material-frame.ts | cleared  | n/a (pure)      | cleared    | n/a (no fallible ops) |
| environment-readiness/index.ts   | cleared  | cleared         | cleared    | cleared               |

- **Boundary:** 401/invalid-token-403 classification lives in the shared Figma client where the status is
  known; `figma-health.ts` is the single owner of liveness + messages + alert; handlers stay thin.
- **Ownership:** ops alert via `record_event(p_sink:'ops_events')` only (never a direct insert, ADR-0060);
  `getFigmaToken` the single token-env reader; `FigmaAuthError` one class identity (re-exported, not copied).
- **Dependency:** grep battery clean — no inbound request/session/cookie in shared/business code (only
  outbound fetch `res.*`); `EventRecorder` is a structural type (no supabase-js drag-in).
- **Error handling:** typed throw + no-retry for a dead token; `emitFigmaTokenAlert` is best-effort REPORT
  (never rethrows); `checkFigmaTokenLive` never throws; anti-fabrication guard preserved.

## Change-specific risks — all CONFIRMED

- A non-token 403/404 stays on the existing "share the board" path; only 401 or an invalid-token-bodied 403
  becomes `FigmaAuthError`.
- The ops alert uses `record_event` → `ops_events` (severity `error`), not a direct table insert.
- The alert is "report", not "swallow" — a failed alert can't break the member turn.
- No token leaks into logs, errors, the alert payload, or the readiness response.
- `environment-readiness` reports figma liveness in a separate `integrations` field, so it never flips core `ok`.
- `ourSideFigmaOutage = figmaAuthFailed && !gotAnyText && !otherFailure` — the honest remedy fires only when a
  dead token is the SOLE reason nothing was readable; a genuine sharing failure still gets share-the-board.

## Gates

- **Mechanical:** `npm run check:architecture` → PASS (13 files, 0 violations, 28 waived).
- **deno check:** all changed functions + `_shared/figma-health.ts` exit 0.
- **deno test:** 5 touched/new edge test files 41/41; full `handoff-produce/` 81/81.
- **eslint:** 0 errors on the 8 changed source files (the one new `detect-unsafe-regex` warning was removed by
  rewriting the token-body regex to a linear-time literal-space form).
- **Review wiring:** `figma-health.test.ts`, `fleety-review/lib.test.ts`, `material-frame.test.ts` added to the
  `ci.yml` edge-unit gate so the proofs run in CI.

## Honest limit

Verdicts are static-read + grep + local `deno test` **observed** on the working tree 2026-12-18. The dead-token
diagnosis is **proven** on the local `.env` copy (Figma `/v1/me` → 401); the prod Supabase secret could not be
read from here, so "prod uses the same expired token" is **inferred** from the exact symptom match. The
end-to-end guarantee that reads resume is **not-assessed** and correctly deferred to the owner rotating
`FIGMA_TOKEN` — code cannot mint a token.
