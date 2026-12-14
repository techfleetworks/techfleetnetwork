// /courses serves ONE URL to everyone (owner decision, 2026-11-18): a signed-in
// member gets the progress-rich TrainingPage; an anonymous visitor gets the
// public catalog (PublicCoursesPage). Branching HERE — not inside either page —
// keeps the member page untouched and the public page free of auth coupling, and
// keeps the two in separate lazy chunks. See ADR 20261118-public-classes-pages.
//
// The signed-in surface is STILL behind the mandatory Welcome Flow gate: because
// /courses also serves public content it cannot sit under ProtectedRoute, so the
// AUTHED branch honors the same gate (useWelcomeGate) here. A welcome-incomplete
// member is redirected to /welcome exactly as on any ProtectedRoute route — no
// bypass (ADR 20261009-welcome-flow-gate), reconciled with public access in
// ADR 20261213-courses-welcome-gate. The anonymous branch never touches the gate.
import { Navigate } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { useWelcomeGate } from "@/hooks/use-welcome-gate";
import { WelcomeGateRetry } from "@/components/welcome/WelcomeGateRetry";
import { lazyWithRetry } from "@/lib/lazy-with-retry";

const TrainingPage = lazyWithRetry(() => import("./TrainingPage"));
const PublicCoursesPage = lazyWithRetry(() => import("./PublicCoursesPage"));

function RouteSpinner() {
  return (
    <div className="container-app flex items-center justify-center py-24">
      <Loader2 className="h-6 w-6 animate-spin text-primary" aria-label="Loading" />
    </div>
  );
}

export default function CoursesRoute() {
  const { user, loading } = useAuth();
  // Rules of hooks: call unconditionally; the result is consumed only on the authed branch
  // below (it reads auth context + path only — no writes, outside the frozen auth layer).
  const welcomeGate = useWelcomeGate();

  if (loading) return <RouteSpinner />;

  if (user) {
    // Mirror ProtectedRoute's gate handling so /courses is not a bypass seam:
    // wait → spinner, retry (failed profile read) → hold (never bypass), redirect → /welcome.
    if (welcomeGate.kind === "wait") return <RouteSpinner />;
    if (welcomeGate.kind === "retry") return <WelcomeGateRetry />;
    if (welcomeGate.kind === "redirect") return <Navigate to={welcomeGate.to} replace />;
    return <TrainingPage />;
  }

  return <PublicCoursesPage />;
}
