import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the one sanctioned session reader the helper routes through (session-port).
const getSessionSafeMock = vi.fn();
vi.mock("@/lib/auth/session-port", () => ({
  getSessionSafe: () => getSessionSafeMock(),
}));

import { publicGatewayFetch } from "@/lib/edge/publicGatewayFetch";

/** Last RequestInit the stubbed global fetch was called with. */
function headersOf(call: unknown[]): Record<string, string> {
  const init = call[1] as RequestInit;
  return init.headers as Record<string, string>;
}

/** The apikey env var is unset in tests, so assert the header KEY is present (its value
 * is build-time env, not under test) — matching use-public-project-openings.test.tsx. */
const hasApikey = (h: Record<string, string>) => Object.prototype.hasOwnProperty.call(h, "apikey");

describe("publicGatewayFetch — forwards the member token (ADR 20261218, #505 regression guard)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getSessionSafeMock.mockReset();
    fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  it("forwards Authorization: Bearer <token> when a member session exists", async () => {
    getSessionSafeMock.mockResolvedValue({ access_token: "member-jwt-123" });

    await publicGatewayFetch("public-project-openings");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = headersOf(fetchMock.mock.calls[0]);
    // This assertion reds if the token-forwarding line is removed — i.e. it reproduces #505.
    expect(headers.Authorization).toBe("Bearer member-jwt-123");
    expect(hasApikey(headers)).toBe(true);
    // The URL targets the named gateway under /functions/v1/.
    expect(String(fetchMock.mock.calls[0][0])).toContain("/functions/v1/public-project-openings");
  });

  it("omits Authorization for an anonymous caller (no session) — still gets the public set", async () => {
    getSessionSafeMock.mockResolvedValue(null);

    await publicGatewayFetch("public-project-openings");

    const headers = headersOf(fetchMock.mock.calls[0]);
    expect(headers.Authorization).toBeUndefined();
    expect(hasApikey(headers)).toBe(true);
  });

  it("passes a query string and the caller's AbortSignal straight through", async () => {
    getSessionSafeMock.mockResolvedValue(null);
    const signal = new AbortController().signal;

    await publicGatewayFetch("public-class-detail?slug=foo", { signal });

    expect(String(fetchMock.mock.calls[0][0])).toContain(
      "/functions/v1/public-class-detail?slug=foo"
    );
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBe(signal);
  });

  it("merges caller headers without dropping apikey or the bearer", async () => {
    getSessionSafeMock.mockResolvedValue({ access_token: "jwt" });

    await publicGatewayFetch("public-project-detail?projectId=p1", { headers: { "x-extra": "1" } });

    const headers = headersOf(fetchMock.mock.calls[0]);
    expect(headers["x-extra"]).toBe("1");
    expect(hasApikey(headers)).toBe(true);
    expect(headers.Authorization).toBe("Bearer jwt");
  });
});
