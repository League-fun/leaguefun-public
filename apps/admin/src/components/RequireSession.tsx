import { ApiError } from "@leaguefun/core";
import { ErrorState, Skeleton } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { Navigate, Outlet } from "react-router";
import { sessionQuery } from "../lib/queries";

/**
 * Auth gate for every admin route: probes GET /admin/auth/session and only
 * renders children for a FULLY authenticated session (password + TOTP). Any
 * "not signed in" answer (401, or 503 while the backend's admin auth surface
 * is unconfigured) redirects to /login; a transient failure gets an
 * ErrorState with retry instead of a silent logout.
 */
export function RequireSession() {
  const session = useQuery(sessionQuery());

  if (session.isPending) {
    return (
      <div className="mx-auto flex min-h-screen max-w-5xl flex-col gap-4 px-6 py-8">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }

  if (session.isError) {
    const status =
      session.error instanceof ApiError ? session.error.status : null;
    if (status === 401 || status === 503) {
      return <Navigate to="/login" replace />;
    }
    return (
      <div className="mx-auto max-w-5xl px-6 py-8">
        <ErrorState
          message={`Session check failed: ${session.error.message}`}
          onRetry={() => void session.refetch()}
        />
      </div>
    );
  }

  if (!session.data.totp_verified) {
    return <Navigate to="/login" replace />;
  }

  return <Outlet />;
}
