/**
 * Units for the cleanup batch plan + admin cleanup-health view (Feature 2.5 Task 5; D-21-C). These prove the
 * batch is blast-radius-bounded and that NO confirmed / signed-in / un-emailed account can ever reach the
 * delete list (0639), and that the admin view is counts-only with no address by construction (0640).
 */
import { describe, it, expect } from "vitest";
import {
  planCleanupBatch,
  summarizeCleanupHealth,
  type CleanupCandidate,
} from "../cleanup-accounts";
import { CLEANUP_KEEP_WINDOW_MS } from "../../settings/auth-settings.registry";

const NOW = 1_800_000_000_000;
const PAST = NOW - CLEANUP_KEEP_WINDOW_MS - 1; // emailed just past the window
const RECENT = NOW - 1000; // emailed just now (within the window)

function candidate(id: string, facts: Partial<CleanupCandidate["facts"]> = {}): CleanupCandidate {
  return {
    id,
    facts: {
      confirmed: false,
      everSignedIn: false,
      finishJoiningEmailSentAt: PAST,
      lastCodeSentAt: null,
      ...facts,
    },
  };
}

describe("planCleanupBatch — one destructive pass, bounded and safe (0639)", () => {
  it("deletes every eligible account and keeps the rest", () => {
    const plan = planCleanupBatch(
      {
        candidates: [
          candidate("elig-1"),
          candidate("confirmed", { confirmed: true }),
          candidate("signed-in", { everSignedIn: true }),
          candidate("no-email", { finishJoiningEmailSentAt: null }),
          candidate("too-recent", { finishJoiningEmailSentAt: RECENT }),
          candidate("elig-2"),
        ],
        maxDeletesPerRun: 100,
      },
      { now: NOW }
    );
    expect(plan.toDelete).toEqual(["elig-1", "elig-2"]);
    expect(plan.kept).toBe(4);
    expect(plan.deferredForCap).toBe(0);
  });

  // @security: at 10k scale, not one confirmed or signed-in account appears in the delete list.
  it("never deletes a confirmed or signed-in account in a large batch", () => {
    const candidates: CleanupCandidate[] = [];
    for (let i = 0; i < 10_000; i++) candidates.push(candidate(`elig-${i}`));
    for (let i = 0; i < 500; i++) candidates.push(candidate(`conf-${i}`, { confirmed: true }));
    for (let i = 0; i < 500; i++) candidates.push(candidate(`used-${i}`, { everSignedIn: true }));

    const plan = planCleanupBatch({ candidates, maxDeletesPerRun: 20_000 }, { now: NOW });

    expect(plan.toDelete).toHaveLength(10_000);
    expect(plan.toDelete.some((id) => id.startsWith("conf-") || id.startsWith("used-"))).toBe(
      false
    );
    expect(plan.kept).toBe(1000);
  });

  it("skips accounts mid-confirmation this run (0637) without deleting them", () => {
    const plan = planCleanupBatch(
      {
        candidates: [candidate("elig"), candidate("in-flight", { lastCodeSentAt: NOW - 1000 })],
        maxDeletesPerRun: 100,
      },
      { now: NOW }
    );
    expect(plan.toDelete).toEqual(["elig"]);
    expect(plan.skippedInFlight).toBe(1);
  });

  it("honors the per-run blast-radius cap and defers the rest (resume-safe)", () => {
    const plan = planCleanupBatch(
      { candidates: [candidate("a"), candidate("b"), candidate("c")], maxDeletesPerRun: 2 },
      { now: NOW }
    );
    expect(plan.toDelete).toEqual(["a", "b"]);
    expect(plan.deferredForCap).toBe(1);
  });

  // @security: a misconfigured (non-positive / non-finite) cap deletes NOTHING, never everything.
  it("deletes nothing when the cap is zero, negative, or non-finite (fail-closed)", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const plan = planCleanupBatch(
        { candidates: [candidate("a"), candidate("b")], maxDeletesPerRun: bad },
        { now: NOW }
      );
      expect(plan.toDelete).toEqual([]);
      expect(plan.deferredForCap).toBe(2);
    }
  });
});

describe("summarizeCleanupHealth — admin view, counts only (0640)", () => {
  it("sums deletions and exposes no address field", () => {
    const health = summarizeCleanupHealth({
      eligibleNow: 12,
      removedInLastDay: 3,
      removedPerDay: { "2026-12-11": 4, "2026-12-12": 2, "2026-12-13": 3 },
      countedAt: NOW,
      freshCountRunning: false,
    });
    expect(health.eligibleNow).toBe(12);
    expect(health.removedInLastDay).toBe(3);
    expect(health.totalRemoved).toBe(9);
    expect(health.stale).toBe(false);
    // No address/email/name field anywhere in the model (PII-free by construction).
    expect(JSON.stringify(health)).not.toMatch(/@|email|address|name/i);
  });

  it("flags the shown counts stale while a fresh recount runs", () => {
    const health = summarizeCleanupHealth({
      eligibleNow: 0,
      removedInLastDay: 0,
      removedPerDay: {},
      countedAt: NOW,
      freshCountRunning: true,
    });
    expect(health.stale).toBe(true);
    expect(health.totalRemoved).toBe(0);
  });
});
