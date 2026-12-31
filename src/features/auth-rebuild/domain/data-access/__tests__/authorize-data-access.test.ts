/**
 * Unit proof for the BFF data-proxy authorization kernel (ADR 20261214-auth-rebuild-bff-data-proxy).
 *
 * This is where the @security control "a valid proof is not permission" (Identity Propagation control 4) is
 * proven EXECUTABLE now, at the layer that owns it — the repo's established pattern for a security control
 * whose behavioral @auth BDD still awaits an owner AUTH-BDD id (cf. the 2.5 cleanup guards, proven at the
 * unit layer). The committed @security scenarios in data-access-bff.feature are the @pending behavioral spec
 * that the realization slice (05b-ii) makes executable once the owner assigns ids.
 *
 * Disconfirming-case-first: each test hunts the case where authorization WRONGLY grants (an authenticated
 * principal, a wrong action, a wrong audience, a malformed body), not only the happy allow. Each assertion is
 * an exact `toEqual` on the whole `Result`, so an unexpected shape (e.g. a leaked `audience` on an allow) reds.
 */
import { describe, it, expect } from "vitest";
import {
  authorizeDataOperation,
  decideDataAccess,
  DATA_ACCESS_POLICY,
  type AuthorizedPrincipal,
  type DataAccessPolicy,
} from "../authorize-data-access";
import { parseDataOperation } from "../data-operation";

const member: AuthorizedPrincipal = { userId: "u-member", audience: "member" };
const admin: AuthorizedPrincipal = { userId: "u-admin", audience: "admin" };

// A tiny INJECTED policy — the kernel takes the policy as a parameter, so the allow path is proven with a
// test policy without seeding the production registry (which stays empty / deny-all until the real grants land).
const policy: DataAccessPolicy = [
  { resource: "course_enrollments", action: "read", audiences: ["member", "admin"] },
  { resource: "course_enrollments", action: "write", audiences: ["member"] },
  { resource: "admin_audit_log", action: "read", audiences: ["admin"] },
];

const denied = (error: "not_authorized" | "malformed_operation") => ({ ok: false, error });

describe("authorize-data-access — a valid proof is not permission (control 4)", () => {
  it("DENIES BY DEFAULT: an authenticated principal with an empty policy is refused (the headline)", () => {
    const r = decideDataAccess(member, { resource: "course_enrollments", action: "read" }, []);
    expect(r).toEqual(denied("not_authorized"));
  });

  it("the SHIPPED production policy is empty (fail-closed): it grants nothing", () => {
    expect(DATA_ACCESS_POLICY).toHaveLength(0);
    const r = decideDataAccess(
      admin,
      { resource: "admin_audit_log", action: "read" },
      DATA_ACCESS_POLICY
    );
    expect(r).toEqual(denied("not_authorized"));
  });

  it("GRANTS only on an explicit matching grant — the decision carries ONLY subject + operation (no audience leak, T6)", () => {
    const r = decideDataAccess(member, { resource: "course_enrollments", action: "read" }, policy);
    // Exact match: an allow returns exactly { userId, resource, action } — never the audience or any
    // internal assertion (Identity Propagation control 9 / threat T6). A leaked field would fail toEqual.
    expect(r).toEqual({
      ok: true,
      value: { userId: "u-member", resource: "course_enrollments", action: "read" },
    });
  });

  it("LEAST PRIVILEGE: a grant for read does not authorize write on the same resource", () => {
    const grantedRead = decideDataAccess(
      admin,
      { resource: "admin_audit_log", action: "read" },
      policy
    );
    expect(grantedRead.ok).toBe(true); // admin may read
    const deniedWrite = decideDataAccess(
      admin,
      { resource: "admin_audit_log", action: "write" },
      policy
    );
    expect(deniedWrite).toEqual(denied("not_authorized")); // but not write — no write grant exists
  });

  it("RESOURCE SCOPING: a grant on one resource never leaks to another", () => {
    const r = decideDataAccess(member, { resource: "billing_invoices", action: "read" }, policy);
    expect(r).toEqual(denied("not_authorized"));
  });

  it("AUDIENCE SCOPING: a member cannot use an admin-only grant; the admin can", () => {
    const asMember = decideDataAccess(
      member,
      { resource: "admin_audit_log", action: "read" },
      policy
    );
    expect(asMember).toEqual(denied("not_authorized"));

    const asAdmin = decideDataAccess(
      admin,
      { resource: "admin_audit_log", action: "read" },
      policy
    );
    expect(asAdmin.ok).toBe(true);
  });
});

describe("data-operation contract — malformed is refused before any policy runs", () => {
  it("decideDataAccess refuses a malformed body as malformed_operation, never not_authorized", () => {
    for (const bad of [
      null,
      42,
      "read",
      {},
      { resource: "" },
      { resource: "x" },
      { resource: "x", action: "delete" },
      { action: "read" },
    ]) {
      const r = decideDataAccess(member, bad, policy);
      expect(r).toEqual(denied("malformed_operation"));
    }
  });

  it("parseDataOperation accepts exactly the closed action set", () => {
    expect(parseDataOperation({ resource: "course_enrollments", action: "read" }).ok).toBe(true);
    expect(parseDataOperation({ resource: "course_enrollments", action: "write" }).ok).toBe(true);
    expect(parseDataOperation({ resource: "course_enrollments", action: "READ" }).ok).toBe(false);
    expect(parseDataOperation({ resource: "course_enrollments", action: "update" }).ok).toBe(false);
  });

  it("authorizeDataOperation is pure: the same inputs always yield the same decision", () => {
    const op = { resource: "course_enrollments", action: "read" } as const;
    const a = authorizeDataOperation(member, op, policy);
    const b = authorizeDataOperation(member, op, policy);
    expect(a).toEqual(b);
  });
});
