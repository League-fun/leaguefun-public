import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "./cx";
import { Spinner } from "./Spinner";

/**
 * Variants match Figma's Buttons section (554:353): the primary CTA is the
 * acid-green pill with the dark-purple label (tokens `accent` /
 * `text-inverse`), and `brand` is the purple `--button` for secondary actions.
 *
 * Hover keeps the fill and adds a glow, for both families. "Primary - Hover"
 * (645:1198) and "Secondary - Hover" (645:1204) carry an identical DROP_SHADOW
 * — same `--lf-accent-glow`, same 11.8 blur — over their own unchanged resting
 * fills. Swapping the background instead reads as a different button rather
 * than the same button lit up.
 *
 * `ghost` is Figma's "Secondary": a `bg-surface` pill with a fully opaque
 * white edge (`border-button-edge`, not the 10% `--lf-line` hairline every
 * other surface uses) and a medium-weight label.
 *
 * Disabled is a named colour per family, not a derived opacity: Figma's Colors
 * frame lists "Disabled button Primary" and "Disabled button secondary" as
 * swatches in their own right. The desaturated green reads unmistakably
 * inactive, so an unavailable action never looks like an active one.
 */
const variantClasses = {
  primary:
    "bg-accent text-text-inverse font-bold hover:shadow-glow-hover disabled:shadow-none active:bg-accent disabled:bg-accent-disabled disabled:text-text-inverse",
  brand:
    "bg-brand text-text font-bold hover:bg-brand/85 active:bg-brand shadow-glow disabled:bg-brand/40",
  ghost:
    "bg-surface text-text font-medium border border-button-edge hover:shadow-glow-hover disabled:shadow-none disabled:border-button-disabled disabled:text-button-disabled",
  danger:
    "bg-danger text-text font-bold hover:bg-danger/85 active:bg-danger disabled:bg-danger/40",
  /** A secondary action on a panel: a hairline pill with no fill. */
  outline:
    "bg-transparent text-text font-semibold border border-line-strong hover:border-text disabled:text-button-disabled",
  /** The follow-up action on a live league: the accent as an edge. */
  accentOutline:
    "bg-transparent text-text font-semibold border border-accent hover:shadow-glow-hover disabled:border-accent-disabled disabled:text-button-disabled",
  /** A quiet filled pill, for an action in a dense row. */
  soft: "bg-text/10 text-text font-semibold inset-ring inset-ring-text/15 hover:bg-text/15 hover:shadow-glow-hover disabled:text-button-disabled",
  /** Lowest emphasis — an inline text action inside a row or a card. */
  quiet:
    "bg-transparent text-text-secondary hover:text-text hover:bg-surface-bright disabled:text-text-muted",
} as const;

/**
 * Sizes. `md` and up clear the 44px touch minimum. `sm` is 36px and is only
 * for a control inside a larger tappable row, where the row is the target —
 * never the sole thing to press on a phone.
 */
const sizeClasses = {
  sm: "min-h-9 px-4 text-sm",
  md: "min-h-11 px-5 text-base",
  // 50px and 16px/700 — the league-card CTA.
  lg: "min-h-[50px] px-5 text-base",
} as const;

export type ButtonVariant = keyof typeof variantClasses;
export type ButtonSize = keyof typeof sizeClasses;

export interface ButtonStyleOptions {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
}

/**
 * The button's class string, exposed so a router `<Link>` can look like a
 * button without nesting an anchor inside one, which is invalid and a keyboard
 * trap. Sharing the builder keeps the two visually identical.
 */
export function buttonClasses({
  variant = "primary",
  size = "md",
  fullWidth = false,
}: ButtonStyleOptions = {}): string {
  return cx(
    // Pills, not rounded rectangles: every button is border-radius 100px.
    // box-shadow is in the transition list because hover is a glow rather than
    // a colour swap. apps/web's reduced-motion reset zeroes every duration, so
    // the glow snaps on for anyone who asked for that.
    "inline-flex select-none items-center justify-center gap-2 rounded-full",
    // Press feedback is the touch counterpart of the hover glow: a finger
    // never hovers, so the scale is the only sign the tap landed. Disabled
    // buttons get no :active in Chromium or WebKit, so they stay still.
    "transition-[color,background-color,border-color,box-shadow,transform] active:scale-[0.97]",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
    "disabled:cursor-not-allowed",
    variantClasses[variant],
    sizeClasses[size],
    fullWidth && "w-full",
  );
}

export interface ButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Renders a spinner, disables the button, and sets aria-busy. */
  loading?: boolean;
  /** Stretches to the container — the default shape for a mobile CTA. */
  fullWidth?: boolean;
  /** For a caller that moves focus. React 19 passes it through `rest`. */
  ref?: Ref<HTMLButtonElement>;
  children: ReactNode;
}

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  fullWidth = false,
  disabled,
  type = "button",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonClasses({ variant, size, fullWidth })}
      {...rest}
    >
      {loading ? <Spinner size="sm" label="Working" /> : null}
      {children}
    </button>
  );
}
