/**
 * Parity test — the self-contained `auth-data` edge mirror of the BFF data-proxy authorization kernel MUST
 * stay identical to the domain it copies (ADR 20261214 / 20261207). This imports BOTH sides and asserts
 * verdict-for-verdict equality across a battery, so any drift reds CI (the data-plane sibling of
 * edge-parity.test.ts). If this fails, fix the EDGE mirror (supabase/functions/auth-data/data-access.ts) —
 * the domain is the source of truth — never this test.
 */
import { describe, it, expect } from "vitest";

// Domain originals (the source of truth)
import {
  authorizeDataOperation,
  decideDataAccess,
  DATA_ACCESS_POLICY,
  type DataAccessGrant,
  type AuthorizedPrincipal,
} from "../../domain/data-access/authorize-data-access";
import { parseDataOperation, DATA_ACTIONS } from "../../domain/data-access/data-operation";
import {
  DATA_ACCESS_REFUSAL_REASONS,
  isDataAccessRefusalReason,
} from "../../domain/data-access/data-access-reason";
import { AUTH_CUTOVER_FLAGS } from "../../domain/cutover-flags";
import { isOk, isErr } from "../../domain/result";

// Edge mirror (supabase/functions/auth-data)
import * as edge from "../../../../../supabase/functions/auth-data/data-access";

describe("data-access edge parity: constants mirror the domain (single source)", () => {
  it("DATA_ACTIONS match", () => {
    expect([...edge.DATA_ACTIONS]).toEqual([...DATA_ACTIONS]);
  });

  it("the refusal vocabulary matches the domain closed list", () => {
    expect([...edge.DATA_ACCESS_REFUSAL_REASONS]).toEqual([...DATA_ACCESS_REFUSAL_REASONS]);
  });

  it("the shipped policy is EMPTY and FROZEN on both sides (fail-closed)", () => {
    expect([...edge.DATA_ACCESS_POLICY]).toEqual([]);
    expect([...DATA_ACCESS_POLICY]).toEqual([]);
    expect(Object.isFrozen(edge.DATA_ACCESS_POLICY)).toBe(true);
    expect(Object.isFrozen(DATA_ACCESS_POLICY)).toBe(true);
  });

  it("the edge cutover flag key matches AUTH_CUTOVER_FLAGS.data (inertness gate, single source)", () => {
    expect(edge.AUTH_DATA_FLAG_KEY).toBe(AUTH_CUTOVER_FLAGS.data);
  });

  it("isDataAccessRefusalReason agrees", () => {
    for (const v of ["not_authorized", "malformed_operation", "nope", "", 1, null, undefined]) {
      expect(edge.isDataAccessRefusalReason(v)).toBe(isDataAccessRefusalReason(v));
    }
  });
});

describe("data-access edge parity: parseDataOperation matches the domain", () => {
  const cases: unknown[] = [
    { resource: "course_enrollments", action: "read" },
    { resource: "course_enrollments", action: "write" },
    { resource: "course_enrollments", action: "delete" }, // action outside the closed set
    { resource: "", action: "read" }, // empty resource
    { action: "read" }, // missing resource
    { resource: "x" }, // missing action
    null,
    42,
    "string",
    { resource: 5, action: "read" }, // non-string resource
  ];
  it("agrees on ok/err and shape for every case", () => {
    for (const raw of cases) {
      const a = parseDataOperation(raw);
      const b = edge.parseDataOperation(raw);
      expect(b.ok).toBe(a.ok);
      if (isOk(a) && isOk(b)) expect(b.value).toEqual(a.value);
      if (isErr(a) && isErr(b)) expect(b.error).toBe(a.error);
    }
  });
});

describe("data-access edge parity: decideDataAccess matches the domain across policies", () => {
  const member: AuthorizedPrincipal = { userId: "u-1", audience: "member" };
  const admin: AuthorizedPrincipal = { userId: "u-2", audience: "admin" };
  const readGrant: DataAccessGrant = {
    resource: "course_enrollments",
    action: "read",
    audiences: ["member"],
  };
  const adminOnly: DataAccessGrant = {
    resource: "admin_audit_log",
    action: "read",
    audiences: ["admin"],
  };

  const scenarios: {
    label: string;
    principal: AuthorizedPrincipal;
    op: unknown;
    policy: DataAccessGrant[];
  }[] = [
    {
      label:
        "empty policy denies a verified member (deny-by-default, a valid proof is not permission)",
      principal: member,
      op: { resource: "course_enrollments", action: "read" },
      policy: [],
    },
    {
      label: "an explicit matching grant allows",
      principal: member,
      op: { resource: "course_enrollments", action: "read" },
      policy: [readGrant],
    },
    {
      label: "least privilege: a read grant does not authorize a write",
      principal: member,
      op: { resource: "course_enrollments", action: "write" },
      policy: [readGrant],
    },
    {
      label: "audience scoping: a member is denied an admin-only resource",
      principal: member,
      op: { resource: "admin_audit_log", action: "read" },
      policy: [adminOnly],
    },
    {
      label: "audience scoping: an admin is allowed the same operation",
      principal: admin,
      op: { resource: "admin_audit_log", action: "read" },
      policy: [adminOnly],
    },
    {
      label: "a malformed operation is refused before any policy is consulted",
      principal: member,
      op: { resource: "", action: "read" },
      policy: [readGrant],
    },
    {
      label: "an un-granted resource is denied",
      principal: member,
      op: { resource: "secrets", action: "read" },
      policy: [readGrant],
    },
  ];

  it("agrees on the Result for every scenario", () => {
    for (const s of scenarios) {
      const a = decideDataAccess(s.principal, s.op, s.policy);
      const b = edge.decideDataAccess(s.principal, s.op, s.policy);
      expect(b.ok, s.label).toBe(a.ok);
      if (isOk(a) && isOk(b)) expect(b.value, s.label).toEqual(a.value);
      if (isErr(a) && isErr(b)) expect(b.error, s.label).toEqual(a.error);
    }
  });

  it("authorizeDataOperation agrees directly on a well-formed operation", () => {
    const op = { resource: "course_enrollments", action: "read" as const };
    const a = authorizeDataOperation(member, op, [readGrant]);
    const b = edge.authorizeDataOperation(member, op, [readGrant]);
    expect(b.ok).toBe(a.ok);
    if (isOk(a) && isOk(b)) expect(b.value).toEqual(a.value);
  });
});
