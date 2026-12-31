// B11: usePublicProjectOpenings joins the gateway's separate projects + clients
// arrays into one list (each opening carries its client), reading the public
// gateway with apikey only (anon has no table grants). The join + missing-client
// handling is real logic, so it is tested against a mocked fetch.
// Module under test: src/hooks/use-public-catalog.ts
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@/lib/react-query";
import { usePublicProjectOpenings } from "@/hooks/use-public-catalog";

// The hook now reads via publicGatewayFetch → getSessionSafe (ADR 20261218), which checks the
// session to forward a member's token. These tests exercise the anon path, so it returns none —
// the fetch still carries the apikey, exactly the contract asserted below.
vi.mock("@/lib/auth/session-port", () => ({
  getSessionSafe: vi.fn().mockResolvedValue(null),
}));

// The hook now derives a cache-audience from auth state (ADR 20261218), so it reads useAuth.
// Mutable so a test can flip anon ↔ member; defaults to anon (logged-out catalog).
let mockUser: { id: string } | null = null;
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mockUser }),
}));

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function mockFetchOnce(body: unknown, ok = true, status = 200) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok,
    status,
    json: async () => body,
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  mockUser = null;
});

describe("usePublicProjectOpenings (B11)", () => {
  it("joins each project to its client and reads public-project-openings with apikey", async () => {
    const fetchMock = mockFetchOnce({
      projects: [
        {
          id: "p1",
          client_id: "cl1",
          project_type: "web_app",
          project_status: "apply_now",
          team_hats: ["UX"],
          current_phase_milestones: [],
          friendly_name: "A",
          description: null,
          is_shipathon: false,
          created_at: "2026-11-01T00:00:00Z",
        },
        {
          id: "p2",
          client_id: "cl2",
          project_type: "research",
          project_status: "coming_soon",
          team_hats: [],
          current_phase_milestones: [],
          friendly_name: "B",
          description: null,
          is_shipathon: false,
          created_at: "2026-11-02T00:00:00Z",
        },
      ],
      clients: [
        { id: "cl1", name: "Acme", logo_url: null },
        { id: "cl2", name: "Globex", logo_url: "https://x/logo.png" },
      ],
    });

    const { result } = renderHook(() => usePublicProjectOpenings(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data).toHaveLength(2);
    expect(result.current.data?.[0].client).toEqual({ id: "cl1", name: "Acme", logo_url: null });
    expect(result.current.data?.[1].client?.name).toBe("Globex");

    // Reads the public gateway with an apikey header (the anon raw-fetch path, not
    // an authed client). The header KEY is present even where the env value is unset
    // in tests — asserting its presence proves the anon contract without depending
    // on a build-time env var.
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("public-project-openings");
    expect(Object.prototype.hasOwnProperty.call(init.headers, "apikey")).toBe(true);
  });

  it("leaves client null when a project references an unknown or missing client_id", async () => {
    mockFetchOnce({
      projects: [
        {
          id: "p1",
          client_id: "missing",
          project_type: "web_app",
          project_status: "apply_now",
          team_hats: [],
          current_phase_milestones: [],
          friendly_name: "A",
          description: null,
          is_shipathon: false,
          created_at: "2026-11-01T00:00:00Z",
        },
        {
          id: "p2",
          client_id: null,
          project_type: "web_app",
          project_status: "apply_now",
          team_hats: [],
          current_phase_milestones: [],
          friendly_name: "B",
          description: null,
          is_shipathon: false,
          created_at: "2026-11-01T00:00:00Z",
        },
      ],
      clients: [{ id: "cl1", name: "Acme", logo_url: null }],
    });

    const { result } = renderHook(() => usePublicProjectOpenings(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data?.[0].client).toBeNull();
    expect(result.current.data?.[1].client).toBeNull();
  });

  it("returns an empty list (not a throw) when the gateway sends no projects", async () => {
    mockFetchOnce({ projects: [], clients: [] });
    const { result } = renderHook(() => usePublicProjectOpenings(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  // ADR 20261218 finding #2: an authed member and an anon visitor must NOT share one cache
  // entry for this auth-aware gateway, or a browse-then-login transition could serve the stale
  // anon payload (zero counts). This reds if the audience segment is dropped from the query key.
  it("keys the cache by audience so anon and member never share an entry", async () => {
    mockFetchOnce({ projects: [], clients: [] });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const withClient = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    mockUser = null; // anon
    const anon = renderHook(() => usePublicProjectOpenings(), { wrapper: withClient });
    await waitFor(() => expect(anon.result.current.isSuccess).toBe(true));

    mockUser = { id: "u1" }; // member
    const member = renderHook(() => usePublicProjectOpenings(), { wrapper: withClient });
    await waitFor(() => expect(member.result.current.isSuccess).toBe(true));

    const keys = qc
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys).toContainEqual(["public-project-openings", "catalog", "anon"]);
    expect(keys).toContainEqual(["public-project-openings", "catalog", "member"]);
  });
});
