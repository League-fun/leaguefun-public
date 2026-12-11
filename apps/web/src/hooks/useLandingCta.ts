import { landingCta } from "@leaguefun/core";
import { type MouseEvent, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { authConfigured } from "../env";
import { useAuth } from "../host/AuthProvider";

export interface LandingCtaLink {
  to: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  /** Warms the wallet SDK on hover (`SIGN_IN_INTENT` in `AppProviders`). */
  "data-signin-intent"?: true;
}

/** A click that the browser, not the app, handles: a new tab or window. */
function opensElsewhere(event: MouseEvent): boolean {
  return (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

/**
 * The landing pages' primary CTA, as props for a link.
 *
 * A signed-out visitor's click opens Privy's modal over the page. The link
 * still points at /leagues, a public page, so a new-tab click works and the
 * control stays a link for a screen reader. The navigation waits for the
 * sign-in: the modal finishes in place for email and wallet, and `returnTo`
 * carries the destination across X's full-page redirect.
 */
export function useLandingCta(): {
  isAuthenticated: boolean;
  link: LandingCtaLink;
} {
  const { isAuthenticated, login } = useAuth();
  const navigate = useNavigate();
  const cta = landingCta({ isAuthenticated, modalSignIn: authConfigured });
  const [awaitingSignIn, setAwaitingSignIn] = useState(false);

  // Navigation after a state change, not data fetching.
  useEffect(() => {
    if (!awaitingSignIn || !isAuthenticated) return;
    setAwaitingSignIn(false);
    navigate(cta.to);
  }, [awaitingSignIn, isAuthenticated, navigate, cta.to]);

  if (!cta.signInFirst) return { isAuthenticated, link: { to: cta.to } };

  return {
    isAuthenticated,
    link: {
      to: cta.to,
      "data-signin-intent": true,
      onClick: (event) => {
        if (opensElsewhere(event)) return;
        event.preventDefault();
        setAwaitingSignIn(true);
        void login({ returnTo: cta.to });
      },
    },
  };
}
