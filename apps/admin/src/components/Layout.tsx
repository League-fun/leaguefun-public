import { Button } from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { NavLink, Outlet, useNavigate } from "react-router";
import { adminApi, unwrap } from "../lib/api";
import { chainsQuery, sessionQuery } from "../lib/queries";

const navLinkClass = ({ isActive }: { isActive: boolean }) =>
  isActive
    ? "rounded-md bg-brand-soft px-2 py-1.5 text-sm font-medium text-text"
    : "rounded-md px-2 py-1.5 text-sm text-text-muted hover:bg-surface-bright hover:text-text";

export function Layout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Cache hit — RequireSession already fetched it; this never double-fetches.
  const session = useQuery(sessionQuery());
  const chains = useQuery(chainsQuery());

  const logout = useMutation({
    mutationFn: () => unwrap(adminApi.logout()),
    // A failed logout can leave the server session alive, so the login screen
    // would hide a session that still works.
    onSuccess: async () => {
      await queryClient.removeQueries();
      void navigate("/login", { replace: true });
    },
  });

  return (
    <div className="min-h-screen bg-bg text-text">
      <header className="border-b border-line bg-bg-deep">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 px-6 py-4 lg:flex-row lg:items-center">
          <div className="flex min-w-0 flex-col items-start gap-4 lg:flex-row lg:items-center lg:gap-6">
            <span className="flex items-center gap-1.5">
              <img
                src="/wordmark.svg"
                alt="league.fun"
                width={283}
                height={75}
                className="h-7 w-auto"
              />
              <span className="font-display text-xl font-bold text-text-muted">
                admin
              </span>
            </span>
            <nav className="flex flex-wrap items-center gap-1">
              <NavLink to="/" end className={navLinkClass}>
                Referrals
              </NavLink>
              <NavLink to="/leagues" className={navLinkClass}>
                Leagues
              </NavLink>
              <NavLink to="/reports" className={navLinkClass}>
                Reports
              </NavLink>
              <NavLink to="/schedules" className={navLinkClass}>
                Schedules
              </NavLink>
              <NavLink to="/chains" className={navLinkClass}>
                <span className="flex items-center gap-1.5">
                  Chains
                  {chains.data?.has_alerts ? (
                    <span className="size-2 rounded-full bg-danger">
                      <span className="sr-only">Chain alert</span>
                    </span>
                  ) : null}
                </span>
              </NavLink>
              <NavLink to="/wallets" className={navLinkClass}>
                Wallets
              </NavLink>
              <NavLink to="/quests" className={navLinkClass}>
                Quests
              </NavLink>
              <NavLink to="/xp" className={navLinkClass}>
                XP
              </NavLink>
              <NavLink to="/invites" className={navLinkClass}>
                Invites
              </NavLink>
              <NavLink to="/pro-codes" className={navLinkClass}>
                PRO codes
              </NavLink>
              <NavLink to="/audit" className={navLinkClass}>
                Audit
              </NavLink>
              <NavLink to="/admins" className={navLinkClass}>
                Admins
              </NavLink>
            </nav>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="break-all text-xs text-text-muted">
              {session.data?.email ?? ""}
            </span>
            <Button
              variant="ghost"
              loading={logout.isPending}
              onClick={() => logout.mutate()}
            >
              Sign out
            </Button>
          </div>
          {logout.isError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 text-sm text-text"
            >
              <span>Sign-out failed. Your session may still be active.</span>
              <Button variant="ghost" onClick={() => logout.mutate()}>
                Retry
              </Button>
            </div>
          ) : null}
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-6 py-8">
        <Outlet />
      </main>
    </div>
  );
}
