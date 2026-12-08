import { describe, it, expect, beforeEach } from "vitest";
import {
  AUTH_CUTOVER_FLAGS,
  AUTH_CUTOVER_FLAG_KEYS,
  type AuthCutoverFlow,
} from "../cutover-flags";
import { isFlowOnRebuild } from "../../service/cutover";
import { __resetFeatureFlagsForTest } from "@/services/feature-flags.service";

describe("auth cutover flags (ADR 20261208-auth-cutover-flags)", () => {
  beforeEach(() => __resetFeatureFlagsForTest());

  it("CF-001: there is exactly one key per flow and all keys are unique", () => {
    const flows = Object.keys(AUTH_CUTOVER_FLAGS) as AuthCutoverFlow[];
    expect(flows.length).toBe(AUTH_CUTOVER_FLAG_KEYS.length);
    expect(new Set(AUTH_CUTOVER_FLAG_KEYS).size).toBe(AUTH_CUTOVER_FLAG_KEYS.length);
  });

  it("CF-002: every key uses the auth_ prefix (one namespace)", () => {
    for (const key of AUTH_CUTOVER_FLAG_KEYS) expect(key.startsWith("auth_")).toBe(true);
  });

  it("CF-003: INERT — every flow resolves OFF with no flag snapshot (safe default)", () => {
    const flows = Object.keys(AUTH_CUTOVER_FLAGS) as AuthCutoverFlow[];
    for (const flow of flows) {
      expect(isFlowOnRebuild(flow)).toBe(false);
      expect(isFlowOnRebuild(flow, "any-user-id")).toBe(false);
    }
  });

  it("CF-004: the key registry is frozen (cannot be mutated at runtime)", () => {
    expect(Object.isFrozen(AUTH_CUTOVER_FLAG_KEYS)).toBe(true);
  });
});
