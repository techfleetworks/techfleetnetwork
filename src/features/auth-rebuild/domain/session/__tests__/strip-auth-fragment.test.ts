import { describe, it, expect } from "vitest";
import {
  planAuthFragmentStrip,
  AUTH_TOKEN_SECRET_KEYS,
  AUTH_TOKEN_METADATA_KEYS,
} from "../strip-auth-fragment";

// SEC-3 (Feature 3.3, Task 6; D-43 / D-44): the rebuild never takes a session from the page address.
// A login token in the fragment must be detected and removed, never consumed. These tests are
// discriminating: break the key set or the secret-vs-metadata split and a specific case turns red.

const AT = "access_token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.header.sig";
const RT = "refresh_token=v1.Mr3fRe5hT0k3nSecretValue";

describe("strip-auth-fragment: SEC-3 detect-and-strip login tokens from the URL fragment", () => {
  it("STRIP-001: a Google implicit bounce (#access_token=…&refresh_token=…) is flagged and stripped (AUTH-BDD-0469, 0470)", () => {
    const plan = planAuthFragmentStrip(`#${AT}&${RT}&token_type=bearer&expires_in=3600`);
    expect(plan.hadAuthTokens).toBe(true);
    expect(plan.removedKeys).toContain("access_token");
    expect(plan.removedKeys).toContain("refresh_token");
    // nothing non-auth was in the fragment, so it clears to empty
    expect(plan.cleanedHash).toBe("");
  });

  it("STRIP-002: login tokens never remain in the address — cleanedHash holds no token key (AUTH-BDD-0508)", () => {
    const plan = planAuthFragmentStrip(`#${AT}&${RT}`);
    for (const key of AUTH_TOKEN_SECRET_KEYS) {
      expect(plan.cleanedHash).not.toContain(key);
    }
  });

  it("STRIP-003: an unrelated fragment param is preserved while the token is removed (AUTH-BDD-0743)", () => {
    const plan = planAuthFragmentStrip(`#${AT}&tab=billing&section=plan`);
    expect(plan.hadAuthTokens).toBe(true);
    expect(plan.removedKeys).toEqual(["access_token"]);
    expect(plan.cleanedHash).toBe("tab=billing&section=plan");
  });

  it("STRIP-004: a plain anchor is not an auth token — left untouched", () => {
    const plan = planAuthFragmentStrip("#pricing");
    expect(plan.hadAuthTokens).toBe(false);
    expect(plan.removedKeys).toEqual([]);
    expect(plan.cleanedHash).toBe("pricing");
  });

  it("STRIP-005: an empty or missing fragment yields an empty, token-free plan", () => {
    for (const raw of ["", "#"]) {
      const plan = planAuthFragmentStrip(raw);
      expect(plan.hadAuthTokens).toBe(false);
      expect(plan.cleanedHash).toBe("");
      expect(plan.removedKeys).toEqual([]);
    }
  });

  it("STRIP-006: a shared link carrying only an access_token is flagged so the bootstrap refuses it (AUTH-BDD-0830)", () => {
    const plan = planAuthFragmentStrip(`#${AT}`);
    expect(plan.hadAuthTokens).toBe(true);
    expect(plan.cleanedHash).toBe("");
  });

  it("STRIP-007: every secret-bearing key is detected, not only access/refresh", () => {
    for (const key of AUTH_TOKEN_SECRET_KEYS) {
      const plan = planAuthFragmentStrip(`#${key}=secretvalue`);
      expect(plan.hadAuthTokens, `${key} should flag hadAuthTokens`).toBe(true);
      expect(plan.removedKeys).toEqual([key]);
      expect(plan.cleanedHash).toBe("");
    }
  });

  it("STRIP-008: grant metadata alone (no secret) is stripped but does NOT count as a login token", () => {
    const plan = planAuthFragmentStrip("#token_type=bearer&expires_in=3600&expires_at=9999999999");
    expect(plan.hadAuthTokens).toBe(false); // discriminates secret keys from metadata keys
    for (const key of AUTH_TOKEN_METADATA_KEYS) {
      expect(plan.removedKeys).toContain(key);
    }
    expect(plan.cleanedHash).toBe("");
  });

  it("STRIP-009: removedKeys and the whole plan leak no token VALUE — names only", () => {
    const secret = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.leakme.sig";
    const plan = planAuthFragmentStrip(`#access_token=${secret}&refresh_token=${secret}`);
    const serialized = JSON.stringify(plan);
    expect(serialized).not.toContain(secret);
    expect(plan.removedKeys).toEqual(["access_token", "refresh_token"]);
  });

  it("STRIP-010: a fragment with no leading # and out-of-order params keeps kept params in place", () => {
    const plan = planAuthFragmentStrip(`first=1&${RT}&last=9`);
    expect(plan.hadAuthTokens).toBe(true);
    expect(plan.removedKeys).toEqual(["refresh_token"]);
    expect(plan.cleanedHash).toBe("first=1&last=9");
  });

  it("STRIP-011: `type=recovery` is not over-reached — only the accompanying token is stripped", () => {
    // `type` is owned by the reset flow, not this SEC-3 control; we strip the token, keep `type`.
    const plan = planAuthFragmentStrip(`#${AT}&type=recovery`);
    expect(plan.removedKeys).toEqual(["access_token"]);
    expect(plan.cleanedHash).toBe("type=recovery");
  });
});
