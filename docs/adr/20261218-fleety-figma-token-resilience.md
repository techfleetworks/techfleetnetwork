# 20261218 — A dead Figma token fails LOUD and HONEST, told apart from a board the member didn't share

- Status: Accepted
- Date: 2026-12-18
- Deciders: product owner (mdenner), engineering
- Related: 20261110 (figma-extract spec / BDD), ADR-0034 (capability-denial, thread-aware material),
  ADR-0060 (ops_events via record_event, single write path), ADR-0073 (Braintrust observability),
  the FigJam-hallucination anti-fabrication guard (`techfleet-chat/material-frame.ts`)
- Tracking: tal-9000

## Context and problem statement

Fleety reads a member's shared Figma/FigJam board (deliverable review, in `fleety-review` and the
in-chat path in `techfleet-chat`) by calling the Figma REST API with a Personal Access Token
(`FLEETY_FIGMA_TOKEN` → `FIGMA_TOKEN`). **Figma PATs expire.** When ours did, every board read failed —
but the failure was **indistinguishable from "the member didn't share the board"**, with three bad
consequences:

1. **Misleading the member.** A failed read collapsed to a generic "(could not be opened)" note, and
   `material-frame.ts` told the member to _fix their board's sharing_ ("set Anyone with the link to can
   view"). That is wrong and victim-blaming when the real cause is our dead token — and it hides the
   outage behind the member's supposed mistake.
2. **No operational signal.** Nothing distinguished "our token died" from a transient hiccup; `fleety-
review` returned a generic 500. Ops learned nothing. The token stayed dead.
3. **Other material dead-ended.** A non-Figma link (Google Doc, Notion, a PDF URL) was rejected with the
   raw SSRF reason `host not allow-listed` — a scary non-answer rather than a usable next step.

**Evidence (proven):** `GET https://api.figma.com/v1/me` with the configured token returns **HTTP 401**
— the token is rejected by Figma itself. **Limitation:** the production value lives in Supabase edge
secrets, which this change could not read (project not linked locally); the 401 is observed on the `.env`
copy. The symptom match (only Figma reads fail; chat/docs/text/uploads all work) makes a dead prod token
the overwhelming cause, but the actual **rotation of the token is an operational step the owner performs**
(generate a new PAT → `supabase secrets set FIGMA_TOKEN=…`). Code cannot mint a token; what code CAN do is
make this failure loud, honest, and self-announcing instead of silent and misattributed.

## Decision

Make "the Figma credential is dead" a **first-class, typed condition** with one owner, told apart from a
board the token simply can't see, and make every unreadable deliverable a nudge rather than a dead end.

1. **Classify at the API boundary** (`handoff-produce/figma.ts`). `figmaGet` throws a new
   `FigmaAuthError` on **401**, and on a **403 whose body names an invalid/expired/revoked token**. It is
   **not retried** (a dead token won't heal). A plain **403/404** (a board the token can't access) keeps
   its existing path — so the "share the board with Fleety" guidance stays correct for the case it was
   written for. The token is never placed in the error (only the status + Figma's own reason).

2. **One shared health owner** (`_shared/figma-health.ts`): the honest member/model note
   (`FIGMA_AUTH_FAILURE_NOTE`), the ops alert (`emitFigmaTokenAlert` → `record_event(p_sink:'ops_events',
p_kind:'fleety_figma_token_invalid', p_severity:'error', …)` — the single write path, ADR-0060, never a
   direct insert), and a **token-only liveness probe** (`checkFigmaTokenLive` → `GET /v1/me`, no
   member URL → no SSRF surface). It also owns `getFigmaToken` (the one definition of token precedence).

3. **Both review surfaces are honest + loud.** `fleety-review` catches `FigmaAuthError`, fires one ops
   alert, and returns a 503 that says it's on our end (not the member's board) with a path that works now.
   `techfleet-chat` flags the dead token in the material loop, fires **one** ops alert, and steers
   `material-frame.ts` to the honest remedy — **only** when the dead token is the sole reason nothing was
   readable (a genuine sharing failure still gets the share-the-board guidance). The anti-fabrication guard
   is untouched: no content still means no invented review.

4. **Proactive catch** (`environment-readiness`): presence alone lies about an expired token, so readiness
   runs the liveness probe and reports `figma` as configured-but-not-live with the rejecting status —
   surfaced to monitoring **before** a member hits it. Reported in a separate `integrations` field so it
   never flips the core `ok` (which is about required secrets).

