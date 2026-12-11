import { cx } from "@leaguefun/ui";
import { Link } from "react-router";
import { useLandingCta } from "../hooks/useLandingCta";
import { HexCta } from "./HexCta";

/**
 * In-page anchors, except Leagues. Each `#` id is a section of `HomePage`.
 * Leagues opens the `/leagues` page, as it does in the app header: one label
 * must not scroll here and change page there (docs/DECISIONS.md, 2026-12-09).
 * `/leagues` is public, so a visitor can browse it signed out.
 */
const LANDING_NAV = [
  { label: "How to play", href: "#how-to-play" },
  { label: "Leagues", href: "/leagues" },
  { label: "Prizes", href: "#prizes" },
  { label: "FAQ", href: "#faq" },
] as const;

const NAV_LINK =
  "inline-flex min-h-11 items-center rounded-sm px-3 text-sm font-medium text-text transition-colors hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent lg:px-4";

/**
 * The marketing homepage's own header (docs/DECISIONS.md, 2026-11-20).
 *
 * The landing page does not wear the app shell: no bell, no account menu, no
 * tab bar. This header is `absolute` and scrolls away with the hero, so it
 * takes the liquid pane's wash and edge without a backdrop.
 *
 * One CTA, not a Sign up / Sign in pair: Privy creates the account on first
 * login, so the pair is a fork the visitor cannot get right.
 */
export function LandingHeader() {
  const { isAuthenticated, link: cta } = useLandingCta();

  return (
    <header
      className={cx(
        "absolute inset-x-3 top-[calc(var(--lf-safe-top)+0.75rem)] z-40 mx-auto flex h-[72px] max-w-[1240px] items-center justify-between gap-2 sm:gap-4 sm:inset-x-4 md:inset-x-6",
        "rounded-lg border-[0.5px] border-glass-modal-edge bg-glass-liquid-modal shadow-glass-liquid",
        "px-3 sm:px-6",
      )}
    >
      <Link
        to="/"
        className="inline-flex min-h-11 shrink-0 items-center rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent"
      >
        {/* The alt text is the link's accessible name, so it says the brand. */}
        <img
          src="/logo.svg"
          alt="League.fun"
          width={323}
          height={75}
          // The height follows the width below `sm`, so the logo holds its
          // weight beside the CTA and still fits with it at 320px.
          className="h-[clamp(28px,8.8vw,36px)] w-auto sm:h-11"
        />
      </Link>

      {/* A phone has no room for four links beside the CTA, and the page is
          one scroll. */}
      <nav aria-label="Site" className="hidden items-center md:flex">
        {LANDING_NAV.map((item) =>
          // React Router does not scroll to a hash, so an anchor stays an `<a>`.
          item.href.startsWith("#") ? (
            <a key={item.href} href={item.href} className={NAV_LINK}>
              {item.label}
            </a>
          ) : (
            <Link key={item.href} to={item.href} className={NAV_LINK}>
              {item.label}
            </Link>
          ),
        )}
      </nav>

      <HexCta {...cta} size="xs" halo={false} className="shrink-0">
        {isAuthenticated ? "Dashboard" : "Play now"}
      </HexCta>
    </header>
  );
}
