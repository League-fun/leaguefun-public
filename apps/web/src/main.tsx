import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { AppRoutes } from "./AppRoutes";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { MaintenanceRedirect } from "./components/MaintenanceRedirect";
import { RegistrationFailedPrompt } from "./components/RegistrationFailedPrompt";
import { UpdatePrompt } from "./components/UpdatePrompt";
import { AppProviders } from "./host/AppProviders";
import { dismissMiniAppSplash } from "./host/miniapp";
import { OAuthReturnGate } from "./host/OAuthReturnGate";
import { captureLinkRequest } from "./host/oauthLinkTab";
import { initErrorTracking } from "./lib/errorTracking";
import { releaseWaitingBuildOnBoot } from "./lib/staleBuild";
import { installTranslateGuard } from "./lib/translateGuard";
import "./index.css";

/**
 * The bootstrap: one root, the provider stack, and the router.
 *
 * The route table lives in `AppRoutes` because this file is excluded from
 * coverage — it can only run against a real DOM root — and routing has to be
 * tested.
 */

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 2,
      // Refetching on every tab focus is a request storm on mobile, where
      // switching apps refocuses constantly. `staleTime` in the query
      // factories is what keeps data fresh.
      refetchOnWindowFocus: false,
    },
  },
});

// Before the first render: React must never see the unpatched methods.
installTranslateGuard();

// Before the first render: a signed-out route redirects before Privy loads.
captureLinkRequest();

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("index.html is missing #root");

// Fire-and-forget: a no-op without VITE_SENTRY_DSN, and never on the render
// path either way.
void initErrorTracking();

// Off the render path: the old build paints while the new worker takes over.
void releaseWaitingBuildOnBoot();

createRoot(rootElement).render(
  <StrictMode>
    {/* Outermost on purpose: a crash anywhere below — providers included —
        renders a recoverable error state instead of a blank page. */}
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <AppProviders>
          <ToastProvider>
            {/*
              Above the router, not inside <Layout>: "a new build is waiting"
              is true of the whole app, and the two routes that skip Layout
              (`/`, `/home`) must be able to surface it too. It
              needs no router context, and ToastProvider renders the Toaster,
              so a toast raised here reaches every route.
            */}
            <UpdatePrompt />
            <RegistrationFailedPrompt />
            <MaintenanceRedirect />
            <BrowserRouter>
              <OAuthReturnGate>
                <AppRoutes />
              </OAuthReturnGate>
            </BrowserRouter>
          </ToastProvider>
        </AppProviders>
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
);

/**
 * Tell a Farcaster host we have painted, if we are inside one.
 *
 * Outside the provider tree and unconditional: routing it through
 * `AppProviders` would tie it to `VITE_PRIVY_APP_ID`, and a build without auth
 * would leave the host stuck on its splash over a usable public app. It costs
 * nothing outside a host — the synchronous iframe check answers first and no
 * SDK is fetched.
 */
dismissMiniAppSplash();
