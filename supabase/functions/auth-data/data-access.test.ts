// Deno-runtime tests for the auth-data edge authorization kernel (the mirror executes in the same runtime
// the endpoint runs in). Pure-kernel coverage only: the fail-closed, deny-by-default decisions that must
// hold before any data is reached. The verdict-for-verdict parity with the domain source is proven
// separately by src/.../data-access-edge-parity.test.ts (vitest, which can import both sides).
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  decideDataAccess,
  authorizeDataOperation,
  parseDataOperation,
  DATA_ACCESS_POLICY,
  DATA_ACTIONS,
  AUTH_DATA_FLAG_KEY,
  isDataAccessRefusalReason,
  type DataAccessGrant,
  type AuthorizedPrincipal,
} from "./data-access.ts";

const member: AuthorizedPrincipal = { userId: "u-1", audience: "member" };
const admin: AuthorizedPrincipal = { userId: "u-2", audience: "admin" };
const readGrant: DataAccessGrant = {
  resource: "course_enrollments",
  action: "read",
  audiences: ["member"],
};

Deno.test("AUTH-DATA-K01: the shipped policy is empty and frozen (fail-closed)", () => {
  assertEquals([...DATA_ACCESS_POLICY], []);
  assertEquals(Object.isFrozen(DATA_ACCESS_POLICY), true);
});

Deno.test(
  "AUTH-DATA-K02: empty policy denies a verified member (a valid proof is not permission)",
  () => {
    const d = decideDataAccess(
      member,
      { resource: "course_enrollments", action: "read" },
      DATA_ACCESS_POLICY
    );
    assertEquals(d.ok, false);
    if (!d.ok) assertEquals(d.error, "not_authorized");
  }
);

Deno.test("AUTH-DATA-K03: an explicit matching grant allows", () => {
  const d = decideDataAccess(member, { resource: "course_enrollments", action: "read" }, [
    readGrant,
  ]);
  assertEquals(d.ok, true);
  if (d.ok)
    assertEquals(d.value, { userId: "u-1", resource: "course_enrollments", action: "read" });
});

Deno.test("AUTH-DATA-K04: least privilege — a read grant does not authorize a write", () => {
  const d = decideDataAccess(member, { resource: "course_enrollments", action: "write" }, [
    readGrant,
  ]);
  assertEquals(d.ok, false);
  if (!d.ok) assertEquals(d.error, "not_authorized");
});

Deno.test("AUTH-DATA-K05: audience scoping — a member is denied an admin-only resource", () => {
  const adminOnly: DataAccessGrant = {
    resource: "admin_audit_log",
    action: "read",
    audiences: ["admin"],
  };
  const denied = decideDataAccess(member, { resource: "admin_audit_log", action: "read" }, [
    adminOnly,
  ]);
  assertEquals(denied.ok, false);
  const allowed = decideDataAccess(admin, { resource: "admin_audit_log", action: "read" }, [
    adminOnly,
  ]);
  assertEquals(allowed.ok, true);
});

Deno.test("AUTH-DATA-K06: a malformed operation is refused before any policy is consulted", () => {
  for (const bad of [
    null,
    42,
    "x",
    { resource: "", action: "read" },
    { resource: "x", action: "delete" },
  ]) {
    const d = decideDataAccess(member, bad, [readGrant]);
    assertEquals(d.ok, false);
    if (!d.ok) assertEquals(d.error, "malformed_operation");
  }
});

Deno.test("AUTH-DATA-K07: parseDataOperation accepts only the closed action set", () => {
  assertEquals([...DATA_ACTIONS], ["read", "write"]);
  assertEquals(parseDataOperation({ resource: "x", action: "read" }).ok, true);
  assertEquals(parseDataOperation({ resource: "x", action: "admin" }).ok, false);
});

Deno.test(
  "AUTH-DATA-K08: authorizeDataOperation is deny-by-default on an un-granted resource",
  () => {
    const d = authorizeDataOperation(member, { resource: "secrets", action: "read" }, [readGrant]);
    assertEquals(d.ok, false);
  }
);

Deno.test("AUTH-DATA-K09: the refusal vocabulary is the closed two-reason set", () => {
  assertEquals(isDataAccessRefusalReason("not_authorized"), true);
  assertEquals(isDataAccessRefusalReason("malformed_operation"), true);
  assertEquals(isDataAccessRefusalReason("boom"), false);
});

Deno.test("AUTH-DATA-K10: the cutover flag key is the literal 'auth_data'", () => {
  assertEquals(AUTH_DATA_FLAG_KEY, "auth_data");
});
