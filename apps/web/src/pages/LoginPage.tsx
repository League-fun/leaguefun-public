import { Button, Card, CheckIcon, cx, Title } from "@leaguefun/ui";
import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { MailIcon, WalletIcon, XIcon } from "../components/icons";
import { authConfigured } from "../env";
import { useAuth } from "../host/AuthProvider";
import { devAccounts, devLoginAvailable } from "../host/devLogin";
import { selectDevAccount } from "../host/devSession";
import { miniAppLinkPending } from "../host/oauthLinkTab";
import { rememberOAuthReturnPath } from "../host/oauthReturnPath";

/**
 * The three ways Privy signs a player in, as a legend under the caption. It
 * carries no behavior and must not look as if it does: the choice belongs to
 * Privy's own picker, which the one button opens. So no box, no fill and no
 * border — a control the player cannot press is worse than no control.
 */
const SIGN_IN_METHODS: { label: string; icon: ReactNode }[] = [
  { label: "Email", icon: <MailIcon className="size-4" /> },
  { label: "Wallet", icon: <WalletIcon className="size-4" /> },
  { label: "X", icon: <XIcon className="size-4" /> },
];

/** What a player gets for pressing the button, and cannot read in the modal. */
const PROMISES = [
  "We create a wallet for you",
  "No crypto experience needed",
  "Gas is on us",
];

/**
 * Sign in. Privy owns the flow; see `docs/PRODUCT.md` §2.
 *
 * The lockup carries the brand, so the `h1` states the action rather than the
 * name: a wordmark heading over it says LEAGUE.FUN twice and demotes the mark
 * beside it to decoration.
 *
 * The method legend and the promise list are the reason a visitor with no
 * wallet presses Continue, so they are drawn at a size that is read rather
 * than set as small print. Neither is a control: one button on this screen,
 * and it opens Privy.
 *
 * The column centers in the space `Layout` leaves between its fixed bars, so
 * the min-height mirrors that `main`'s own padding — which differs per
 * breakpoint, and drops the tab bar and the bottom safe area at `sm`, where
 * `main` stops reserving them (`Layout.tsx`, `index.css`). A single tail here
 * would leave the column short of the space it has and sitting above center.
 */
export function LoginPage() {
  const { ready, isAuthenticated, login } = useAuth();
  // Empty in a production build: devLogin's body sits behind `import.meta.env.DEV`.
  const devLoginAccounts = devAccounts();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/leagues";

  if (ready && isAuthenticated) {
    return <Navigate to={from} replace />;
  }

  return (
    <div
      className={cx(
        "mx-auto flex w-full max-w-[26rem] flex-col items-center justify-center gap-6 py-4 sm:max-w-[30rem] sm:gap-8 sm:py-8",
        "min-h-[calc(100dvh-var(--lf-header-h)-var(--lf-safe-top)-var(--lf-tabbar-height)-var(--lf-safe-bottom)-1.5rem)]",
        "sm:min-h-[calc(100dvh-var(--lf-header-h)-var(--lf-safe-top)-2rem)]",
        "md:min-h-[calc(100dvh-var(--lf-header-h)-var(--lf-safe-top)-2.5rem)]",
      )}
    >
      <header className="flex flex-col items-center gap-4 text-center">
        {/* `isolate` keeps the halo's `-z-10` inside this box, behind the
            mark, whatever stacking contexts the ancestors open. */}
        <div className="relative isolate flex items-center justify-center">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -inset-8 -z-10 rounded-full bg-accent/20 blur-2xl"
          />
          {/* The alt text is the brand, not "logo". */}
          <img
            src="/logo.svg"
            alt="League.fun"
            width={323}
            height={75}
            className="h-16 w-auto sm:h-20"
          />
        </div>

        <div className="flex flex-col gap-2">
          <Title as="h1" level="section">
            Sign in to play
          </Title>
          <p className="text-balance text-base text-text-secondary">
            Fantasy sports for crypto. Draft a team of coins, compete
            head-to-head, win USDC.
          </p>
        </div>
      </header>

      <Card className="w-full">
        {authConfigured ? (
          <div className="flex flex-col gap-5">
            <div className="flex flex-col gap-3">
              <p
                id="sign-in-methods-label"
                className="text-center text-xs font-semibold uppercase tracking-wide text-text-muted"
              >
                Sign in with
              </p>
              {/* One wrapping row, glyph beside its word. It fits 320px, and
                  at any width it reads as a caption rather than as three
                  targets waiting to be tapped. */}
              <ul
                aria-labelledby="sign-in-methods-label"
                className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2"
              >
                {SIGN_IN_METHODS.map((method) => (
                  <li
                    key={method.label}
                    className="flex items-center gap-1.5 text-sm text-text-secondary"
                  >
                    <span className="text-accent">{method.icon}</span>
                    {method.label}
                  </li>
                ))}
              </ul>
            </div>

            {miniAppLinkPending() ? (
              <p className="text-center text-sm text-text-secondary">
                Choose Farcaster, with the account you use in the mini app. Any
                other account cannot finish this link.
              </p>
            ) : null}

            <Button
              fullWidth
              size="lg"
              loading={!ready}
              onClick={() => {
                rememberOAuthReturnPath(from, "/login");
                void login();
              }}
            >
              Continue
            </Button>

            {/* Named by aria-label rather than a caption: this list has no
                visible heading, and adding one is a design change. */}
            <ul
              aria-label="What signing in gets you"
              className="flex flex-col gap-2"
            >
              {PROMISES.map((promise) => (
                <li
                  key={promise}
                  className="flex items-center gap-2 text-sm text-text-secondary"
                >
                  <CheckIcon className="size-4 shrink-0 text-accent" />
                  {promise}
                </li>
              ))}
            </ul>
          </div>
        ) : devLoginAvailable() ? (
          // Anvil accounts written by the local stack. They run the real money
          // path with no Privy account and no wallet extension.
          <div className="flex flex-col gap-3">
            <p className="text-center text-sm font-semibold text-text">
              Local development sign-in
            </p>
            <p className="text-center text-xs text-text-muted">
              Anvil's public, well-known test accounts. They hold nothing
              anywhere but this local chain. Account #0 is withheld — it is the
              backend's voucher signer.
            </p>
            <div className="flex flex-col gap-2">
              {devLoginAccounts.map((account) => (
                <Button
                  key={account.address}
                  variant="quiet"
                  onClick={() => selectDevAccount(account)}
                >
                  {account.role} · {account.address.slice(0, 6)}…
                  {account.address.slice(-4)}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          // An honest dead end beats a button that silently does nothing.
          <div className="flex flex-col gap-2 text-center">
            <p className="text-sm font-semibold text-text">
              Sign-in isn't configured
            </p>
            <p className="text-xs text-text-muted">
              This build has no{" "}
              <code className="text-text-secondary">VITE_PRIVY_APP_ID</code>.
              Browsing works; joining a league needs an account. With the local
              stack up (<code className="text-text-secondary">dev/up.sh</code>)
              this screen offers anvil's accounts instead.
            </p>
          </div>
        )}
      </Card>

      {authConfigured ? (
        // Privy creates the account on first sign-in, so this screen serves a
        // new player and a returning one. Saying so replaces the sign-up
        // button the design asks for and `docs/DECISIONS.md` (#1) declines.
        <p className="text-center text-xs text-text-muted">
          New here? Your account is created the first time you sign in.
        </p>
      ) : null}
    </div>
  );
}
