/**
 * cleanup-accounts — the PURE batch-plan + admin-health-view logic for the destructive unconfirmed-account
 * cleanup (Feature 2.5 Task 5; D-21-C, owner 2026-12-13; ADR 20261213-auth-rebuild-cleanup). The per-account
 * delete/keep decision is `cleanup-decider.ts`'s `decideCleanupEligibility`; THIS module runs it over a batch
 * and builds the admin's cleanup-health model. Two decided outcomes:
 *   - `planCleanupBatch` — one pass of the cleanup job (Task 5, 0639): which eligible accounts to hard-delete
 *     THIS run, bounded by a per-run blast-radius cap so a bug can never delete an unbounded number at once,
 *     and resume-safe (an already-deleted id is simply absent from the next run's candidates).
 *   - `summarizeCleanupHealth` — the admin cleanup-health model (0640): how many accounts are eligible now and
 *     how many were removed in the last day. Counts ONLY — the shape has no field for an address (0640).
 *
 * WHY A CAP ON A DESTRUCTIVE BATCH. Hard-delete is irreversible; an eligibility bug that marks the whole table
 * eligible must not empty it in one pass. `maxDeletesPerRun` bounds the damage of ANY single run to a reviewed
 * number, and the realization slice runs the plan in DRY-RUN first (log-only) before it ever deletes — the two
 * controls the compliance + OWASP skills require for a scheduled destructive job on live data.
 *
 * Layer: domain — pure functions over resolved data, no I/O, no wall clock (callers pass `now` via the context).
 */
import {
  decideCleanupEligibility,
  type CleanupAccountFacts,
  type CleanupContext,
} from "./cleanup-decider";

// ---- Task 5: one pass of the cleanup job (0639) -----------------------------------------------------

/** One candidate account for the cleanup pass: a stable id plus the facts the eligibility decider needs. */
export interface CleanupCandidate {
  id: string;
  facts: CleanupAccountFacts;
}

export interface CleanupBatchInput {
  /** The accounts to consider this run, resolved by the realization slice (already-deleted ids are absent). */
  candidates: readonly CleanupCandidate[];
  /**
   * The most accounts a SINGLE run may hard-delete — the blast-radius bound. A run never deletes more than
   * this; the rest defer to the next run (resume-safe). Must be a positive, whole number; a non-positive or
   * non-finite value is treated as 0 (delete nothing — fail-closed), so a misconfigured cap can never widen
   * the damage.
   */
  maxDeletesPerRun: number;
}

export interface CleanupBatchPlan {
  /** Ids to hard-delete THIS run — eligible accounts only, in candidate order, capped at `maxDeletesPerRun`. */
  toDelete: readonly string[];
  /** Accounts kept because a guard held (confirmed, signed in, no email, or still within the keep window). */
  kept: number;
  /** Accounts skipped this run because a confirmation is in flight (0637) — re-considered next run. */
  skippedInFlight: number;
  /** Eligible ids left for a later run because this run hit `maxDeletesPerRun` (0639 / blast-radius bound). */
  deferredForCap: number;
  /** The cap this run honored (the normalized, fail-closed `maxDeletesPerRun`). */
  deleteBudgetThisRun: number;
}

/**
 * Plan one pass of the destructive cleanup. Pure, resume-safe, blast-radius-bounded. Every candidate is run
 * through `decideCleanupEligibility`, so NO confirmed, signed-in, un-emailed, or within-window account can
 * ever reach `toDelete` (the guards live in one place — 0634/0636). An account mid-confirmation is skipped
 * this run, not deleted (0637). Eligible ids beyond the per-run cap defer to the next run; order is preserved,
 * so repeated runs make steady, deterministic progress until every eligible account is gone (0639).
 */
export function planCleanupBatch(input: CleanupBatchInput, ctx: CleanupContext): CleanupBatchPlan {
  const deleteBudgetThisRun =
    Number.isFinite(input.maxDeletesPerRun) && input.maxDeletesPerRun > 0
      ? Math.trunc(input.maxDeletesPerRun)
      : 0;

  const eligible: string[] = [];
  let kept = 0;
  let skippedInFlight = 0;

  for (const candidate of input.candidates) {
    const decision = decideCleanupEligibility(candidate.facts, ctx);
    if (decision.action === "delete") {
      eligible.push(candidate.id);
    } else if (decision.disposition === "confirmation_in_flight") {
      skippedInFlight++;
    } else {
      kept++;
    }
  }

  const toDelete = eligible.slice(0, deleteBudgetThisRun);
  const deferredForCap = eligible.length - toDelete.length;

  return { toDelete, kept, skippedInFlight, deferredForCap, deleteBudgetThisRun };
}

// ---- Task 5: the admin cleanup-health view (0640) ---------------------------------------------------

/** A computed snapshot of the cleanup's state, as the realization slice resolves it (counts only). */
export interface CleanupHealthSnapshot {
  /** How many accounts are eligible for hard-delete right now (never confirmed / signed in, past the window). */
  eligibleNow: number;
  /**
   * How many accounts were hard-deleted in the last day. Resolved by a date-bounded query in the realization
   * slice — the date arithmetic is NOT done here (this layer has no wall clock), it is passed in already counted.
   */
  removedInLastDay: number;
  /** Hard-deletes per day (ISO date → count), for the "removed over time" column. Counts only, no address. */
  removedPerDay: Readonly<Record<string, number>>;
  /** ms epoch the snapshot was computed. Shown as "last counted at …". */
  countedAt: number;
  /** True when a fresh recount is still running and this is the last SAVED snapshot shown meanwhile. */
  freshCountRunning: boolean;
}

/** The admin cleanup-health model. No email address can appear here — it is not in the shape (0640). */
export interface CleanupHealth {
  eligibleNow: number;
  removedInLastDay: number;
  /** Total hard-deletes across the snapshot's window (the sum of `removedPerDay`). */
  totalRemoved: number;
  removedPerDay: Readonly<Record<string, number>>;
  countedAt: number;
  /** The shown counts are the last SAVED ones while a fresh recount runs. */
  stale: boolean;
}

/**
 * Build the admin cleanup-health model from a resolved snapshot. Pure. The result carries counts only — the
 * type has no field for an address, so no email can leak into the view by construction (0640). It composes
 * with the stuck-account view (`summarizeStuck`): that one owns the stuck population; this one owns the
 * deletion outcomes, so the two counts never duplicate a fact.
 */
export function summarizeCleanupHealth(snap: CleanupHealthSnapshot): CleanupHealth {
  const totalRemoved = Object.values(snap.removedPerDay).reduce((sum, n) => sum + n, 0);
  return {
    eligibleNow: snap.eligibleNow,
    removedInLastDay: snap.removedInLastDay,
    totalRemoved,
    removedPerDay: snap.removedPerDay,
    countedAt: snap.countedAt,
    stale: snap.freshCountRunning,
  };
}
