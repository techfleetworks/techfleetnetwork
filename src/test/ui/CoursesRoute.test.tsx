// /courses is one URL for everyone: a signed-in member gets TrainingPage, an
// anonymous visitor gets PublicCoursesPage, and the auth-loading state shows a
// spinner. The signed-in surface is ALSO behind the mandatory Welcome Flow gate
// (ADR 20261213-courses-welcome-gate): a welcome-incomplete member is redirected
// to /welcome — no bypass — exactly as on any ProtectedRoute route. The decision
// lives in CoursesRoute (not inside either page), so this tests that boundary
// directly with both pages, useAuth, the gate hook, and the retry UI mocked.
// Module under test: src/pages/CoursesRoute.tsx
import { Suspense } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import CoursesRoute from "@/pages/CoursesRoute";
import { useAuth } from "@/contexts/AuthContext";
import { useWelcomeGate } from "@/hooks/use-welcome-gate";

vi.mock("@/contexts/AuthContext", () => ({ useAuth: vi.fn() }));
vi.mock("@/hooks/use-welcome-gate", () => ({ useWelcomeGate: vi.fn() }));
// Keep the two lazy chunks and the retry UI out of this unit: mock them to tiny
// markers so the test asserts only which branch CoursesRoute renders.
vi.mock("@/pages/TrainingPage", () => ({
  default: () => <div>MEMBER_TRAINING_PAGE</div>,
}));
vi.mock("@/pages/PublicCoursesPage", () => ({
  default: () => <div>PUBLIC_CATALOG_PAGE</div>,
}));
vi.mock("@/components/welcome/WelcomeGateRetry", () => ({
  WelcomeGateRetry: () => <div>WELCOME_GATE_RETRY</div>,
}));

// Render at /courses with a /welcome target present, so a <Navigate to="/welcome">
// redirect resolves to a visible marker.
const renderRoute = () =>
  render(
    <MemoryRouter initialEntries={["/courses"]}>
      <Suspense fallback={<div>SUSPENSE_FALLBACK</div>}>
        <Routes>
          <Route path="/courses" element={<CoursesRoute />} />
          <Route path="/welcome" element={<div>WELCOME_FLOW</div>} />
        </Routes>
      </Suspense>
    </MemoryRouter>
  );

describe("CoursesRoute — single-URL auth branch + mandatory welcome gate", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows a loading spinner while auth is resolving", () => {
    vi.mocked(useAuth).mockReturnValue({ user: null, loading: true } as any);
    vi.mocked(useWelcomeGate).mockReturnValue({ kind: "wait" });
    renderRoute();
    expect(screen.getByLabelText("Loading")).toBeInTheDocument();
    expect(screen.queryByText("PUBLIC_CATALOG_PAGE")).not.toBeInTheDocument();
    expect(screen.queryByText("MEMBER_TRAINING_PAGE")).not.toBeInTheDocument();
  });

  it("renders the public catalog for an anonymous visitor (gate not consulted)", async () => {
    vi.mocked(useAuth).mockReturnValue({ user: null, loading: false } as any);
    // Even if the hook returned a redirect, the anon branch must never be gated.
    vi.mocked(useWelcomeGate).mockReturnValue({ kind: "redirect", to: "/welcome" });
    renderRoute();
    expect(await screen.findByText("PUBLIC_CATALOG_PAGE")).toBeInTheDocument();
    expect(screen.queryByText("MEMBER_TRAINING_PAGE")).not.toBeInTheDocument();
    expect(screen.queryByText("WELCOME_FLOW")).not.toBeInTheDocument();
  });

  it("renders the member training page for a welcome-complete member (gate allow)", async () => {
    vi.mocked(useAuth).mockReturnValue({ user: { id: "u1" }, loading: false } as any);
    vi.mocked(useWelcomeGate).mockReturnValue({ kind: "allow" });
    renderRoute();
    expect(await screen.findByText("MEMBER_TRAINING_PAGE")).toBeInTheDocument();
    expect(screen.queryByText("PUBLIC_CATALOG_PAGE")).not.toBeInTheDocument();
  });

  it("redirects a welcome-INCOMPLETE member to /welcome — no bypass", async () => {
    vi.mocked(useAuth).mockReturnValue({ user: { id: "u2" }, loading: false } as any);
    vi.mocked(useWelcomeGate).mockReturnValue({ kind: "redirect", to: "/welcome" });
    renderRoute();
    expect(await screen.findByText("WELCOME_FLOW")).toBeInTheDocument();
    expect(screen.queryByText("MEMBER_TRAINING_PAGE")).not.toBeInTheDocument();
  });

  it("holds a signed-in member on the retry screen (never bypasses) on a failed profile read", () => {
    vi.mocked(useAuth).mockReturnValue({ user: { id: "u3" }, loading: false } as any);
    vi.mocked(useWelcomeGate).mockReturnValue({ kind: "retry" });
    renderRoute();
    expect(screen.getByText("WELCOME_GATE_RETRY")).toBeInTheDocument();
    expect(screen.queryByText("MEMBER_TRAINING_PAGE")).not.toBeInTheDocument();
  });

  it("shows a spinner (never the member page) while the gate is still settling", () => {
    vi.mocked(useAuth).mockReturnValue({ user: { id: "u4" }, loading: false } as any);
    vi.mocked(useWelcomeGate).mockReturnValue({ kind: "wait" });
    renderRoute();
    expect(screen.getByLabelText("Loading")).toBeInTheDocument();
    expect(screen.queryByText("MEMBER_TRAINING_PAGE")).not.toBeInTheDocument();
  });
});
