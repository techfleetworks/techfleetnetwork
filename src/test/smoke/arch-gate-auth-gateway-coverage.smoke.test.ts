// Keeps the arch-gate rule "Auth-aware public gateway reads go through publicGatewayFetch"
// COMPLETE as the system grows (ADR 20261218, judge-arch finding #1). The rule forbids a raw
// `functions/v1/public-<name>` fetch, but it lists the gateways by name — so a NEW auth-aware
// gateway could reintroduce the #505 silent-anon-degrade and the rule would stay green until a
// human remembered to extend the alternation. This test removes that "remember to" step: the set
// of gateways the rule names MUST equal the set of edge gateways that actually resolve an auth
// state (i.e. import _shared/public-visibility.ts). Add such a gateway without extending the rule
// and this test fails, naming the gap — so the structural guarantee stays total, not partial.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const FUNCS = join(ROOT, "supabase", "functions");
const RULE_NAME = "Auth-aware public gateway reads go through publicGatewayFetch";

/** Gateways whose handler resolves an auth state — the auth-aware set, by construction. */
function authAwareGateways(): string[] {
  return readdirSync(FUNCS, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => {
      const index = join(FUNCS, name, "index.ts");
      if (!existsSync(index)) return false;
      return /_shared\/public-visibility/.test(readFileSync(index, "utf8"));
    })
    .sort();
}

/** The gateway names the arch-gate rule's forbid pattern enumerates. */
function gatewaysNamedByRule(): string[] {
  const config = JSON.parse(readFileSync(join(ROOT, "arch-gate.config.json"), "utf8")) as {
    rules: { name: string; forbid: string[] }[];
  };
  const rule = config.rules.find((r) => r.name === RULE_NAME);
  if (!rule) throw new Error(`arch-gate.config.json has no rule named "${RULE_NAME}"`);
  // forbid pattern: functions/v1/public-(project-openings|project-detail|courses|class-detail)
  const pattern = rule.forbid.find((f) => f.includes("functions/v1/public-"));
  if (!pattern) throw new Error(`rule "${RULE_NAME}" has no functions/v1/public- forbid pattern`);
  const alt = pattern.match(/public-\(([^)]*)\)/);
  if (!alt)
    throw new Error(`rule "${RULE_NAME}" forbid pattern is not the expected alternation form`);
  return alt[1]
    .split("|")
    .map((s) => `public-${s.trim()}`)
    .sort();
}

describe("arch-gate auth-aware-gateway rule stays complete (ADR 20261218)", () => {
  it("the rule names EXACTLY the gateways that resolve an auth state (no new gateway can slip past)", () => {
    const actual = authAwareGateways();
    const named = gatewaysNamedByRule();
    // Fail-closed sanity: there is at least one auth-aware gateway to cover.
    expect(actual.length).toBeGreaterThan(0);
    expect(named).toEqual(actual);
  });
});
