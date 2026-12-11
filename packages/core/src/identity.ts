/**
 * How a player is named on screen: the X handle for a player who links an X
 * account, the chosen username otherwise (see docs/DECISIONS.md #61 B3). A
 * player can choose the username over the handle (docs/DECISIONS.md,
 * 2026-11-26).
 *
 * One rule in one place, in core rather than in a component, so web and the
 * Expo surface cannot answer it differently.
 *
 * The DID is never a display name. It is identity (invariant 1).
 */

import {
  type LeagueWallet,
  leagueWallets,
  type WalletSetup,
} from "./leagueWallets.ts";

/** The identity fields any nameable row carries. All three come from one users row. */
export interface DisplayIdentityInput {
  username: string;
  /** Linked X handle without its "@" — the API stores exactly one form. */
  x_handle?: string | null;
  /** The player chose the username over the X handle. */
  prefers_username?: boolean;
  /**
   * The row's DID, for the fallback of last resort. Optional so callers
   * without one still compile; pass it whenever the row carries it, or two
   * surfaces can name the same broken row differently.
   */
  privy_user_id?: string;
}

export interface DisplayIdentity {
  /** Ready to render. Carries the "@" when the source is an X handle. */
  label: string;
  /** Which field won. Lets a surface style or link the X case differently. */
  source: "x" | "username" | "did";
}

/**
 * The X handle when there is one, the username otherwise — and, when the
 * username was never chosen, a shortened per-player identifier.
 *
 * A whitespace-only handle counts as absent: rendering a bare "@" as somebody's
 * name is worse than falling back to the name the player chose.
 *
 * The "@" is added here and stored nowhere, so the canonical column holds one
 * form. It is stripped again on the way in rather than trusted away, because
 * this also renders rows that predate the API's
 * `NormalizeXHandle`/`ValidateXHandle`, and "@@satoshi" on a public
 * leaderboard is the failure.
 *
 * The DID-artifact fallback: the production database holds rows whose
 * `username` is the raw Privy DID, written by v1's auto-registration for
 * accounts with no linked email. Every DID starts with the same ten
 * characters, so rendering that column verbatim paints one identical label on
 * row after row. A username that is blank or begins with "did:" was never
 * chosen, so the row falls back to `shortenDid`, preferring the
 * caller-supplied `privy_user_id` over the artifact string. A real username
 * still always wins.
 */
export function displayIdentity(row: DisplayIdentityInput): DisplayIdentity {
  const handle = canonicalHandle(row.x_handle);
  const username = row.username.trim();
  const chosen = isChosenUsername(username);
  // A username that was never chosen cannot win over the handle, even when
  // the player prefers the username.
  if (handle && !(row.prefers_username && chosen)) {
    return { label: `@${handle}`, source: "x" };
  }
  if (chosen) {
    // The trimmed value, not `row.username`: a leading space pushes the name
    // out of alignment in a standings column, and an all-whitespace username
    // would take this branch and render as blank, with no DID fallback.
    return { label: username, source: "username" };
  }
  const did = row.privy_user_id?.trim() || username;
  if (did.length > 0) return { label: shortenDid(did), source: "did" };
  // No handle, no username, no DID — nothing row-specific left to show.
  return { label: "Player", source: "username" };
}

/**
 * A username the player chose: not blank and not the raw DID that v1 wrote.
 * The API applies the same rule before it withholds the X handle
 * (`publicXHandle` in `apps/api/pkg/models/models.go`).
 */
export function isChosenUsername(username: string): boolean {
  const trimmed = username.trim();
  return trimmed.length > 0 && !trimmed.toLowerCase().startsWith("did:");
}

/**
 * v1's compact form of a Privy DID (`shortenPrivyUserId`): the segment after
 * the last ":", first four and last four characters around an ellipsis.
 * Matching it means a player who appeared as "cmqz…ngsc" there keeps that
 * identifier here.
 */
export function shortenDid(id: string): string {
  const last = id.split(":").pop() ?? id;
  if (last.length <= 10) return last;
  return `${last.slice(0, 4)}…${last.slice(-4)}`;
}

/** The profile URL for a linked handle, or null when there is nothing to link to. */
export function xProfileUrl(handle: string | null | undefined): string | null {
  const trimmed = handle?.trim().replace(/^@/, "");
  return trimmed ? `https://x.com/${trimmed}` : null;
}

/**
 * X's follow page for a handle. The app cannot follow on the player's behalf,
 * so the player follows on X and comes back.
 */
export function xFollowUrl(handle: string): string {
  const name = handle.trim().replace(/^@/, "");
  return `https://x.com/intent/follow?screen_name=${encodeURIComponent(name)}`;
}

