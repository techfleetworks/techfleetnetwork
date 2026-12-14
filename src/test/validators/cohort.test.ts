import { describe, it, expect } from "vitest";
import {
  cohortFormSchema,
  COHORT_REGISTRATION_STATUSES,
  cohortRegistrationStatusLabel,
  canOpenRegistration,
  isRegistrationOpenStatus,
  type CohortRegistrationStatus,
} from "@/lib/validators/cohort";

const BASE = {
  label: "Spring 2026",
  start_date: "2026-03-01",
  end_date: "2026-04-30",
  registration_url: "https://example.com/register",
  meeting_url: "",
  timezone: "America/New_York",
  capacity: null,
};

describe("cohortFormSchema — schedule field", () => {
  it("defaults schedule to empty string when omitted", () => {
    const parsed = cohortFormSchema.parse(BASE);
    expect(parsed.schedule).toBe("");
  });

  it("accepts arbitrary safe HTML in schedule", () => {
    const parsed = cohortFormSchema.parse({
      ...BASE,
      schedule: "<p>Mondays 6pm</p><ul><li>Week 1</li></ul>",
    });
    expect(parsed.schedule).toContain("Mondays 6pm");
    expect(parsed.schedule).toContain("Week 1");
  });

  it("sanitizes script tags out of schedule at the validator boundary", () => {
    const parsed = cohortFormSchema.parse({
      ...BASE,
      schedule: "<p>ok</p><script>alert(1)</script>",
    });
    expect(parsed.schedule).not.toMatch(/<script/i);
    expect(parsed.schedule).toContain("ok");
  });

  it("rejects schedule above the 50,000 character ceiling", () => {
    const big = "x".repeat(50_001);
    const out = cohortFormSchema.safeParse({ ...BASE, schedule: big });
    expect(out.success).toBe(false);
  });

  it("still rejects end_date before start_date (existing behavior preserved)", () => {
    const out = cohortFormSchema.safeParse({
      ...BASE,
      start_date: "2026-04-30",
      end_date: "2026-03-01",
    });
    expect(out.success).toBe(false);
  });
});

describe("COHORT_REGISTRATION_STATUSES", () => {
  it("is exactly the four registration statuses, in timeline order", () => {
    expect(COHORT_REGISTRATION_STATUSES.map((s) => s.value)).toEqual([
      "coming_soon",
      "register_now",
      "live",
      "finished",
    ]);
  });

  it("labels each status for display", () => {
    expect(COHORT_REGISTRATION_STATUSES.map((s) => s.label)).toEqual([
      "Coming Soon",
      "Register Now",
      "Live",
      "Finished",
    ]);
  });

  it("cohortRegistrationStatusLabel maps a value to its label", () => {
    expect(cohortRegistrationStatusLabel("register_now")).toBe("Register Now");
    expect(cohortRegistrationStatusLabel("finished")).toBe("Finished");
  });

  it("cohortRegistrationStatusLabel falls back to the raw value for an unknown status", () => {
    expect(cohortRegistrationStatusLabel("bogus" as CohortRegistrationStatus)).toBe("bogus");
  });
});

describe("canOpenRegistration — mirrors the DB write guard (20261214120000/120100)", () => {
  const FUTURE = "2099-01-01";
  const PAST = "2000-01-01";

  it("allows opening any non-terminal cohort with a future (or today) end date", () => {
    // publish status no longer gates it (ADR 20261214) — draft/pending_review/published all open.
    for (const s of ["draft", "pending_review", "published"]) {
      expect(canOpenRegistration(s, FUTURE)).toBe(true);
    }
    // today itself still counts as open (>= current_date)
    expect(canOpenRegistration("published", new Date().toISOString().slice(0, 10))).toBe(true);
    // a null/unknown (non-terminal) status with a future date is openable too.
    expect(canOpenRegistration(null, FUTURE)).toBe(true);
  });

  it("rejects opening a terminal cohort (archived/cancelled), even future-dated", () => {
    expect(canOpenRegistration("archived", FUTURE)).toBe(false);
    expect(canOpenRegistration("cancelled", FUTURE)).toBe(false);
  });

  it("rejects opening a cohort whose end date has passed, or is missing", () => {
    expect(canOpenRegistration("published", PAST)).toBe(false);
    expect(canOpenRegistration("draft", PAST)).toBe(false);
    expect(canOpenRegistration("published", null)).toBe(false);
    expect(canOpenRegistration("published", undefined)).toBe(false);
  });

  it("isRegistrationOpenStatus flags exactly the open states", () => {
    expect(isRegistrationOpenStatus("register_now")).toBe(true);
    expect(isRegistrationOpenStatus("live")).toBe(true);
    expect(isRegistrationOpenStatus("coming_soon")).toBe(false);
    expect(isRegistrationOpenStatus("finished")).toBe(false);
  });
});
