/**
 * Unit floor for the stuck-account count + one-time-email batch plan (Feature 2.5, Tasks 2 + 4). Proves the
 * DECIDED outcomes; the same functions are driven by the executable BDD steps.
 */
import { describe, it, expect } from "vitest";
import {
  summarizeStuck,
  planFinishJoiningBatch,
  type StuckSnapshot,
  type BatchInput,
} from "../stuck-accounts";

const snapshot = (over: Partial<StuckSnapshot> = {}): StuckSnapshot => ({
  byAge: { "0-30d": 5, "1-3m": 10, "12m+": 3 },
  resolvedPerDay: { "2026-12-10": 4, "2026-12-11": 7 },
  countedAt: 1_700_000_000_000,
  freshCountRunning: false,
  ...over,
});

describe("summarizeStuck — admin health view (0022/0027/0031/0033, M-K23)", () => {
  it("totals the age buckets and surfaces the counted-at time (0022/0027)", () => {
    const s = summarizeStuck(snapshot());
    expect(s.totalStuck).toBe(18);
    expect(s.countedAt).toBe(1_700_000_000_000);
    expect(s.byAge).toEqual({ "0-30d": 5, "1-3m": 10, "12m+": 3 });
    expect(s.resolvedPerDay).toEqual({ "2026-12-10": 4, "2026-12-11": 7 });
  });

  it("carries NO email address — the shape cannot hold one (0022/0640)", () => {
    const s = summarizeStuck(snapshot());
    // The summary is counts + timestamps only; prove no stringly PII leaked into any value.
    const flat = JSON.stringify(s);
    expect(flat).not.toMatch(/@/);
  });

  it("no stuck accounts left → empty, so the one-time email job sends nothing (0031)", () => {
    const s = summarizeStuck(snapshot({ byAge: {} }));
    expect(s.totalStuck).toBe(0);
    expect(s.empty).toBe(true);
  });

  it("a fresh recount running → stale, showing the last saved count + time (0033)", () => {
    const s = summarizeStuck(snapshot({ freshCountRunning: true }));
    expect(s.stale).toBe(true);
    expect(s.totalStuck).toBe(18);
    expect(s.countedAt).toBe(1_700_000_000_000);
  });
});

describe("planFinishJoiningBatch — one-time email send plan (0025/0026/0031, D-21-A)", () => {
  const base = (over: Partial<BatchInput> = {}): BatchInput => ({
    candidates: ["a", "b", "c", "d"],
    alreadyEmailed: [],
    hourlyEmailLimit: 100,
    sentThisHour: 0,
    liveHeadroom: 0,
    ...over,
  });

  it("sends all unsent candidates when the cap is roomy", () => {
    const p = planFinishJoiningBatch(base());
    expect(p.toSend).toEqual(["a", "b", "c", "d"]);
    expect(p.skippedAlreadyEmailed).toBe(0);
    expect(p.deferredForCap).toBe(0);
  });

  it("resume-safe: a stopped run (20 of 40) sends only the missed 20, no duplicates (0025)", () => {
    const candidates = Array.from({ length: 40 }, (_, i) => `u${i}`);
    const alreadyEmailed = candidates.slice(0, 20);
    const p = planFinishJoiningBatch(base({ candidates, alreadyEmailed }));
    expect(p.skippedAlreadyEmailed).toBe(20);
    expect(p.toSend).toHaveLength(20);
    expect(p.toSend).toEqual(candidates.slice(20));
    // no id is ever both skipped and sent
    expect(p.toSend.some((id) => alreadyEmailed.includes(id))).toBe(false);
  });

  it("respects the hourly cap minus live headroom — live email is never blocked (0026)", () => {
    // limit 10, 3 already sent this hour, reserve 2 for live → budget 5.
    const candidates = Array.from({ length: 9 }, (_, i) => `u${i}`);
    const p = planFinishJoiningBatch(
      base({ candidates, hourlyEmailLimit: 10, sentThisHour: 3, liveHeadroom: 2 })
    );
    expect(p.sendBudgetThisRun).toBe(5);
    expect(p.toSend).toHaveLength(5);
    expect(p.deferredForCap).toBe(4);
  });

  it("a zero or negative budget sends nothing (the batch never pushes past the cap)", () => {
    const p = planFinishJoiningBatch(
      base({ hourlyEmailLimit: 2, sentThisHour: 2, liveHeadroom: 1 })
    );
    expect(p.sendBudgetThisRun).toBe(0);
    expect(p.toSend).toEqual([]);
    expect(p.deferredForCap).toBe(4);
  });

  it("no candidates → sends nothing (0031)", () => {
    const p = planFinishJoiningBatch(base({ candidates: [] }));
    expect(p.toSend).toEqual([]);
    expect(p.skippedAlreadyEmailed).toBe(0);
    expect(p.deferredForCap).toBe(0);
  });
});