/** League.fun's own X account, without its "@". */
export const LEAGUEFUN_X_HANDLE = "Leaguedotfun";

/**
 * X's compose page with the text and the link filled in. The player edits and
 * sends the post on X: the app cannot post on the player's behalf.
 */
export function xPostUrl(text: string, url: string): string {
  // `encodeURIComponent`, not `URLSearchParams`: that global is DOM-only.
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
}

export const X_ACCOUNT_RULE_TITLE = "Your X account can't join yet";

/**
 * The refusal's copy. It names no limit, so a farm cannot read how much effort
 * an account needs (docs/DECISIONS.md, 2026-11-06).
 */
export const X_ACCOUNT_RULE_COPY =
  "Free leagues need an active, established X account.";

export const X_CHECK_UNAVAILABLE_TITLE = "Try again in a minute";

/** The copy for a check that got no answer, such as a vendor outage. */
export const X_CHECK_UNAVAILABLE_COPY =
  "We can't check your X account right now. Try again in a minute.";

/** What blocks a join under the X follow gate, or null when nothing does. */
export interface XFollowBlock {
  status:
    | "x_not_linked"
    | "x_not_following"
    | "x_account_not_eligible"
    | "x_check_unavailable";
  handle: string;
  /** The join button's label while the gate blocks it. */
  cta: string;
  /**
   * Why the gate refuses, for a refusal the page offers no remedy for. It
   * shows next to the button. Null when a notice shows the next step.
   */
  reason: { title: string; body: string } | null;
}

export function xFollowBlock(
  gate: { status: string; handle: string } | undefined,
): XFollowBlock | null {
  if (gate?.status === "x_not_linked") {
    return {
      status: gate.status,
      handle: gate.handle,
      cta: "Connect X to join",
      reason: null,
    };
  }
  if (gate?.status === "x_not_following") {
    return {
      status: gate.status,
      handle: gate.handle,
      cta: `Follow @${gate.handle} on X to join`,
      reason: null,
    };
  }
  if (
    gate?.status === "x_account_not_eligible" ||
    gate?.status === "x_check_unavailable"
  ) {
    return {
      status: gate.status,
      handle: gate.handle,
      cta: "Check my X account again",
      reason:
        gate.status === "x_account_not_eligible"
          ? { title: X_ACCOUNT_RULE_TITLE, body: X_ACCOUNT_RULE_COPY }
          : {
              title: X_CHECK_UNAVAILABLE_TITLE,
              body: X_CHECK_UNAVAILABLE_COPY,
            },
    };
  }
  return null;
}

/**
 * The reply under the X gate's button after a press. The answer can stay the
 * same, so the check time is what shows that the press ran. Null before the
 * first press and while a press runs.
 */
export function xRecheckReply(last: {
  failed: boolean;
  checkedAt: number | null;
}): string | null {
  if (last.failed) return "We couldn't check your X account. Try again.";
  if (last.checkedAt === null) return null;
  const at = new Date(last.checkedAt).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  return `Checked at ${at}.`;
}

/** What the header's account dropdown knows about the signed-in player. */
export interface AccountMenuIdentityInput {
  /** `/users/self`, when it has loaded. Undefined while the query is pending. */
  user?: DisplayIdentityInput | null;
  /** The Privy DID — THE identity, and the fallback name of last resort. */
  did?: string | null;
  /** The signed-in email, when the host has one. A session attribute. */
  email?: string | null;
  /** The active wallet address. A session attribute, never identity. */
  walletAddress?: string | null;
  /** The League.fun Solana wallet. A session attribute, never identity. */
  solanaWalletAddress?: string | null;
  /** The session wallet is the Farcaster client's (host signer). */
  hostWallet?: boolean;
  /** Why the Base wallet has no address yet. */
  evmWalletSetup?: WalletSetup;
  /** Why the Solana wallet has no address yet. */
  solanaWalletSetup?: WalletSetup;
}

export interface AccountMenuIdentity {
  /** The heading line: the name this player is known by. */
  name: string;
  /** The muted second line, or null when the host has no email. */
  email: string | null;
  /** Both League.fun wallets, Base then Solana, each null while set up. */
  wallets: LeagueWallet[];
}

/**
 * The top of the header's account dropdown: the player's name, their email,
 * and both League.fun wallets.
 *
 * An email-less host (a Farcaster session, a wallet-only signup) has no email
 * line. The wallets are always both listed: a wallet not created yet shows as
 * being set up, because every view of the player's wallet shows both.
 *
 * Naming defers to `displayIdentity`, one rule for the whole app, with one
 * addition: when there is no profile row to read yet, the email's local part
 * is a better guess than a shortened DID. The DID shortening stays the last
 * resort before "Player", so a signed-in header is never nameless.
 */
