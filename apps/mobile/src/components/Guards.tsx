import { useEffect, useState, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router";
import { Capacitor } from "@capacitor/core";
import { useAuth } from "../auth";
import { fetchMyRole } from "../services/roles";
import { Splash } from "../screens/Splash";
import { PolicyAcceptanceGate } from "./PolicyAcceptanceGate";
import { Onboarding } from "../screens/Onboarding";
import { getAuthReturnRoute, rememberAuthReturnTo } from "../utils/authReturnTo";
import { addAccountIntentAccount } from "../utils/addAccountIntent";
import {
  hasPendingReportLink,
  isOnboardingComplete,
  resolvePendingLinkBypassDestination,
} from "../services/onboarding";

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, booting, bootError, needsProfile, accountDeletionPending } = useAuth();
  const location = useLocation();
  useEffect(() => {
    if (!booting && !bootError && !user) rememberAuthReturnTo(`${location.pathname}${location.search}${location.hash}`);
  }, [booting, bootError, user, location.pathname, location.search, location.hash]);
  // An unreachable backend keeps the boot screen with Retry instead of
  // dropping an unverified signed-out user at /auth.
  if (booting || (bootError && !user)) return <Splash />;
  if (!user && accountDeletionPending) return <Navigate to="/account-deletion-pending" replace />;
  if (!user && needsProfile) return <Navigate to="/complete-profile" replace />;
  if (!user) return <Navigate to="/auth" replace />;
  // The database refuses the write anyway; this stops a user from composing a
  // report and only then learning they must accept the rules.
  return <PolicyAcceptanceGate userId={user.id}>{children}</PolicyAcceptanceGate>;
}

/**
 * Android-only surfaces (on-device model downloads and inference). The web
 * build has no such capability, so a typed URL returns to Settings instead of
 * showing an unavailable phone-only tool. The destination catalogue hides the
 * same rows by platform, so this guard and the catalogue agree.
 */
export function NativeOnly({ children }: { children: ReactNode }) {
  return Capacitor.isNativePlatform() ? <>{children}</> : <Navigate to="/settings" replace />;
}

/**
 * Staff-only routes. The Settings row is already hidden from a non-admin, but
 * a typed URL must never reach the console. The database is the authority; this
 * is the courtesy redirect, so a failed role read counts as "not an admin" and
 * the reader returns to Settings instead of seeing a half-loaded console.
 */
export function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (!user) return <Navigate to="/settings" replace />;
  // The account boundary destroys both cached permission and privileged children
  // before the new account's first render, as in RequireCapability.
  return <ScopedAdmin key={user.id}>{children}</ScopedAdmin>;
}

function ScopedAdmin({ children }: { children: ReactNode }) {
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    void fetchMyRole()
      .then((role) => {
        if (alive) setIsAdmin(role.isAdmin === true);
      })
      .catch(() => {
        if (alive) setIsAdmin(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  // One round-trip: no flash of the console before the role is known.
  if (isAdmin === null) return null;
  if (!isAdmin) return <Navigate to="/settings" replace />;
  return <>{children}</>;
}

export function GuestOnly({ children }: { children: ReactNode }) {
  const { user, booting, bootError, needsProfile, accountDeletionPending } = useAuth();
  const [params] = useSearchParams();
  if (booting || (bootError && !user)) return <Splash />;
  // Adding a second account keeps the current session signed in, so the guest
  // gateway must stay open for the account that asked to add one. Every other
  // signed-in visit still goes back to the app.
  const addingAccount = params.get("addAccount") === "1"
    || (user !== null && addAccountIntentAccount() === user.id);
  if (user && !addingAccount) return <Navigate to={getAuthReturnRoute()} replace />;
  // A02: a pending purge must not be routed to profile completion. The only
  // way forward is the limited resume screen.
  if (!user && accountDeletionPending) return <Navigate to="/account-deletion-pending" replace />;
  // W0-C (W0-QA defect 1): restart-while-incomplete. A kept session with no
  // Norfold profile must resume at completion, ahead of the pending-link and
  // onboarding branches below (completion itself resumes the pending link).
  if (!user && needsProfile) return <Navigate to="/complete-profile" replace />;
  // A pending shared-report launch bypasses first-run flow: stay on the auth
  // path so the link resumes after sign-in (never consumed here).
  if (hasPendingReportLink()) return <>{children}</>;
  // Auth is deliberate; Sign in must not pretend onboarding was completed.
  return <>{children}</>;
}

/**
 * First-run onboarding route (`/onboarding`, guest) + replay
 * (`/onboarding?replay=1`, signed-in). Returning signed-in users bypass;
 * a pending shared-report launch bypasses to `/auth` without consuming the
 * link (ReportLinkHandler stays authoritative for the resume). Replay always
 * renders, keeps completion sticky, and returns to `/settings`.
 */
export function OnboardingRoute() {
  const { user, booting, bootError, needsProfile, accountDeletionPending } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  if (booting || (bootError && !user)) return <Splash />;
  const replay = params.get("replay") === "1";
  if (replay) {
    return (
      <Onboarding
        replay={replay}
        onComplete={() => navigate(user ? "/settings" : "/auth", { replace: true })}
      />
    );
  }
  if (user) return <Navigate to={getAuthReturnRoute()} replace />;
  if (accountDeletionPending) return <Navigate to="/account-deletion-pending" replace />;
  if (needsProfile) return <Navigate to="/complete-profile" replace />;
  if (hasPendingReportLink()) {
    return <Navigate to={resolvePendingLinkBypassDestination(false)} replace />;
  }
  if (isOnboardingComplete()) return <Navigate to="/auth" replace />;
  return <Onboarding onComplete={() => navigate("/auth", { replace: true })} />;
}
