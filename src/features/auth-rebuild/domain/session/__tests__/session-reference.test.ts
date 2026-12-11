import { describe, it, expect } from "vitest";
import { isErr } from "../../result";
import { parseReference, formatReference, constantTimeEqual } from "../session-reference";

const UUID = "11111111-2222-4333-8444-555555555555";
const SECRET = "abcdEFGH_ijklMNOP-qrst"; // 22 base64url chars (128-bit secret)

describe("session-reference (ADR 20261211-auth-rebuild-session-store)", () => {
  it("SR-001: formats and round-trips a well-formed reference", () => {
    const raw = formatReference(UUID, SECRET);
    expect(raw).toBe(`${UUID}.${SECRET}`);
    const r = parseReference(raw);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.lookupId).toBe(UUID);
      expect(r.value.secret).toBe(SECRET);
    }
  });

  it("SR-002: empty / null / undefined is `empty`, not a lookup", () => {
    for (const v of ["", null, undefined]) {
      const r = parseReference(v as string);
      expect(r.ok).toBe(false);
      if (isErr(r)) expect(r.error.kind).toBe("empty");
    }
  });

  it("SR-003: malformed shapes are refused before any store lookup", () => {
    const bad = [
      "no-separator",
      `${UUID}.`, // empty secret
      `.${SECRET}`, // empty lookup
      `${UUID}.${SECRET}.extra`, // two separators
      `not-a-uuid.${SECRET}`,
      `${UUID}.short`, // secret under 22 chars
      `${UUID}.${"x".repeat(65)}`, // secret over the max
      `${UUID}.has spaces not base64url!!`,
    ];
    for (const raw of bad) {
      const r = parseReference(raw);
      expect(r.ok, raw).toBe(false);
      if (isErr(r)) expect(r.error.kind).toBe("malformed");
    }
  });

  it("SR-004: constantTimeEqual is true only on exact match, across length differences", () => {
    expect(constantTimeEqual("abc123", "abc123")).toBe(true);
    expect(constantTimeEqual("abc123", "abc124")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false); // length differs
    expect(constantTimeEqual("", "")).toBe(true);
    expect(constantTimeEqual("a", "")).toBe(false);
  });
});
