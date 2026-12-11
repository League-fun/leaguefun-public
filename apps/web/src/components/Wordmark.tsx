import { cx } from "@leaguefun/ui";
import { Link } from "react-router";

/**
 * The app header's logo, and the only way home from inside the app at every
 * width — there is no separate "Home" pill because this is it. `to` is core's
 * `appHomePath`: the marketing page for a visitor, `/leagues` for a player.
 *
 * The same shield + LEAGUE.FUN lockup `LandingHeader` uses
 * (`public/logo.svg`). It is 44px tall from `lg`, sized against the header's
 * other controls. Below `lg` it is 34px: the bar is shorter on a phone
 * (`--lf-header-h`, index.css), and from 640px the three pills need the width.
 *
 * The accessible name is the alt text, "League.fun", with no aria-label: a
 * name that repeats the visible wordmark is what makes voice control work.
 */
export function Wordmark({
  to,
  className,
}: {
  to: string;
  className?: string;
}) {
  return (
    <Link
      to={to}
      className={cx(
        // The image is 34px tall; the link around it is the 44px touch
        // target, and the padding is what makes up the difference.
        "inline-flex min-h-11 shrink-0 items-center rounded-sm",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        className,
      )}
    >
      <img
        src="/logo.svg"
        alt="League.fun"
        width={323}
        height={75}
        className="h-[34px] w-auto lg:h-[44px]"
      />
    </Link>
  );
}
