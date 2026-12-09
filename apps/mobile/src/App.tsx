import { createBrowserRouter, Navigate, Outlet, Route, RouterProvider, Routes, useLocation, useNavigate, useNavigationType, type Location } from "react-router";
import { MotionConfig } from "framer-motion";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { AuthProvider } from "./auth";
import { ThemeProvider } from "./theme";
import { motionConfigValueFor, useAppearance } from "./appearance";
import { GuestOnly, OnboardingRoute, RequireAuth } from "./components/Guards";
import { Shell } from "./components/Shell";
import { HoverLabelProvider } from "./components/HoverLabel";
import { BackButtonHandler } from "./components/BackButtonHandler";
import { AccountDeletionFeedback } from "./components/AccountDeletionFeedback";
import { ReportDeletionFeedbackProvider } from "./components/ReportDeletionFeedback";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Splash } from "./screens/Splash";
import { AuthGateway } from "./screens/AuthGateway";
import { CompleteProfileRoute } from "./screens/CompleteProfile";
import { AccountDeletionPendingRoute } from "./screens/AccountDeletionPending";
import { SignIn } from "./screens/SignIn";
import { Register } from "./screens/Register";
import { Verify } from "./screens/Verify";
import { ForgotPassword } from "./screens/ForgotPassword";
import { Recovery } from "./screens/Recovery";
import { CreatePassword } from "./screens/CreatePassword";
import { Home } from "./screens/Home";
import { UpdatePrompt } from "./components/UpdatePrompt";
import { RouteLoading } from "./components/RouteLoading";
import { DesktopNotifications } from "./components/DesktopNotifications";
import { NativeUpdateLifecycle } from "./services/updates/nativeRuntime";
import { chatConversationFromPath, reportVisibleChats } from "./services/pushRuntime";
import { modalLayerCount, subscribeModalLayers } from "./hooks/modalLayers";
import { subscribeChatDock, visibleDockConversation } from "./components/chatDock";
import { CommunityGuidelines, PrivacyPolicy, Terms } from "./screens/Legal";
import { DeleteAccountRequest } from "./screens/DeleteAccountRequest";
import { ReportLinkHandler } from "./components/ReportLinkHandler";
import { RouteHead } from "./components/RouteHead";
import { ChatPushLinkHandler } from "./components/ChatPushLinkHandler";
import { ShareToSheet } from "./components/ShareToSheet";
import { AuthLinkBootstrap } from "./components/AuthLinkBootstrap";
import { useAuth } from "./auth";
import { SavedReportsProvider } from "./hooks/useSavedReports";
import { Connections, LegacyChatsRedirect, MessagingThread } from "./screens/Messaging";
import { MessagingLifecycle } from "./components/MessagingLifecycle";
import { PostNavigationProvider, FrozenLocationProvider, REPORT_POPUP_MIN_WIDTH, postBackgroundLocation } from "./components/PostNavigation";
import { VideoPlayerProvider } from "./components/media/VideoPlayerProvider";
import { SignedOutEntry } from "./screens/RememberedAccounts";
import { clearAuthReturnTo, getAuthReturnRoute, peekAuthReturnTo } from "./utils/authReturnTo";

// L-FIXTURE additive-only: deterministic visual preflight route (static,
// network-free). No guards changed; the route mounts no data-bound screens.
// The import is lazy and DEV-only: a production build folds `import.meta.env.DEV`
// to false, so neither the lazy component nor its dynamic import survives and no
// fixture chunk is emitted. Dev and test load the real module on first visit.
const FixtureRoute = import.meta.env.DEV
  ? lazy(() => import("./fixture/FixtureRoute").then((loaded) => ({ default: loaded.FixtureRoute })))
  : null;

