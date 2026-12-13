/**
 * Unit proof of the sign-up input rules (Feature 2.1 / 2.4). Deterministic and pure: the boundaries
 * (email format + length, the four password kinds, the byte cap, the two required consents, the
 * privileged-field strip) are pinned here at the layer where `@/`-free relative imports resolve. The BDD
 * steps re-run the SAME functions against the owned scenarios; this file pins the exact edges.
 */
import { describe, it, expect } from "vitest";
import { AUTH_SETTINGS } from "../../settings/auth-settings.registry";
import {
  EMAIL_MAX_LENGTH,
  normalizeEmail,
  classifyEmail,
  checkPassword,
  byteLength,
  requiredConsentMet,
  stripPrivilegedFields,
  ALLOWED_SIGNUP_FIELDS,
  type SignupConsent,
} from "../signup-rules";

const P = AUTH_SETTINGS.password;
/** A password that satisfies the registry policy (length + 4 kinds + byte cap). */
const GOOD = "Abcdef1!ghij";

describe("normalizeEmail", () => {
  it("trims and lowercases so one identity has one key", () => {
    expect(normalizeEmail("  Ana@Example.com ")).toBe("ana@example.com");
    expect(normalizeEmail("ANA@EXAMPLE.COM")).toBe("ana@example.com");
  });
});

describe("classifyEmail", () => {
  it("accepts a plausible single-line address", () => {
    expect(classifyEmail("ana@example.com")).toBe("ok");
  });
  it("rejects a header-injection attempt (newline / CR / tab / space) as a format error", () => {
    expect(classifyEmail("ana@example.com\nbcc: evil@x.com")).toBe("format");
    expect(classifyEmail("ana@example.com\r\nbcc:x")).toBe("format");
    expect(classifyEmail("a b@example.com")).toBe("format");
  });
  it("rejects a value that is not local@domain.tld", () => {
    expect(classifyEmail("not-an-email")).toBe("format");
    expect(classifyEmail("a@b")).toBe("format");
    expect(classifyEmail("@example.com")).toBe("format");
  });
  it("flags an over-length address at the RFC 5321 boundary", () => {
    const local = "a".repeat(EMAIL_MAX_LENGTH - "@example.com".length);
    const at254 = `${local}@example.com`;
    expect(at254.length).toBe(EMAIL_MAX_LENGTH);
    expect(classifyEmail(at254)).toBe("ok");
    expect(classifyEmail(`a${at254}`)).toBe("too_long");
  });
});

describe("byteLength", () => {
  it("counts UTF-8 bytes, not characters (the unit the 72-byte cap uses)", () => {
    expect(byteLength("abc")).toBe(3);
    expect(byteLength("é")).toBe(2); // 2 UTF-8 bytes
    expect(byteLength("😀")).toBe(4);
  });
});

describe("checkPassword", () => {
  it("accepts a password meeting length, all four kinds, and the byte cap", () => {
    expect(checkPassword(GOOD)).toEqual({ ok: true });
  });
  it("refuses one character below the minimum length first", () => {
    const short = "Ab1!".padEnd(P.minLength - 1, "x").slice(0, P.minLength - 1);
    expect(short.length).toBe(P.minLength - 1);
    expect(checkPassword(short)).toEqual({ ok: false, violation: "too_short" });
  });
  it("accepts exactly the minimum length", () => {
    const min = ("Abcdefg1!" + "zzzzzzzzzzzz").slice(0, P.minLength);
    expect(min.length).toBe(P.minLength);
    expect(checkPassword(min).ok).toBe(true);
  });
  it("refuses a password missing a required kind", () => {
    expect(checkPassword("abcdefghijkl")).toEqual({ ok: false, violation: "missing_kinds" });
  });
  it("refuses a password over the byte cap, measured in bytes", () => {
    const over = "Aa1!" + "x".repeat(P.maxBytes); // > maxBytes bytes
    expect(byteLength(over)).toBeGreaterThan(P.maxBytes);
    expect(checkPassword(over)).toEqual({ ok: false, violation: "too_long" });
  });
  it("accepts a password at exactly the byte cap", () => {
    const at = "Aa1!" + "x".repeat(P.maxBytes - 4);
    expect(byteLength(at)).toBe(P.maxBytes);
    expect(checkPassword(at).ok).toBe(true);
  });
});

describe("requiredConsentMet", () => {
  const base: SignupConsent = { ageAttested: false, privacyTerms: false, marketing: false };
  it("needs BOTH the 18+ and the privacy/terms boxes", () => {
    expect(requiredConsentMet({ ...base, ageAttested: true, privacyTerms: true })).toBe(true);
    expect(requiredConsentMet({ ...base, ageAttested: true })).toBe(false);
    expect(requiredConsentMet({ ...base, privacyTerms: true })).toBe(false);
  });
  it("ignores the optional marketing box", () => {
    expect(requiredConsentMet({ ageAttested: true, privacyTerms: true, marketing: false })).toBe(
      true
    );
    expect(requiredConsentMet({ ageAttested: true, privacyTerms: true, marketing: true })).toBe(
      true
    );
  });
});

describe("stripPrivilegedFields", () => {
  it("passes a request carrying only the allowed fields", () => {
    expect(stripPrivilegedFields([...ALLOWED_SIGNUP_FIELDS])).toEqual({
      injectedFieldPresent: false,
    });
  });
  it("flags any unknown / privileged field (role, is_admin, nested) without reading it", () => {
    expect(stripPrivilegedFields(["email", "password", "role"]).injectedFieldPresent).toBe(true);
    expect(stripPrivilegedFields(["email", "is_admin"]).injectedFieldPresent).toBe(true);
    expect(stripPrivilegedFields(["email", "app_metadata.role"]).injectedFieldPresent).toBe(true);
  });
});
