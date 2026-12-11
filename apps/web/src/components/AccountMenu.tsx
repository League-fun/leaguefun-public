import {
  type AccountMenuIdentity,
  type LeagueWallet,
  shortAddress,
} from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useAuth } from "../host/AuthProvider";
import { ChainLogo } from "./ChainLogo";
import { CopyAddressButton, WalletSetupState } from "./walletParts";

/**
 * The header's account control: one acid-green pill holding the avatar and a
 * chevron, opening a card of name, email, both League.fun wallets, "My
 * profile" and "Log out". The addresses belong in the card,
 * never in the bar: they are read once, when checking a funding destination.
 * `accountMenuIdentity` in core decides the lines, because the same rules
 * hold on the Expo surface.
 *
 * Desktop only; `Layout.tsx` hides it below 640px, where the bottom tab bar
 * already carries the Profile destination.
 *
 * A small popover rather than `@leaguefun/ui`'s `Sheet`: Sheet's focus trap,
 * scroll lock and bottom-sheet placement are for content someone reads, not a
 * two-item menu anchored to its own control. Log out goes through
 * `useAuth().logout`, the one sign-out path (invariant 6).
 */
export interface AccountMenuProps {
  /** The avatar that rides inside the pill. */
  children: ReactNode;
  /** The card's head, from core's `accountMenuIdentity`. */
  identity: AccountMenuIdentity;
  /** The player's name beside the avatar, from `xl`. Omit while it loads. */
  label?: string;
  className?: string;
}

function ChevronDown({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cx(
        // Dark on the green pill, so the chevron reads at the pill's
        // contrast rather than the header's.
        "size-4 shrink-0 text-text-inverse transition-transform",
        open && "rotate-180",
      )}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function AccountMenu({
  children,
  identity,
  label,
  className,
}: AccountMenuProps) {
  const { logout } = useAuth();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // DOM-lifecycle listeners scoped to `open`, not a data fetch — invariant 4
  // does not apply.
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Any navigation closes the menu, or it floats over the next page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname drives re-firing on every route change; the body doesn't need its value.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <div ref={rootRef} className={cx("relative", className)}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Account menu"
        // 44px minimum height, like every touch target in this app.
        // The hover is `Button`'s: the fill stays and the pill lights up.
        className="flex min-h-11 items-center gap-1.5 rounded-full bg-accent px-1.5 pr-2.5 transition-[box-shadow,transform] hover:shadow-glow-hover active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        {children}
        {label ? (
          <span className="hidden max-w-32 truncate text-sm font-bold text-text-inverse xl:inline">
            {label}
          </span>
        ) : null}
        {/* Decorative: the button's aria-label names it and aria-expanded
            already reports the state. */}
        <ChevronDown open={open} />
      </button>

      {open ? (
        <div
          role="menu"
          aria-label="Account"
          // Settles in like a dialog; the recipe is apps/web's index.css.
          className={cx(
            "absolute right-0 top-full z-50 mt-2 min-w-56 max-w-72 animate-(--lf-anim-rise-in) overflow-hidden rounded-xl border border-line-strong bg-surface-raised shadow-glass-liquid",
          )}
        >
          {/*
            `presentation` keeps the name and email out of the menu's item
            list. Each wallet's copy button is a menu item.
          */}
          <div
            role="presentation"
            className="border-b border-line px-4 py-3 text-sm"
          >
            <p className="truncate font-semibold text-text">{identity.name}</p>
            {identity.email ? (
              <p className="truncate text-xs text-text-muted">
                {identity.email}
              </p>
            ) : null}
          </div>
          <div role="presentation" className="border-b border-line px-4 py-1">
            {identity.wallets.map((wallet) => (
              <WalletLine key={wallet.network.id} wallet={wallet} />
            ))}
          </div>
          <Link
            to="/profile"
            role="menuitem"
            onClick={() => setOpen(false)}
            className="flex min-h-11 items-center px-4 text-sm text-text hover:bg-surface-bright"
          >
            My profile
          </Link>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              void logout();
            }}
            className="flex min-h-11 w-full items-center px-4 text-left text-sm text-text hover:bg-surface-bright"
          >
            Log out
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** One League.fun wallet: its chain logo, short address and a copy button. */
function WalletLine({ wallet }: { wallet: LeagueWallet }) {
  return (
    <div
      role="presentation"
      data-wallet={wallet.network.id}
      className="flex min-h-11 items-center gap-2 text-xs text-text-muted"
    >
      <ChainLogo network={wallet.network.id} />
      {/* Named only when the row is not the chain's League.fun wallet. */}
      {wallet.label === wallet.network.label ? null : (
        <span className="shrink-0 text-text">{wallet.label}</span>
      )}
      {wallet.address === null ? (
        <WalletSetupState
          network={wallet.network.id}
          setup={wallet.setup}
          role="menuitem"
        />
      ) : (
        <>
          {/* Tabular, so the characters do not jitter. */}
          <span
            title={wallet.address}
            className="flex-1 truncate font-mono tabular-nums"
          >
            {shortAddress(wallet.address)}
          </span>
          <CopyAddressButton
            address={wallet.address}
            network={wallet.label}
            role="menuitem"
            className="-mr-3"
          />
        </>
      )}
    </div>
  );
}
