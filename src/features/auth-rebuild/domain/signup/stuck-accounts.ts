/**
 * stuck-accounts — the PURE count + one-time-email batch-plan logic for Feature 2.5
 * (ADR 20261213-auth-rebuild-finish-joining). Two decided outcomes:
 *   - `summarizeStuck` — the admin health-view model (Task 2, M-K23): how many accounts are stuck by age,
 *     how many were resolved per day since the new flow went live, and whether the shown count is stale
 *     because a fresh recount is still running. The view NEVER contains an email address (0022/0640).
 *   - `planFinishJoiningBatch` — the one-time "finish joining" email send-plan (Task 4, D-21-A): which
 *     stuck accounts to email in THIS run, excluding any already emailed once (resume-safe, no duplicates),
 *     capped so the batch never eats the headroom live sign-up / reset email needs (0025/0026/0031).
 *
 * The destructive CLEANUP job (removing unconfirmed accounts, D-21-C, decided 2026-12-13) and its admin
 * health view live in `cleanup-accounts.ts` + `cleanup-decider.ts`, so the one irreversible operation is
 * reviewed on its own. This module stays the non-destructive count + one-time-email view.
 *
 * Layer: domain — pure functions over resolved data, no I/O, no wall clock (callers pass `now`).
 */

// ---- Task 2: the admin stuck-account health view (M-K23) --------------------------------------------

/** A computed snapshot of the stuck-account population, as the realization slice resolves it. */
export interface StuckSnapshot {
  /**
   * Stuck-account counts grouped by age bucket (e.g. "0-30d", "1-3m", "3-12m", "12m+"). VALUES are counts
   * only — never an address, name, or any PII (0022). The bucket keys are opaque labels chosen by the view.
   */
  byAge: Readonly<Record<string, number>>;
  /** Confirmed-per-day since the new flow went live (ISO date → count), for the "how many resolved" column. */
  resolvedPerDay: Readonly<Record<string, number>>;
  /** ms epoch the snapshot was computed. The view shows this as "last counted at …" (0027/0033). */
  countedAt: number;
  /** True when a fresh recount is still running and this is the last SAVED snapshot shown meanwhile (0033). */
  freshCountRunning: boolean;
}

/** The admin health-view model. No email address can appear here — it is not in the shape (0022/0640). */
export interface StuckSummary {
  /** Total stuck accounts (the sum across age buckets). */
  totalStuck: number;
  byAge: Readonly<Record<string, number>>;
  resolvedPerDay: Readonly<Record<string, number>>;
  /** ms epoch the shown count was computed (0027 shows "the time it was last counted"). */
  countedAt: number;
  /** The shown count is the last SAVED one while a fresh recount runs (0033). */
  stale: boolean;
  /** True when there are no stuck accounts left → the one-time email job sends nothing (0031). */
  empty: boolean;
}

/**
 * Build the admin health-view model from a resolved snapshot. Pure. The result carries counts only — the
 * type has no field for an address, so no email can leak into the view by construction (0022/0640). When a
 * fresh recount is running, the model is flagged `stale` and still shows the last saved count + its time
 * (0033). Zero stuck accounts → `empty`, which the batch planner reads as "send nothing" (0031).
 */
export function summarizeStuck(snap: StuckSnapshot): StuckSummary {
  const totalStuck = Object.values(snap.byAge).reduce((sum, n) => sum + n, 0);
  return {
    totalStuck,
    byAge: snap.byAge,
    resolvedPerDay: snap.resolvedPerDay,
    countedAt: snap.countedAt,
    stale: snap.freshCountRunning,
    empty: totalStuck === 0,
  };
}

// ---- Task 4: the one-time "finish joining" email batch plan (D-21-A, exactly once) ------------------

export interface BatchInput {
  /** Stuck account ids that are candidates for the one-time email, resolved by the realization slice. */
  candidates: readonly string[];
  /** Ids already sent the one-time email in a previous (possibly interrupted) run — never emailed twice. */
  alreadyEmailed: readonly string[];
  /** The whole-site hourly email cap (the D-51 limits family / page 06). */
  hourlyEmailLimit: number;
  /** Emails already sent this hour (live sign-up / reset + an earlier batch slice), counted toward the cap. */
  sentThisHour: number;
  /** Headroom reserved for LIVE sign-up / reset email so the batch can never block them (0026). */
  liveHeadroom: number;
}

export interface BatchPlan {
  /** The ids to email in THIS run — only unsent candidates, capped so live email is never blocked. */
  toSend: readonly string[];
  /** Candidates skipped because they were already emailed once (resume-safe; no duplicates — 0025). */
  skippedAlreadyEmailed: number;
  /** Candidates left for a later run because this run hit the cap (0026). */
  deferredForCap: number;
  /** The cap this run respected: max(0, hourlyEmailLimit − sentThisHour − liveHeadroom). */
  sendBudgetThisRun: number;
}

/**
 * Plan one pass of the one-time finish-joining email job. Pure and RESUME-SAFE: an id already in
 * `alreadyEmailed` is never sent again, so a run that stops after 20 of 40 and starts over sends only the
 * 20 that were missed, and no member gets two copies (0025). The run is capped at
 * `max(0, hourlyEmailLimit − sentThisHour − liveHeadroom)`, so live sign-up / reset email always keeps its
 * headroom and is never blocked by the batch (0026). No candidates (or none unsent) → `toSend` is empty, so
 * the job sends nothing (0031). Order is preserved, so repeated runs make steady, deterministic progress.
 */
export function planFinishJoiningBatch(input: BatchInput): BatchPlan {
  const emailedOnce = new Set(input.alreadyEmailed);
  const unsent = input.candidates.filter((id) => !emailedOnce.has(id));
  const skippedAlreadyEmailed = input.candidates.length - unsent.length;

  const sendBudgetThisRun = Math.max(
    0,
    input.hourlyEmailLimit - input.sentThisHour - input.liveHeadroom
  );
  const toSend = unsent.slice(0, sendBudgetThisRun);
  const deferredForCap = unsent.length - toSend.length;

  return { toSend, skippedAlreadyEmailed, deferredForCap, sendBudgetThisRun };
}
