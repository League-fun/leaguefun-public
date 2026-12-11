import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useAuth } from "./AuthProvider";
import { isOAuthRedirectReturn } from "./authRuntime";
import { consumeOAuthReturnPath } from "./oauthReturnPath";

/** Keep the callback behind a status screen until Privy finishes redeeming it. */
export function OAuthReturnGate({ children }: { children: ReactNode }) {
  const location = useLocation();
  const [callback] = useState(() => ({
    present: isOAuthRedirectReturn(),
    locationKey: location.key,
  }));
  const navigated = useRef(false);
  const { ready, isAuthenticated } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (!callback.present || !ready || navigated.current) return;
    navigated.current = true;
    // Privy's provider captures the OAuth parameters during initialization,
    // before it reports ready. Navigate only after that point. React Router
    // updates its own history state and keeps its back/forward index intact.
    navigate(consumeOAuthReturnPath(isAuthenticated), { replace: true });
  }, [callback.present, ready, isAuthenticated, navigate]);

  // Keep the marketing route hidden until Router has committed the new
  // location, even when its navigation update runs in a transition.
  if (callback.present && location.key === callback.locationKey) {
    return (
      <div
        className="flex min-h-dvh items-center justify-center bg-bg text-text"
        role="status"
      >
        Finishing sign-in…
      </div>
    );
  }
  return <>{children}</>;
}
