import { describe, it, expect } from "vitest";
import { ok, err, isOk, isErr, assertNever, type Result } from "../result";

describe("auth-rebuild Result (ADR 20261208-ports-and-adapters)", () => {
  it("RES-001: ok() carries the value and narrows", () => {
    const r = ok(42);
    expect(r.ok).toBe(true);
    expect(isOk(r)).toBe(true);
    expect(isErr(r)).toBe(false);
    if (r.ok) expect(r.value).toBe(42);
  });

  it("RES-002: err() carries the error and narrows", () => {
    const r = err({ reason: "boom" });
    expect(r.ok).toBe(false);
    expect(isErr(r)).toBe(true);
    expect(isOk(r)).toBe(false);
    // Narrow via the isErr type guard: the app tsconfig sets `strict: false`, so negative discriminant
    // narrowing (`!r.ok` → the error member) is unreliable; the explicit predicate always narrows.
    if (isErr(r)) expect(r.error.reason).toBe("boom");
  });

  it("RES-003: a caller can exhaustively branch an ok|err Result", () => {
    const describe_ = (r: Result<number, string>): string => {
      if (isOk(r)) return `value:${r.value}`;
      if (isErr(r)) return `error:${r.error}`;
      return assertNever(r);
    };
    expect(describe_(ok(7))).toBe("value:7");
    expect(describe_(err("nope"))).toBe("error:nope");
  });

  it("RES-004: assertNever throws if an 'unreachable' branch is reached at runtime", () => {
    // Simulate a value the type system believed impossible (a drift a cast could introduce).
    const rogue = "surprise" as never;
    expect(() => assertNever(rogue)).toThrow(/unreachable variant/);
  });
});
