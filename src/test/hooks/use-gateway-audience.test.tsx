// ADR 20261218: auth-aware public gateway reads are cached per audience so a member and an anon
// visitor never share one entry (finding #2). This covers the shared derivation (useGatewayAudience)
// and the one read whose key ordering is load-bearing for an existing invalidation
// (usePublicProjectDetail — the apply page invalidates by the ["public-project-detail", projectId]
// prefix, so the audience segment MUST stay last or that refresh silently stops matching).
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@/lib/react-query";
import { useGatewayAudience } from "@/hooks/use-gateway-audience";
import { usePublicProjectDetail } from "@/hooks/use-project";

let mockUser: { id: string } | null = null;
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mockUser }),
}));

// usePublicProjectDetail delegates to this service fn; stub it so no edge/session machinery runs.
vi.mock("@/services/project.service", () => ({
  getProjectDetailPublic: vi.fn().mockResolvedValue({ id: "p1" }),
}));

afterEach(() => {
  mockUser = null;
});

describe("useGatewayAudience (ADR 20261218)", () => {
  it("is 'anon' for a logged-out visitor and 'member' once a session exists", () => {
    mockUser = null;
    const anon = renderHook(() => useGatewayAudience());
    expect(anon.result.current).toBe("anon");

    mockUser = { id: "u1" };
    const member = renderHook(() => useGatewayAudience());
    expect(member.result.current).toBe("member");
  });
});

describe("usePublicProjectDetail cache key (ADR 20261218)", () => {
  it("keys by audience so anon and member never share an entry, with the segment LAST", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    mockUser = null; // anon
    const anon = renderHook(() => usePublicProjectDetail("p1"), { wrapper });
    await waitFor(() => expect(anon.result.current.isSuccess).toBe(true));

    mockUser = { id: "u1" }; // member
    const member = renderHook(() => usePublicProjectDetail("p1"), { wrapper });
    await waitFor(() => expect(member.result.current.isSuccess).toBe(true));

    const keys = qc
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys).toContainEqual(["public-project-detail", "p1", "anon"]);
    expect(keys).toContainEqual(["public-project-detail", "p1", "member"]);

    // The apply page invalidates by this prefix; both audience keys must still begin with it,
    // or the post-apply count refresh silently stops working.
    const invalidationPrefix = ["public-project-detail", "p1"];
    for (const key of keys as unknown[][]) {
      expect(key.slice(0, invalidationPrefix.length)).toEqual(invalidationPrefix);
    }
  });
});