// On-demand route screens. The shell, Home and the auth/redirect gates stay in
// the entry; every screen a reader navigates to later is split into its own
// chunk so the first paint does not carry them. Each lazy maps its named export
// explicitly. `Notifications` stays eagerly reachable through the header's
// notification popover, so its lazy route does not move that graph on its own.
const Profile = lazy(() => import("./screens/Profile").then((m) => ({ default: m.Profile })));
const ProfileEdit = lazy(() => import("./screens/ProfileEdit").then((m) => ({ default: m.ProfileEdit })));
const PublicProfile = lazy(() => import("./screens/PublicProfile").then((m) => ({ default: m.PublicProfile })));
const Insights = lazy(() => import("./screens/Insights").then((m) => ({ default: m.Insights })));
const Notifications = lazy(() => import("./screens/Notifications").then((m) => ({ default: m.Notifications })));
const SavedReports = lazy(() => import("./screens/SavedReports").then((m) => ({ default: m.SavedReports })));
const Reactions = lazy(() => import("./screens/Reactions").then((m) => ({ default: m.Reactions })));
const Returns = lazy(() => import("./screens/Returns").then((m) => ({ default: m.Returns })));
const MyPosts = lazy(() => import("./screens/MyPosts").then((m) => ({ default: m.MyPosts })));
const CreateReport = lazy(() => import("./screens/CreateReport").then((m) => ({ default: m.CreateReport })));
const PostDetail = lazy(() => import("./screens/PostDetail").then((m) => ({ default: m.PostDetail })));
const EditReport = lazy(() => import("./screens/EditReport").then((m) => ({ default: m.EditReport })));
const About = lazy(() => import("./screens/About").then((m) => ({ default: m.About })));
const Help = lazy(() => import("./screens/Help").then((m) => ({ default: m.Help })));
const AiConnection = lazy(() => import("./screens/AiConnection").then((m) => ({ default: m.AiConnection })));
const SearchScreen = lazy(() => import("./screens/SearchScreen").then((m) => ({ default: m.SearchScreen })));
const SharedReport = lazy(() => import("./screens/SharedReport").then((m) => ({ default: m.SharedReport })));
// PostModal statically imports PostDetail, so the contextual-report host is
// split too; otherwise it would drag the report screen back into the entry.
const PostModal = lazy(() => import("./components/PostModal").then((m) => ({ default: m.PostModal })));

/** `/posts/<id>` is the one address that is always a report surface. */
const REPORT_PATH = /^\/posts\/[^/]+$/;
/** Pages the popup may float over without borrowing another account's state. */
const BACKGROUND_PATHS = ["/", "/search", "/my", "/saved", "/notifications"];
function isBackgroundPath(pathname: string): boolean {
  return BACKGROUND_PATHS.includes(pathname) || /^\/u\/[A-Za-z0-9_]+$/.test(pathname);
}
/**
 * The feed is the one page the app can always rebuild, so it is what a report
 * opened from a bare URL floats over. No viewer id, no key from another
 * session: just the route the popup's Close returns to.
 */
const FEED_BACKGROUND = { pathname: "/", search: "", hash: "", key: "direct-report-feed", state: null } as const;
/**
 * The frame shared by every signed-in destination.
 *
 * Home lives in the same route branch as Chats, Reports and the rest, so one
 * Shell instance survives the move between them. That is what lets the bottom
 * bar's single selection indicator travel between destinations; a separate
 * Shell for Home was torn down and rebuilt on every Home <-> Chats move.
 */
function RootGate() {
  const { user, booting, bootError } = useAuth();
  if (booting || (bootError && !user)) return <Splash />;
  if (user) return <Shell />;
  // Signed out: the child route decides. The index shows the public entry (or
  // resumes an auth return); every protected child is behind RequireAuth.
  return <Outlet />;
}

/**
 * The signed-in Home screen, or the public landing for the same address.
 *
 * An explicit "show me Home" is a presentation choice, not auth authority: it
 * is settled ahead of a protected destination so a signed-out reader can read
 * the public page without losing where they were headed. Only a successful
 * sign-in consumes that destination.
 */
function HomeEntry() {
  const { user, needsProfile, accountDeletionPending } = useAuth();
  const location = useLocation();
  if (user) return <Home />;
  if (accountDeletionPending) return <Navigate to="/account-deletion-pending" replace />;
  if (needsProfile) return <Navigate to="/complete-profile" replace />;
  const showPublic = (location.state as { showPublic?: unknown } | null)?.showPublic === true;
  if (!showPublic && getAuthReturnRoute() !== "/") return <Navigate to="/auth" replace />;
  return <SignedOutEntry />;
}

/**
 * H1-motion: MotionConfig follows the ONE effective motion preference —
 * reduce→always, full→never, system→user (defers to the OS). Reactive via
 * useAppearance, so Quick Appearance changes apply without reload. Gesture
 * tracking stays enabled; only travel/animation degrades.
 */
