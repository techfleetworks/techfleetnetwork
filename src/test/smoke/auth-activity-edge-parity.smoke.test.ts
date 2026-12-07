// Parity guard (Feature 1.14): the auth-activity allowlists + value patterns are declared in TWO
// places that cannot share an import — the domain schema (src, bundled by Vite) and the edge function
// (Deno, which cannot import from src). This test reads the edge source TEXT and asserts its constants
// match the domain's, so a change to one that forgets the other reds here (verifiable-quality-gates).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AUTH_ACTIVITY_FLOWS,
  AUTH_ACTIVITY_OUTCOMES,
  AUTH_ACTIVITY_IDENT,
  AUTH_ACTIVITY_UPSTREAM,
} from "@/features/auth-rebuild/domain/activity-log/auth-activity.schema";
import { CAUSE_TAGS } from "@/features/auth-rebuild/domain/reason-codes/reason-codes.schema";

const EDGE = readFileSync(
  resolve(process.cwd(), "supabase/functions/record-auth-activity/index.ts"),
  "utf8"
);

/** Pull the string members of a `new Set<string>([ ... ])` block named `name` from the edge source. */
function edgeSet(name: string): string[] {
  const m = EDGE.match(new RegExp(`${name}\\s*=\\s*new Set<string>\\(\\[([\\s\\S]*?)\\]\\)`));
  expect(m, `could not find ${name} in the edge function`).toBeTruthy();
  return (m![1].match(/"([^"]+)"/g) ?? []).map((s) => s.replace(/"/g, ""));
}

describe("auth-activity edge/domain parity (Feature 1.14)", () => {
  it("AAP-1: the edge flow allowlist equals the domain flow list", () => {
    expect(edgeSet("ALLOWED_FLOWS").sort()).toEqual([...AUTH_ACTIVITY_FLOWS].sort());
  });

  it("AAP-2: the edge outcome allowlist equals the domain outcome list", () => {
    expect(edgeSet("ALLOWED_OUTCOMES").sort()).toEqual([...AUTH_ACTIVITY_OUTCOMES].sort());
  });

  it("AAP-3: the edge cause allowlist equals the one closed cause-tag list", () => {
    expect(edgeSet("ALLOWED_CAUSES").sort()).toEqual([...CAUSE_TAGS].sort());
  });

  it("AAP-4: the edge declares the same identifier value patterns as the domain schema", () => {
    // Compare against the EXPORTED domain regexes (their literal source), so a drift on EITHER side
    // reds — not just a check that the edge contains some hard-coded string.
    expect(EDGE).toContain(`/${AUTH_ACTIVITY_IDENT.source}/i`);
    expect(EDGE).toContain(`/${AUTH_ACTIVITY_UPSTREAM.source}/`);
  });
});
