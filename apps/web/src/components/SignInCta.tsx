import { Button, type ButtonStyleOptions, buttonClasses } from "@leaguefun/ui";
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { authConfigured } from "../env";
import { useAuth } from "../host/AuthProvider";

/**
 * Sign in from inside a flow, without leaving it.
 *
 * A `<Link to="/login">` throws the flow away. On the draft screen the lineup
 * is component state, so the route change discards it and
 * `useUnsavedDraftGuard` raises "Leave the draft?" over a click that was never
 * about leaving. Privy's modal IS the whole sign-in UI, so opening it over the
 * surface keeps the picked team and the sheet's form where they are.
 *
 * A build with no `VITE_PRIVY_APP_ID` has no modal to open — `login()` there
 * resolves to nothing — so it keeps the link, because /login owns the dev
 * account picker and the "sign-in isn't configured" dead end. That branch
 * really does leave, so the draft guard warning it raises is correct there.
 *
 * `data-signin-intent` warms the wallet SDK chunk on hover: `AppProviders`
 * matches sign-in controls with a delegated listener, and its anchor selectors
 * cannot see a button.
 */
interface SignInCtaProps extends ButtonStyleOptions {
  children: ReactNode;
  /** Runs only on the branch that navigates to /login and leaves this surface. */
  onNavigate?: () => void;
}

export function SignInCta({ children, onNavigate, ...style }: SignInCtaProps) {
  const { login } = useAuth();
  const location = useLocation();

  if (!authConfigured) {
    // /login returns to `from` after the sign-in, as it does for RequireAuth.
    return (
      <Link
        to="/login"
        state={{ from: location.pathname }}
        onClick={onNavigate}
        data-signin-intent
        className={buttonClasses(style)}
      >
        {children}
      </Link>
    );
  }

  return (
    <Button {...style} data-signin-intent onClick={() => void login()}>
      {children}
    </Button>
  );
}