function AppMotionConfig({ children }: { children: ReactNode }) {
  const { settings } = useAppearance();
  return (
    <MotionConfig reducedMotion={motionConfigValueFor(settings.reduceMotion)}>
      {children}
    </MotionConfig>
  );
}

/**
 * Settings is a window, never a page. An old
 * `/settings...` address (typed, refreshed, bookmarked, or restored from a
 * return-to after sign-in) hands its exact destination to Home as navigation
 * state, where Shell opens it in the floating window. The redirect replaces
 * the entry so Back never returns to the retired standalone page.
 *
 * `destination` covers the two legacy AI aliases: they are redirect-only routes
 * too, and leaving them inside Shell left a blank background behind the window.
 */
function SettingsDeepLink({ destination }: { destination?: string } = {}) {
  const { pathname, search, hash } = useLocation();
  return <Navigate to="/" replace state={{ settingsWindowPath: destination ?? `${pathname}${search}${hash}` }} />;
}

// Created once by the entrypoint, outside StrictMode's render cycle. Keep the
// existing descendant route tree; a data router enables supported blockers
// for every navigation source (links, imperative navigation and history POP).
export function createAppRouter() {
  // Direct public links are ordinary paths now, so the router reads the real
  // address: no `/privacy` rewrite and no hash leg. A `#/...` address from
  // before this change is rewritten once by main.tsx, ahead of the first read.
  return createBrowserRouter([{ path: "*", element: <AppRouteTree /> }]);
}

export function App({ router }: { router: ReturnType<typeof createAppRouter> }) {
  return (
    <ThemeProvider>
      <AuthProvider>
        <MessagingLifecycle />
        {/* The ONE owner of saved-report state. It lives inside the auth
            provider because a save belongs to an ACCOUNT, and it wraps the
            router so the feed, the detail screen and the saved-reports screen
            all read the same truth. */}
        <SavedReportsProvider>
        <AppMotionConfig>
        {/* One video player for the whole app: it owns the only <video>
            element and moves between the transcript bubble and its overlay. */}
        <VideoPlayerProvider>
        {/* One pointer-only naming pill for the whole app: the provider owns
            the single portal, so no surface grows its own tooltip. */}
        <HoverLabelProvider>
        <RouterProvider router={router} />
        </HoverLabelProvider>
        </VideoPlayerProvider>
        </AppMotionConfig>
        </SavedReportsProvider>
      </AuthProvider>
    </ThemeProvider>
  );
}

