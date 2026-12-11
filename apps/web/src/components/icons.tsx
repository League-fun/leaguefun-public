/**
 * The glyphs this app's screens share: line glyphs through `Glyph`, and a
 * brand mark (`XIcon`) drawn filled. One drawing per glyph, so a change is
 * made once. The check is `@leaguefun/ui`'s `CheckIcon`.
 */

const STROKE = {
  fill: "none",
  stroke: "currentColor",
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

export interface GlyphProps {
  className?: string;
  /** Figma's line is 2; a call site that shipped lighter keeps its weight. */
  strokeWidth?: number;
}

function Glyph({
  className = "size-5",
  strokeWidth = 2,
  children,
}: GlyphProps & { children: React.ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className={className}
      strokeWidth={strokeWidth}
      {...STROKE}
    >
      {children}
    </svg>
  );
}

export function SearchIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Glyph>
  );
}

export function ShareIcon({ className = "size-4", ...rest }: GlyphProps) {
  return (
    <Glyph className={className} {...rest}>
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.6 10.5 6.8-3.9" />
      <path d="m8.6 13.5 6.8 3.9" />
    </Glyph>
  );
}

/** The eye itself, shared by the open glyph and the crossed-out one. */
const EYE = (
  <>
    <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
    <circle cx="12" cy="12" r="3" />
  </>
);

export function EyeIcon(props: GlyphProps) {
  return <Glyph {...props}>{EYE}</Glyph>;
}

/** The eye under a stroke — what is behind it is hidden. */
export function EyeOffIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      {EYE}
      <path d="m4 4 16 16" />
    </Glyph>
  );
}

export function PencilIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Glyph>
  );
}

export function DepositIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M4 21h16" />
    </Glyph>
  );
}

export function WithdrawIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M12 21V9" />
      <path d="m7 14 5-5 5 5" />
      <path d="M4 3h16" />
    </Glyph>
  );
}

export function MailIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3.5 7 8.5 6 8.5-6" />
    </Glyph>
  );
}

export function WalletIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M19 8V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
      <path d="M21 14h-5a2 2 0 0 1 0-4h5Z" />
    </Glyph>
  );
}

/* The glyphs of a section tile and a quest tile. */

export function ClockIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2.5 1.5M9 2h6" />
    </Glyph>
  );
}

export function LiveIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="3.5" fill="currentColor" />
      <circle cx="12" cy="12" r="9" />
    </Glyph>
  );
}

export function LockIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </Glyph>
  );
}

export function TrophyIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M6 3h12v4a6 6 0 0 1-12 0V3Z" />
      <path d="M18 5h2a3 3 0 0 1-3 3M6 5H4a3 3 0 0 0 3 3" />
      <path d="M12 13v4M9 21h6" />
    </Glyph>
  );
}

export function PodiumIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M9.5 8h5v12h-5zM3 13h6.5v7H3zM14.5 11H21v9h-6.5z" />
    </Glyph>
  );
}

export function TargetIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <circle cx="12" cy="12" r="1" fill="currentColor" />
    </Glyph>
  );
}

export function FriendsIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.2a6.5 6.5 0 0 1 3.5 5.8" />
    </Glyph>
  );
}

export function BoltIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" />
    </Glyph>
  );
}

export function RepostIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3" />
    </Glyph>
  );
}

export function UserIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </Glyph>
  );
}

export function ChatIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M4 5h16v11H9l-5 4V5Z" />
    </Glyph>
  );
}

export function BellIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7 2.5 7h-17S6 15 6 9Z" />
      <path d="M10 20a2 2 0 0 0 4 0" />
    </Glyph>
  );
}

/** Filled, so not through `Glyph`: its strokes would thin a logotype. */
export function XIcon({ className = "size-5" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
    >
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231Zm-1.161 17.52h1.833L7.084 4.126H5.117Z" />
    </svg>
  );
}
