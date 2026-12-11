import {
  type DisplayIdentityInput,
  displayIdentity,
  hasSignupCode,
  selfQuery,
  xProfileUrl,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  buttonClasses,
  Card,
  ErrorState,
  Skeleton,
  Title,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { EditProfileModal } from "../components/EditProfileModal";
import { FarcasterWalletCard } from "../components/FarcasterWalletCard";
import { MiniAppNotificationSetting } from "../components/MiniAppNotifications";
import { OnboardingCarousel } from "../components/OnboardingCarousel";
import { PastLeagues } from "../components/PastLeagues";
import { ProfileSummary } from "../components/ProfileSummary";
import { RecoverFundsCard } from "../components/RecoverFundsCard";
import { ReferralCodeCard } from "../components/ReferralCodeCard";
import { StreaksAndBadges } from "../components/StreaksAndBadges";
import { useNow } from "../hooks/useNow";
import { useRevealPastLeagues } from "../hooks/useRevealPastLeagues";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { resolvePlayerMascotUrl } from "../lib/playerMascot";
import type { PnlCardViewer } from "../lib/pnlCard";

/**
 * The player's own profile, in Figma's order (1055:654): the summary panel
 * (identity, balance, portfolio, stats), the badge ladder, past leagues. The
 * account controls Figma does not draw follow, under their own heading.
 *
 * Each section owns its own queries; this page owns `/users/self`, the edit
 * modal, and the loading and error states of the profile itself.
 */
export function ProfilePage() {
  const { did, walletAddress, logout, isAuthenticated } = useAuth();
  const profile = useQuery(selfQuery(apiClient, isAuthenticated));
  // One clock for the sections that read it, so two timers do not drive two
  // passes over the same leagues.
  const nowMs = useNow(60_000);
  useRevealPastLeagues(!profile.isPending);

  const [editOpen, setEditOpen] = useState(false);

  // Keyed on the primitives, not `profile.data`, so an unrelated re-render
  // does not hand SharePnLModal a new reference and repaint its canvas.
  const viewer: PnlCardViewer = useMemo(
    () => ({
      username: profile.data?.username ?? "",
      avatarUrl: resolvePlayerMascotUrl(profile.data?.pfp_index),
      badgeTier: profile.data?.claimed_badge ?? null,
    }),
    [
      profile.data?.username,
      profile.data?.pfp_index,
      profile.data?.claimed_badge,
    ],
  );

  return (
    <div className="flex flex-col gap-10 sm:gap-[60px]">
      {/* The username is the h1 once the profile is here. Until then, and
          after a failure, the page still needs one. */}
      {profile.isPending ? (
        <div className="flex flex-col gap-4" aria-busy="true">
          <Title as="h1" level="section">
            Your profile
          </Title>
          <Skeleton className="h-40" shape="md" />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Skeleton className="h-48" shape="md" />
            <Skeleton className="h-48" shape="md" />
          </div>
          <Skeleton className="h-28" shape="md" />
        </div>
      ) : profile.isError ? (
        <div className="flex flex-col gap-4">
          <Title as="h1" level="section">
            Your profile
          </Title>
          <ErrorState
            message={
              profile.error.message.includes("not found")
                ? "You don't have a League.fun profile yet."
                : `Couldn't load your profile: ${profile.error.message}`
            }
            onRetry={() => void profile.refetch()}
          />
        </div>
      ) : (
        <>
          <ProfileSummary
            profile={profile.data}
            did={did}
            walletAddress={walletAddress}
            nowMs={nowMs}
            onEdit={() => setEditOpen(true)}
          />

          <FarcasterWalletCard />

          {/* Renders nothing unless this DID owns a second embedded wallet
              that holds USDC. */}
          <RecoverFundsCard />

          <StreaksAndBadges
            claimedBadge={profile.data.claimed_badge}
            isAuthenticated={isAuthenticated}
          />

          <PastLeagues did={did} viewer={viewer} nowMs={nowMs} />
        </>
      )}

      <AccountSection
        did={did}
        logout={logout}
        hasReferrer={hasSignupCode(profile.data)}
      />

      {profile.data ? (
        <EditProfileModal
          open={editOpen}
          onClose={() => setEditOpen(false)}
          user={profile.data}
        />
      ) : null}
    </div>
  );
}

/**
 * The controls Figma's profile frame does not draw and the app still needs:
 * a late referral code, the intro replay, connected accounts, the
 * notifications signpost, and sign out. They sit last so the designed sections
 * read first.
 */
function AccountSection({
  did,
  logout,
  hasReferrer,
}: {
  did: string | null;
  logout: () => Promise<void>;
  hasReferrer: boolean | undefined;
}) {
  return (
    <section className="flex flex-col gap-4">
      <Title as="h2" level="section">
        Account
      </Title>

      <ReferralCodeCard hasReferrer={hasReferrer} />

      <ReplayOnboardingCard />

      <ConnectedAccountsCard />

      {/* The Farcaster row renders on web only; MiniAppNotificationSetting
          only inside the mini app. Neither shows on the other surface. */}
      {/* The full controls live on /settings/notifications; this is the
          signpost. */}
      <Card
        title="Notifications"
        action={
          <Link
            to="/settings/notifications"
            className={buttonClasses({ variant: "ghost", size: "md" })}
          >
            Manage
          </Link>
        }
      >
        <p className="text-sm text-text-muted">
          Choose which new leagues, match results and prize notifications reach
          you, and on which devices.
        </p>
      </Card>

      <MiniAppNotificationSetting />

      <Card title="Signed in">
        <div className="flex flex-col gap-3">
          <p className="text-xs text-text-muted">
            Signed in as{" "}
            <span className="break-all text-text-secondary">{did}</span>
          </p>
          <Button variant="ghost" onClick={() => void logout()}>
            Sign out
          </Button>
        </div>
      </Card>
    </section>
  );
}

/**
 * "Replay the intro", the in-app answer to "how does this work again?".
 *
 * It lives here rather than in `AccountMenu`, which `Layout` hides below 640px:
 * a replay control there would be unreachable on a phone. The profile is
 * reachable from the tab bar and the account menu both.
 *
 * Replaying cannot un-onboard anyone: the completion endpoint only stamps a
 * null column, so the carousel's own dismissal path is safe to reuse.
 */
function ReplayOnboardingCard() {
  const [open, setOpen] = useState(false);

  return (
    <Card title="New here?">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-sm text-text-secondary">
          Walk through how League.fun works — drafting, scoring and getting paid
          — in a few screens.
        </p>
        <Button variant="ghost" onClick={() => setOpen(true)}>
          Replay the intro
        </Button>
      </div>
      <OnboardingCarousel open={open} onClose={() => setOpen(false)} />
    </Card>
  );
}

/**
 * Connected accounts: Farcaster, X and Discord.
 *
 * "Link Farcaster" is a pre-link that has to exist on web.
 * A player who signs in with email and later opens the mini app authenticates
 * to Privy with a Farcaster account Privy has never seen. Privy answers an
 * unknown login method with a new user, so they arrive on a new DID with no XP,
 * no leagues and no rewards, and nothing can merge the two afterwards. Linking
 * first makes the mini app's silent sign-in resolve to the same account.
 *
 * The Farcaster row is hidden inside the mini app, where the player already
 * signed in that way. The card is hidden on a build with no Privy, where there
 * is nothing to link.
 */
function ConnectedAccountsCard() {
  const { farcaster, x, discord, host } = useAuth();
  const inMiniApp = host.kind === "farcaster";
  // X stays visible in the mini app: linking it there means the same as on web.
  const showFarcaster = Boolean(farcaster) && !inMiniApp;
  if (!showFarcaster && !x && !discord) return null;

  return (
    <Card title="Connected accounts">
      <div className="flex flex-col gap-4">
        {showFarcaster && farcaster ? (
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-text">Farcaster</p>
                <p className="text-xs text-text-muted">
                  {farcaster.linked
                    ? `Linked${farcaster.username ? ` as @${farcaster.username}` : ""}${
                        farcaster.fid ? ` (FID ${farcaster.fid})` : ""
                      }`
                    : "Link it so the League.fun mini app signs you into this same account, not a new one."}
                </p>
              </div>
              {farcaster.linked ? (
                <Badge tone="success">Connected</Badge>
              ) : (
                <Button variant="brand" onClick={farcaster.link}>
                  Link Farcaster
                </Button>
              )}
            </div>
            {farcaster.error ? (
              <p className="mt-3 text-xs text-danger">{farcaster.error}</p>
            ) : null}
          </div>
        ) : null}
        {x ? <XLinkRow /> : null}
        {discord ? <DiscordLinkRow /> : null}
      </div>
    </Card>
  );
}

/**
 * The status line of the X row. Once the profile loads, it states the name
 * that `displayIdentity` picks. Before that, it falls back to what Privy
 * reports.
 */
function xStatusCopy(
  x: { linked: boolean; handle?: string | null },
  self: DisplayIdentityInput | undefined,
): string {
  if (!x.linked)
    return "Link it to use your handle as your name. You choose it in Edit profile.";
  const shownName = self ? displayIdentity(self).source : null;
  if (shownName === "x") {
    return "Your handle is shown on the leaderboard instead of your username.";
  }
  if (self?.x_handle?.trim()) {
    return "Your username is shown on the leaderboard. Other players don't see your handle. You can change this in Edit profile.";
  }
  if (!x.handle) {
    return "Connected, but X didn't share a handle — your username is shown on the leaderboard.";
  }
  return self
    ? "Your username is shown on the leaderboard until your handle is saved."
    : "Your username is shown on the leaderboard unless you choose your handle in Edit profile.";
}

/**
 * "Add X profile". It sits beside Farcaster but does a different job, and the
 * copy says so: linking X changes nothing about identity and only changes the
 * name on a leaderboard row.
 *
 * `XHandleBridge` writes the handle to the backend, not this button: a player
 * can also arrive linked by signing in with X, and a write here would miss
 * them.
 */
function XLinkRow() {
  const { x, isAuthenticated } = useAuth();
  const profile = useQuery(selfQuery(apiClient, isAuthenticated));
  if (!x) return null;

  /*
    Three states, not two. Privy reports the account and the handle separately,
    so a linked account can carry a null handle. `linked` alone decides which
    half of the row renders; the handle only changes the copy.
  */
  const profileUrl = xProfileUrl(x.handle);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-text">X</p>
          <p className="text-xs text-text-muted">
            {xStatusCopy(x, profile.data)}
          </p>
        </div>
        {x.linked ? (
          profileUrl ? (
            <a
              href={profileUrl}
              target="_blank"
              rel="noreferrer"
              className="text-sm font-semibold text-accent underline underline-offset-2"
            >
              @{x.handle}
            </a>
          ) : (
            <Badge tone="success">Connected</Badge>
          )
        ) : (
          <Button variant="brand" onClick={x.link}>
            Add X profile
          </Button>
        )}
      </div>
      {x.error ? <p className="mt-3 text-xs text-danger">{x.error}</p> : null}
    </div>
  );
}

/**
 * "Link Discord". Linking adds Discord as a way to sign in to this same
 * account. Without it, a Discord sign-in creates a new account.
 */
function DiscordLinkRow() {
  const { discord } = useAuth();
  if (!discord) return null;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-text">Discord</p>
          <p className="text-xs text-text-muted">
            {discord.linked
              ? `Linked${discord.username ? ` as ${discord.username}` : ""}. You can sign in with Discord.`
              : "Link it to sign in to this account with Discord."}
          </p>
        </div>
        {discord.linked ? (
          <Badge tone="success">Connected</Badge>
        ) : (
          <Button variant="brand" onClick={discord.link}>
            Link Discord
          </Button>
        )}
      </div>
      {discord.error ? (
        <p className="mt-3 text-xs text-danger">{discord.error}</p>
      ) : null}
    </div>
  );
}
