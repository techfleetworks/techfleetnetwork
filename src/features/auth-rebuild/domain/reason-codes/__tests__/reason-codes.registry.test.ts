import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  REASON_CODES_REGISTRY,
  REASON_CODE_MESSAGES,
  REASON_CODE_CAUSES,
} from "../reason-codes.registry";
import {
  REASON_CODES,
  CAUSE_TAGS,
  reasonCodeRegistrySchema,
  reasonCodeEntrySchema,
} from "../reason-codes.schema";
import { toReasonCode, isReasonCode, UNKNOWN_REASON_CODE } from "../reason-codes.mapping";
// The old DOMAIN list is plain TS (no Deno import) — safe to import and compare against.
import { AUTH_ERROR_CODES } from "../../../../auth/domain/auth-codes";

describe("reason-code registry (Feature 1.9, D-6/D-70)", () => {
  it("RC-001: defines every closed-list code exactly once, with a message and a cause", () => {
    expect(REASON_CODES_REGISTRY.map((e) => e.code).sort()).toEqual([...REASON_CODES].sort());
    for (const e of REASON_CODES_REGISTRY) {
      expect(e.message.length).toBeGreaterThan(0);
      expect(CAUSE_TAGS).toContain(e.cause);
    }
  });

  it("RC-002: is deeply frozen so no consumer can mutate the shared list, a message, or a tag", () => {
    expect(Object.isFrozen(REASON_CODES_REGISTRY)).toBe(true);
    expect(() => {
      // @ts-expect-error — mutating a frozen entry must not compile or run
      REASON_CODES_REGISTRY[0].message = "tampered";
    }).toThrow();
    expect(Object.isFrozen(REASON_CODE_MESSAGES)).toBe(true);
  });

  it("RC-003: the registry satisfies its own contract (parse does not throw)", () => {
    expect(() => reasonCodeRegistrySchema.parse(REASON_CODES_REGISTRY)).not.toThrow();
  });

  // ---- completeness / discrimination: the schema must REJECT a broken list ----

  it("RC-004: rejects a list that drops a code (incomplete list fails the gate)", () => {
    const missingOne = REASON_CODES_REGISTRY.slice(1); // drop the first entry
    expect(reasonCodeRegistrySchema.safeParse(missingOne).success).toBe(false);
  });

  it("RC-005: rejects a duplicate code (a code cannot carry two messages/tags)", () => {
    const dup = [...REASON_CODES_REGISTRY, { ...REASON_CODES_REGISTRY[0] }];
    expect(reasonCodeRegistrySchema.safeParse(dup).success).toBe(false);
  });

  it("RC-006: rejects an off-list code (TR-1: no code outside the closed list)", () => {
    expect(
      reasonCodeEntrySchema.safeParse({ code: "totally_made_up", message: "x", cause: "system" })
        .success
    ).toBe(false);
  });

  it("RC-007: rejects an untagged / mis-shaped entry (TR-2: every code has a cause tag)", () => {
    // missing cause
    expect(
      reasonCodeEntrySchema.safeParse({ code: "invalid_credentials", message: "x" }).success
    ).toBe(false);
    // unknown cause value
    expect(
      reasonCodeEntrySchema.safeParse({
        code: "invalid_credentials",
        message: "x",
        cause: "aliens",
      }).success
    ).toBe(false);
    // extra field (.strict) — a smuggled second message
    expect(
      reasonCodeEntrySchema.safeParse({
        code: "invalid_credentials",
        message: "x",
        cause: "system",
        altMessage: "y",
      }).success
    ).toBe(false);
  });

  it("RC-008: pins the catch-all 'unexpected' code to cause 'system' (TR-2 unknown ⇒ our system)", () => {
    expect(REASON_CODE_CAUSES.unexpected).toBe("system");
    const tampered = REASON_CODES_REGISTRY.map((e) =>
      e.code === "unexpected" ? { ...e, cause: "person" as const } : { ...e }
    );
    expect(reasonCodeRegistrySchema.safeParse(tampered).success).toBe(false);
  });

  // ---- TR-7 / D-41: this one list replaces the old 19-code and 18-code lists ----
  //
  // Feature 3.3 DRAFT (pending owner review via CODEOWNERS on this reason-codes/ path): two
  // member-facing session-lifecycle sign-out reasons extend the unified list BEYOND the legacy
  // 19-code superset, because the session-end screens render an idle vs absolute message keyed by
  // reason. The closed list is still pinned EXACTLY here (legacy 19 + these enumerated additions),
  // so an accidental, misspelled, or unreviewed code — or a dropped legacy code — still fails RC-009.
  const SESSION_LIFECYCLE_DRAFT_CODES = ["session_idle_timeout", "session_absolute_limit"] as const;

  it("RC-009: the closed list equals the legacy 19-code list plus the enumerated session-lifecycle additions", () => {
    expect([...REASON_CODES].sort()).toEqual(
      [...AUTH_ERROR_CODES, ...SESSION_LIFECYCLE_DRAFT_CODES].sort()
    );
  });

  it("RC-010: the old auth-broker 18-code list is a strict subset of the closed list", () => {
    // Read the REAL broker file text (it uses a Deno esm.sh import, so we parse text, not import it)
    // and prove every broker code is on the closed list — the 'replaces the 18-code list' half of TR-7.
    const brokerSrc = readFileSync(
      resolve(process.cwd(), "supabase/functions/auth-broker/schemas.ts"),
      "utf8"
    );
    const enumBlock = brokerSrc.match(/AUTH_ERROR_CODE\s*=\s*z\.enum\(\[([\s\S]*?)\]\)/);
    expect(enumBlock, "could not find AUTH_ERROR_CODE enum in auth-broker/schemas.ts").toBeTruthy();
    const brokerCodes = (enumBlock![1].match(/"([a-z_]+)"/g) ?? []).map((s) => s.replace(/"/g, ""));
    expect(brokerCodes.length).toBe(18);
    for (const code of brokerCodes) {
      expect(REASON_CODES, `broker code "${code}" must be on the closed list`).toContain(code);
    }
    // The domain extra (account_exists) is the one code the broker list does not carry.
    expect(brokerCodes).not.toContain("account_exists");
  });

  // ---- TAC-6: an old unrecognized code maps to unknown (our system) ----

  it("RC-011: toReasonCode passes a recognized code through unchanged", () => {
    expect(toReasonCode("invalid_credentials")).toBe("invalid_credentials");
    expect(toReasonCode("account_exists")).toBe("account_exists");
  });

  it("RC-012: toReasonCode maps anything off-list (incl. null/empty) to 'unexpected' (system)", () => {
    expect(toReasonCode("some_old_dropped_code")).toBe(UNKNOWN_REASON_CODE);
    expect(toReasonCode("")).toBe(UNKNOWN_REASON_CODE);
    expect(toReasonCode(null)).toBe(UNKNOWN_REASON_CODE);
    expect(toReasonCode(undefined)).toBe(UNKNOWN_REASON_CODE);
    expect(REASON_CODE_CAUSES[UNKNOWN_REASON_CODE]).toBe("system");
  });

  it("RC-013: isReasonCode is true only for closed-list members", () => {
    expect(isReasonCode("mfa_required")).toBe(true);
    expect(isReasonCode("nope")).toBe(false);
    expect(isReasonCode(42)).toBe(false);
  });

  it("RC-014: screen text comes only from the shared message map, keyed by every code (TR-3)", () => {
    for (const code of REASON_CODES) {
      expect(typeof REASON_CODE_MESSAGES[code]).toBe("string");
      expect(REASON_CODE_MESSAGES[code].length).toBeGreaterThan(0);
    }
    expect(Object.keys(REASON_CODE_MESSAGES).sort()).toEqual([...REASON_CODES].sort());
  });
});