function AppRouteTree() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, booting, needsProfile, needsPasswordSetup, passwordSetupSettled } = useAuth();
  useEffect(() => {
    if (user && peekAuthReturnTo() === `${location.pathname}${location.search}${location.hash}`) clearAuthReturnTo();
  }, [user, location.pathname, location.search, location.hash]);
  // Native chat pushes may suppress their notification only when the pushed
  // conversation is the one screen the reader can actually see. The FCM service
  // cannot read the WebView, so this effect is the app's only visibility signal.
  // It reports the router's thread and any open dock window, reports nothing
  // while a modal layer covers them (a sheet, dialog, lightbox or menu is what
  // the reader is looking at, so the message must be presented rather than
  // silently suppressed), and re-reports whenever the app, a layer or the dock
  // changes. Native forgets the set when the activity stops, so a backgrounded
  // WebView can never leave a stale screen suppressing. The adapter makes the
  // whole report a no-op off-native.
  useEffect(() => {
    const report = () => {
      void reportVisibleChats({
        route: chatConversationFromPath(location.pathname),
        docked: visibleDockConversation(),
        covered: modalLayerCount() > 0,
      });
    };
    report();
    document.addEventListener("visibilitychange", report);
    const offLayers = subscribeModalLayers(report);
    const offDock = subscribeChatDock(report);
    return () => {
      document.removeEventListener("visibilitychange", report);
      offLayers();
      offDock();
    };
  }, [location.pathname]);
  const reportPath = REPORT_PATH.test(location.pathname);
  const lastPage = useRef<{ location: Location; viewerId: string } | null>(null);
  const previousLocation = useRef<{ location: Location; closesToFeed: boolean } | null>(null);
  const navigationType = useNavigationType();
  const priorPage = user && lastPage.current?.viewerId === user.id ? lastPage.current.location : null;
  const statedBackground = postBackgroundLocation(location, user?.id ?? null);
  // A report is a popup only where there is room for a page beside it. On a
  // phone the reader moved to another screen, not into a popup, so the report
  // is the page — the same rule the report viewer applies
  // (useReportViewerBackground). Everything the popup floats over is a frozen
  // location: its URL state is never written (FrozenLocationProvider), or it
  // would replace the report address with the page behind it.
  const background = reportPath && window.innerWidth >= REPORT_POPUP_MIN_WIDTH
    ? statedBackground ?? priorPage ?? FEED_BACKGROUND
    : null;
  // A history index survives reloads and does not identify the preceding route.
  // Back is safe only when this session observed a push from the background page.
  const historyIndex = (window.history.state as { idx?: unknown } | null)?.idx;
  const closesToFeed = reportPath && (previousLocation.current?.location.key === location.key
    ? previousLocation.current.closesToFeed
    : !(navigationType === "PUSH" && typeof historyIndex === "number" && historyIndex > 0 &&
      previousLocation.current?.location.key === background?.key));
  useLayoutEffect(() => {
    if (user && !reportPath && isBackgroundPath(location.pathname)) {
      lastPage.current = { location, viewerId: user.id };
    }
    previousLocation.current = { location, closesToFeed };
  }, [location, reportPath, user, closesToFeed]);
  if (passwordSetupSettled === false) return <Splash />;
  // Profile completion owns the first password prompt: it collects the
  // password with the profile itself. Gating ahead of `needsProfile` forced a
  // brand-new Google account into the "add a password later" screen first.
  if (needsPasswordSetup && !needsProfile) {
    return location.pathname === "/create-password"
      ? <CreatePassword />
      : <Navigate to="/create-password" replace />;
  }
  return (
    <>
          <RouteHead />
          <AuthLinkBootstrap />
          <ReportLinkHandler />
          <ChatPushLinkHandler />
          {/* Android share-sheet intake. Mounted once at the app root so a
              cold-start share is picked up after auth rehydrates, not only
              while a particular screen happens to be open. */}
          <ShareToSheet />
          <BackButtonHandler />
          <NativeUpdateLifecycle />
          <DesktopNotifications />
          {user && !booting && !needsProfile ? <UpdatePrompt /> : null}
          <ErrorBoundary>
            <AccountDeletionFeedback />
            <ReportDeletionFeedbackProvider>
             <PostNavigationProvider value={user?.id ?? null}>
            {/* Page screens suspend inside the Shell's outlet boundary. This one
                covers the routes that render outside it (the public shared
                report), so no lazy element can ever load without a boundary.
                At a background location the page is a frozen copy behind an
                open report: URL state it owns stays in memory (see
                FrozenLocationProvider). */}
            <Suspense fallback={<RouteLoading />}>
            <FrozenLocationProvider value={background !== null}>
            <Routes location={background ?? location}>
              <Route path="/shared/:id" element={<SharedReport />} />
              <Route path="/privacy" element={<main className="nf-public-document"><PrivacyPolicy publicView /></main>} />
              <Route path="/delete-account" element={<main className="nf-public-document"><DeleteAccountRequest publicView /></main>} />
              <Route path="/terms" element={<main className="nf-public-document"><Terms publicView /></main>} />
              <Route path="/community-guidelines" element={<main className="nf-public-document"><CommunityGuidelines publicView /></main>} />
             <Route path="/splash" element={<Splash />} />
            <Route path="/onboarding" element={<OnboardingRoute />} />
            <Route
              path="/auth"
              element={
                <GuestOnly>
                  <AuthGateway />
                </GuestOnly>
              }
            />
            <Route
              path="/signin"
              element={
                <GuestOnly>
                  <SignIn />
                </GuestOnly>
              }
            />
            <Route
              path="/register"
              element={
                <GuestOnly>
                  <Register />
                </GuestOnly>
              }
            />
            <Route path="/verify" element={<Verify />} />
            {/* L-FIXTURE additive-only: static visual preflight (no auth).
                FB-AUD-07: dev/audit-only — import.meta.env.DEV is
                statically false in production builds, so the route and its
                lazy import are compiled out of prod while dev + test keep
                working. */}
            {import.meta.env.DEV && FixtureRoute ? (
              <Route
                path="/__fixture"
                element={<Suspense fallback={<Splash />}><FixtureRoute /></Suspense>}
              />
            ) : null}
            {/* W0-C (S3) additive-only: social profile completion. Unchanged
                guards everywhere else; the wrapper redirects to /auth when no
                seed is present. */}
            <Route path="/complete-profile" element={<CompleteProfileRoute />} />
            <Route path="/account-deletion-pending" element={<AccountDeletionPendingRoute />} />
            <Route path="/forgot" element={<ForgotPassword />} />
              <Route path="/recovery" element={<Recovery />} />
              <Route path="/create-password" element={<Navigate to="/" replace />} />
              {/* Recovered is an ordinary page now, beside My reports and
                  Saved. A retired `/settings/returns` address replaces straight
                  into it instead of opening the settings window over Home and
                  leaving it again. */}
              <Route path="/settings/returns" element={<RequireAuth><Navigate to="/recovered" replace /></RequireAuth>} />
              {/* Settings is a window, never a page.
                  Every retired `/settings...` address is a replace-redirect to
                  Home; Shell opens the exact destination in the floating
                  window from the state this passes. */}
              <Route path="/settings/*" element={<RequireAuth><SettingsDeepLink /></RequireAuth>} />
              <Route path="/ai-models" element={<RequireAuth><SettingsDeepLink destination="/settings/local-intelligence" /></RequireAuth>} />
              <Route path="/offline-ai" element={<RequireAuth><SettingsDeepLink destination="/settings/local-intelligence" /></RequireAuth>} />
            {/* One Shell instance owns every signed-in destination, Home
                included. This shared pathless route is the frame: moving between
                Home and Chats keeps the bottom bar's single selection indicator
                mounted instead of rebuilding a second Shell. The guard sits
                inside the frame so a signed-out deep link still resumes through
                /auth without changing the route element. */}
            <Route element={<RootGate />}>
              <Route index element={<HomeEntry />} />
              <Route element={<RequireAuth><Outlet /></RequireAuth>}>
                <Route path="/search" element={<SearchScreen />} />
                <Route path="/report" element={<CreateReport />} />
                <Route path="/posts/:id" element={<PostDetail />} />
                <Route path="/my" element={<MyPosts />} />
                <Route path="/my/:id/edit" element={<EditReport />} />
                <Route path="/saved" element={<SavedReports />} />
                <Route path="/insights" element={<Insights />} />
                <Route path="/reactions" element={<Reactions />} />
                <Route path="/recovered" element={<Returns />} />
                <Route path="/profile" element={<Profile />} />
                <Route path="/profile/edit" element={<ProfileEdit />} />
                <Route path="/u/:username" element={<PublicProfile />} />
                <Route path="/notifications" element={<Notifications />} />
                <Route path="/chats" element={<Connections />}>
                  <Route path=":conversationId" element={<MessagingThread />} />
                </Route>
                <Route path="/connections" element={<LegacyChatsRedirect />} />
                <Route path="/connections/:conversationId" element={<LegacyChatsRedirect />} />
                <Route path="/about" element={<About />} />
                <Route path="/help" element={<Help />} />
                <Route path="/ai-connection" element={<AiConnection />} />
              </Route>
            </Route>
            {/* Path entry points a cold link lands on. The one-shot handlers
                above read the address bar themselves, so the placeholder
                shows the splash in place instead of replacing the URL with
                /splash and racing the decision they own. */}
            <Route path="/r/:id" element={<Splash />} />
            <Route path="/auth/callback" element={<Splash />} />
            <Route path="*" element={<Navigate to="/splash" replace />} />
           </Routes>
            </FrozenLocationProvider>
            </Suspense>
            {/* The report popup is its own boundary: a lazily loaded PostModal
                must not suspend the background page out of the tree, or the feed
                behind the popup (and its draft) would be destroyed on open. */}
            {background && <Suspense fallback={null}><Routes location={location}>
              <Route path="/posts/:id" element={<RequireAuth>
                <PostModal onClose={() => {
                  if (!closesToFeed) { void navigate(-1); return; }
                  void navigate(
                    { pathname: background.pathname, search: background.search, hash: background.hash },
                    { replace: true, state: background.state, preventScrollReset: true },
                  );
                }} />
              </RequireAuth>} />
            </Routes></Suspense>}
             </PostNavigationProvider>
            </ReportDeletionFeedbackProvider>
          </ErrorBoundary>
    </>
  );
}