5. **Fail-safe for "other kinds of files."** A link to a host we don't fetch becomes member guidance
   ("paste the text or attach the file") instead of the raw `host not allow-listed`. **The SSRF boundary is
   unchanged** — the link is still not fetched, and the hard SSRF reasons (IP-literal, credentials,
   non-https) are still surfaced verbatim. Uploads already degrade gracefully via `fleety-extract`.

## Why this is the right shape

- **Boundary placement.** The 401-vs-403-body distinction lives where the HTTP status is known (the Figma
  API layer), not sprinkled across handlers. Handlers translate the typed condition into UX + a signal.
- **Data ownership.** One owner of the alert, the note, the liveness check, and the token precedence —
  the review coach and the in-chat path can't drift, and the alert rides the one `record_event` write path.
- **Honest degradation.** The member always gets a path that works (paste/describe), and we never blame
  the member for our outage. "Structurally can't fail silently": the member sees an honest message, ops
  gets an alert on first impact, and readiness exposes the dead token for proactive detection.

## Honest limits

1. **Code does not restore Figma — rotating the token does.** This change makes the outage loud and the
   member experience honest; reads resume only when the owner sets a valid `FIGMA_TOKEN`.
2. **The reactive alert fires on first member impact**, not before. The readiness liveness probe narrows
   this to "a monitor can catch it proactively," but wiring a dedicated scheduled poll → page on the
   readiness `integrations.figma` field is a **follow-up**, not in this change (no new cron surface added).
3. **403 body-sniff depends on Figma's wording.** A 401 is unambiguous (the common case here); a 403 is
   treated as auth only when its body names the token, else it stays the board-not-shared path. If Figma
   changed its 403 copy, an invalid-token 403 would fall back to the (still safe) share-the-board message —
   and the readiness probe / a 401 on the next call would still surface the dead token.
4. **Liveness can't distinguish expired from revoked from network-blip** — it reports `live:false` with the
   HTTP status (0 = unreachable), which is enough for "rotate the token," not a root-cause classifier.

## Verification

- **Deno unit** (all green locally; wired into the edge test gate in `ci.yml`):
  `handoff-produce/figma.test.ts` (401 → `FigmaAuthError`, not retried; invalid-token 403 → `FigmaAuthError`;
  board-not-shared 403 → generic path); `_shared/figma-health.test.ts` (alert via `record_event` at error
  severity, best-effort/never-throws, no token in payload; liveness live/dead/unreachable, token never
  returned); `_shared/material-fetch.test.ts` (a `/design/` link with a dead token surfaces `FigmaAuthError`);
  `techfleet-chat/material-frame.test.ts` (our-side outage → honest remedy, never "Anyone with the link");
  `fleety-review/lib.test.ts` (unsupported host → paste nudge, no raw SSRF; IP-literal still verbatim).
- **Test wiring.** `figma-health.test.ts`, `fleety-review/lib.test.ts`, and `material-frame.test.ts` were
  added to the `ci.yml` edge-unit gate (the latter two existed but were not run in CI — a pre-existing gap
  this change closes so the proofs above are actually gated).
- **BDD** (`_shared/figma-extract.feature`, `@pending` spec): scenarios for the expired-token honest
  message + single ops alert, the preserved share-the-board case, the token never in the alert, the
  readiness liveness catch, and the unsupported-link paste nudge.
- **Architecture gate:** `npm run check:architecture` → PASS (no new violations).

## Consequences

- Changed: `handoff-produce/figma.ts` (+`FigmaAuthError`), new `_shared/figma-health.ts`,
  `_shared/material-fetch.ts` (re-export + token owner), `fleety-review/{index,lib}.ts`,
  `techfleet-chat/{index.ts,material-frame.ts}`, `environment-readiness/index.ts`, the feature spec, the
  tests, the `ci.yml` gate, and this ADR — one change.
- Edge functions reach prod via `deploy-edge-functions.yml`. **Operational prerequisite (owner):** rotate
  the Figma PAT and `supabase secrets set FIGMA_TOKEN=…`; the liveness probe then reports `figma` live.
- Follow-up (not blocking): a scheduled poll of `environment-readiness.integrations.figma` → ops page, and
  (optionally) a token with a tracked expiry or OAuth so rotation is calendared, not reactive.