export function accountMenuIdentity(
  input: AccountMenuIdentityInput,
): AccountMenuIdentity {
  const email = input.email?.trim() || null;
  return {
    name: accountMenuName(input, email),
    email,
    wallets: leagueWallets({
      evm: input.walletAddress,
      solana: input.solanaWalletAddress,
      hostWallet: input.hostWallet,
      evmSetup: input.evmWalletSetup,
      solanaSetup: input.solanaWalletSetup,
    }),
  };
}

function accountMenuName(
  input: AccountMenuIdentityInput,
  email: string | null,
): string {
  if (input.user) {
    const identity = displayIdentity({
      ...input.user,
      privy_user_id: input.user.privy_user_id ?? input.did ?? undefined,
    });
    // A real name or a linked handle always wins. Only the DID fallback, the
    // row with no chosen name, defers to the email below.
    if (identity.source !== "did") return identity.label;
  }
  const localPart = email?.split("@")[0]?.trim();
  if (localPart) return localPart;
  const did = input.did?.trim();
  if (did) return shortenDid(did);
  return "Player";
}

/**
 * Whether the client should ask the server to reconcile the X handle. The
 * client supplies no handle: the value comes from Privy, server-side
 * (`POST /users/self/x/sync`), because the handle names players on a public
 * leaderboard and the column is not unique. This decides only when to ask.
 *
 * Three states, and collapsing any two either loses a handle or wipes one:
 *
 *  - not linked → ask only if something is stored; the server clears it.
 *    Unlinking has to propagate or the leaderboard keeps naming a player by
 *    an account they disconnected.
 *  - linked but unnamed → never ask. Privy types `twitter_oauth.username` as
 *    `string | null`, so a linked account can carry no handle, and asking here
 *    wipes a good stored handle on the next snapshot. The server refuses to
 *    clear here too; the two guards fail for different reasons.
 *  - linked and named → ask when it differs from what is stored,
 *    case-insensitively, because X handles are. Treating a case change as a
 *    difference would ask on every reconciliation forever.
 */
export type XHandleSync = { action: "none" } | { action: "sync" };

function canonicalHandle(value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/^@+/, "").trim();
  return trimmed ? trimmed : null;
}

export function planXHandleSync(input: {
  /** Whether Privy reports a linked X account at all. */
  linked: boolean;
  /** The handle Privy reports. May be absent even on a linked account. */
  privyHandle: string | null | undefined;
  /** What `/users/self` currently holds. */
  storedHandle: string | null | undefined;
}): XHandleSync {
  const privy = canonicalHandle(input.privyHandle);
  const stored = canonicalHandle(input.storedHandle);

  if (!input.linked) {
    return stored === null ? { action: "none" } : { action: "sync" };
  }
  if (privy === null) return { action: "none" };
  if (stored !== null && stored.toLowerCase() === privy.toLowerCase()) {
    return { action: "none" };
  }
  return { action: "sync" };
}

/**
 * Which way a player has moved on the leaderboard, as four cases. `"unknown"`
 * must never fold into `"flat"`: it means no rank snapshot has been taken for
 * this account yet — a player who registered since the last daily capture —
 * which is not "did not move". An unknown movement renders nothing.
 */
export type RankMovement =
  | { direction: "up"; places: number }
  | { direction: "down"; places: number }
  | { direction: "flat" }
  | { direction: "unknown" };

/**
 * `rank_change` → a movement. The API already signs it (positive is up), so
 * this splits the cases and makes the magnitude unsigned for display.
 */
export function rankMovement(
  rankChange: number | null | undefined,
): RankMovement {
  if (rankChange === null || rankChange === undefined) {
    return { direction: "unknown" };
  }
  if (rankChange > 0) return { direction: "up", places: rankChange };
  if (rankChange < 0) return { direction: "down", places: -rankChange };
  return { direction: "flat" };
}

/**
 * What a screen reader says about a movement, or null when there is nothing to
 * say. Words rather than a glyph: the arrow itself is `aria-hidden` wherever
 * it is drawn.
 */
export function rankMovementLabel(movement: RankMovement): string | null {
  switch (movement.direction) {
    case "up":
      return `Up ${movement.places} ${movement.places === 1 ? "place" : "places"} since yesterday`;
    case "down":
      return `Down ${movement.places} ${movement.places === 1 ? "place" : "places"} since yesterday`;
    case "flat":
      return "No change since yesterday";
    case "unknown":
      return null;
  }
}
