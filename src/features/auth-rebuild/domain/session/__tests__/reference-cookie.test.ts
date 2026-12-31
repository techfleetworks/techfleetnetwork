import { describe, it, expect } from "vitest";
import {
  buildReferenceCookie,
  clearReferenceCookie,
  REFERENCE_COOKIE_NAME,
} from "../reference-cookie";

describe("reference-cookie (ADR 20261118 — the reference is only ever an HttpOnly __Host- cookie)", () => {
  it("RC-001: the cookie carries every attribute that keeps it out of page script's reach", () => {
    const c = buildReferenceCookie("ref-value", 3600);
    expect(c.startsWith(`${REFERENCE_COOKIE_NAME}=ref-value;`)).toBe(true);
    expect(REFERENCE_COOKIE_NAME.startsWith("__Host-")).toBe(true);
    for (const attr of ["Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=3600"]) {
      expect(c, attr).toContain(attr);
    }
    // __Host- forbids a Domain attribute; it must never appear.
    expect(c).not.toMatch(/Domain=/i);
  });

  it("RC-002: Max-Age is floored to a non-negative integer", () => {
    expect(buildReferenceCookie("r", 59.9)).toContain("Max-Age=59");
    expect(buildReferenceCookie("r", -10)).toContain("Max-Age=0");
  });

  it("RC-003: clearing uses Max-Age=0 and the same hardened attributes", () => {
    const c = clearReferenceCookie();
    expect(c).toContain("Max-Age=0");
    for (const attr of ["Path=/", "Secure", "HttpOnly", "SameSite=Strict"]) {
      expect(c).toContain(attr);
    }
    expect(c).not.toMatch(/Domain=/i);
  });
});
