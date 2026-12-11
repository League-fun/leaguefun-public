import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { Layout } from "./components/Layout";
import { RequireSession } from "./components/RequireSession";
import { initErrorTracking } from "./lib/errorTracking";
import { AdminsPage } from "./pages/AdminsPage";
import { AuditPage } from "./pages/AuditPage";
import { ChainDetailPage } from "./pages/ChainDetailPage";
import { ChainsPage } from "./pages/ChainsPage";
import { InvitesPage } from "./pages/InvitesPage";
import { LeagueDetailPage } from "./pages/LeagueDetailPage";
import { LeaguesPage } from "./pages/LeaguesPage";
import { LoginPage } from "./pages/LoginPage";
import { ProCodesPage } from "./pages/ProCodesPage";
import { QuestsPage } from "./pages/QuestsPage";
import { ReferralsPage } from "./pages/ReferralsPage";
import { ReportsPage } from "./pages/ReportsPage";
import { SchedulesPage } from "./pages/SchedulesPage";
import { WalletsPage } from "./pages/WalletsPage";
import { XPPage } from "./pages/XPPage";
import "./index.css";

// Fire-and-forget, and deliberately not awaited: with no VITE_SENTRY_DSN this
// returns before doing anything and the SDK chunk is never fetched, so there is
// nothing to wait for. With a DSN it resolves off the critical path while the
// app renders. Rendering must never block on error tracking.
void initErrorTracking();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 2,
      refetchOnWindowFocus: false,
    },
  },
});

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("index.html is missing #root");

createRoot(rootElement).render(
  <StrictMode>
    {/* Outermost, above the providers: a crash inside QueryClientProvider or
        the router must still land on the error state rather than a blank page. */}
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route element={<RequireSession />}>
              <Route element={<Layout />}>
                <Route index element={<ReferralsPage />} />
                <Route path="/reports" element={<ReportsPage />} />
                <Route path="/schedules" element={<SchedulesPage />} />
                <Route path="/chains" element={<ChainsPage />} />
                <Route path="/chains/:chainKey" element={<ChainDetailPage />} />
                <Route
                  path="/chains/:chainKey/ops/:op"
                  element={<ChainDetailPage />}
                />
                <Route path="/leagues" element={<LeaguesPage />} />
                <Route
                  path="/leagues/:leagueId"
                  element={<LeagueDetailPage />}
                />
                <Route path="/wallets" element={<WalletsPage />} />
                <Route path="/quests" element={<QuestsPage />} />
                <Route path="/xp" element={<XPPage />} />
                <Route path="/invites" element={<InvitesPage />} />
                <Route path="/pro-codes" element={<ProCodesPage />} />
                <Route path="/admins" element={<AdminsPage />} />
                <Route path="/audit" element={<AuditPage />} />
              </Route>
            </Route>
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
