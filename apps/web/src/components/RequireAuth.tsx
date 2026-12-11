import { Spinner } from "@leaguefun/ui";
import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { useAuth } from "../host/AuthProvider";

/**
 * Route guard. It waits for `ready` before deciding: redirecting while the
 * auth SDK hydrates bounces a signed-in user to /login on every hard refresh.
 *
 * The attempted path rides in location state so /login can return them.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { ready, isAuthenticated } = useAuth();
  const location = useLocation();

  if (!ready) {
    return (
      <div className="flex min-h-60 items-center justify-center">
        <Spinner size="lg" label="Checking your session" />
      </div>
    );
  }

  if (!isAuthenticated) {
    // The query rides along: a `/redeem?code=` link must keep its code.
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: `${location.pathname}${location.search}` }}
      />
    );
  }

  return <>{children}</>;
}
