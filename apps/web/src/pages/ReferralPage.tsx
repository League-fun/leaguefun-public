import {
  atomicFromCents,
  canSeeReferrals,
  currentReferralTier,
  formatBps,
  formatDate,
  formatUsdcAmount,
  formatXp,
  linkedExternalWalletFor,
  parseAtomicOr0,
  REFERRAL_TIERS,
  type Referee,
  type ReferralChainBalance,
  type ReferralStatus,
  refereesQuery,
  referralShareLink,
  referralStatusQuery,
  referralTierLabel,
  selfQuery,
  sendStepLabel,
  shortenHex,
  walletReferralClaimablesQuery,
} from "@leaguefun/core";
import {
  Avatar,
  Badge,
  Button,
  Card,
  cx,
  EmptyState,
  ErrorState,
  Input,
  ListRow,
  Modal,
  Skeleton,
  Spinner,
  Title,
  useToast,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { BuyProModal } from "../components/BuyProModal";
import { ChainBadge } from "../components/ChainBadge";
import { ChainLogo } from "../components/ChainLogo";
import { ClaimErrorNotice } from "../components/ClaimErrorNotice";
import { NetworkFeeNote } from "../components/NetworkFeeNote";
import { SignInCta } from "../components/SignInCta";
import { SolanaClaimRow } from "../components/walletParts";
import { useChainScope } from "../hooks/useChains";
import { type UseClaim, useClaim } from "../hooks/useClaim";
import { useClaimWallets } from "../hooks/useClaimWallets";
import { useSolanaReferralClaim } from "../hooks/useSolanaReferralClaim";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import {
  chainConfigured,
  explorerTxUrl,
  gatewayAddress,
  publicClient,
  ZERO_ADDRESS,
} from "../lib/chain";
import { baseChainKey } from "../lib/chainScope";
import { resolvePlayerMascotUrl } from "../lib/playerMascot";

/**
 * Invite friends — referral status, share link, earnings, the tier ladder, and
 * the on-chain claim of accrued referral fees.
 *
 * The code, link, balances and friends list belong to PRO badge holders and
 * flagged influencers. Core's `canSeeReferrals` decides from the claimed badge,
 * not from the endpoint's status code, because /referrals/me returns 200 for
 * everyone. The claim runs the same path as prize money, so a failure that may
 * have been broadcast is never retried.
 */
export function ReferralPage() {
  const { isAuthenticated } = useAuth();
  const profile = useQuery(selfQuery(apiClient, isAuthenticated));
  const status = useQuery(referralStatusQuery(apiClient, isAuthenticated));

  const gated =
    profile.data !== undefined || status.data !== undefined
      ? canSeeReferrals(profile.data ?? null, status.data ?? null)
      : null;

  return (
    <div className="flex flex-col gap-6">
      {/* No subtitle: the three cards below are the explanation. */}
      <Title as="h1" level="page" align="start">
        Invite friends
      </Title>

      <HowItWorks refereeCount={status.data?.referees_count ?? 0} />

      {!isAuthenticated ? (
        <EmptyState
          title="Sign in to see your referral code"
          description="Referral earnings are tied to your account."
          action={<SignInCta variant="primary">Sign in</SignInCta>}
        />
      ) : profile.isPending || status.isPending ? (
        <Card padding="sm">
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-12" shape="md" />
            <Skeleton className="h-12" shape="md" />
          </div>
        </Card>
      ) : status.isError ? (
        <ErrorState
          message={`Couldn't load your referral status: ${status.error.message}`}
          onRetry={() => void status.refetch()}
        />
      ) : gated === false ? (
        <UnlockCard />
      ) : status.data ? (
        <ReferralDashboard status={status.data} />
      ) : null}
    </div>
  );
}

/**
 * The three step cards.
 *
 * The percentage in step 3 is the viewer's own tier. It falls back to the base
 * rung before any status loads, because `currentReferralTier` clamps a zero
 * count. The (i) opens the whole ladder, so one number is never the whole
 * story.
 */
function HowItWorks({ refereeCount }: { refereeCount: number }) {
  const [feesOpen, setFeesOpen] = useState(false);
  const feePercent = currentReferralTier(refereeCount).feePercent;

  return (
    <>
      <div className="grid gap-4 md:grid-cols-3">
        <StepCard icon={<ShareNodesIcon />} title="1. Share your link">
          Share your unique <Emphasis>referral link</Emphasis> with friends,
          followers, or community
        </StepCard>
        <StepCard icon={<UsersIcon />} title="2. They join...">
          When users sign up with your code and join leagues,{" "}
          <Emphasis>you earn rewards</Emphasis>
        </StepCard>
        <StepCard
          icon={<EarnFeesIcon />}
          title="3. ...You earn fees!"
          action={
            <button
              type="button"
              onClick={() => setFeesOpen(true)}
              aria-label="Fee tier details"
              className="absolute top-1 right-1 inline-flex size-11 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-surface-bright hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <InfoIcon />
            </button>
          }
        >
          Get {feePercent}% of the 5% platform fee on every{" "}
          <Emphasis>entry paid by your invited users</Emphasis>
        </StepCard>
      </div>
      <FeesDetailsModal open={feesOpen} onClose={() => setFeesOpen(false)} />
    </>
  );
}

/** The phrase each step card puts at full strength inside its muted copy. */
function Emphasis({ children }: { children: ReactNode }) {
  return <span className="font-semibold text-text">{children}</span>;
}

function StepCard({
  icon,
  title,
  action,
  children,
}: {
  icon: ReactNode;
  title: string;
  /** Absolutely positioned corner control — the (i) on step 3. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card
      padding="md"
      // A row below `md` and Figma's centred billboard from `md`. Stacked,
      // three centred billboards put ~600px of explanation between the page
      // title and the code the player came for; as rows they read as the
      // numbered steps they already claim to be, and the icon still leads.
      // `md`, not `sm`: three billboards in a 608px row give each title
      // ~150px, where "1. SHARE YOUR LINK" wraps to three lines.
      className="relative flex items-center gap-4 text-left md:flex-col md:justify-center md:text-center"
    >
      {action}
      <span
        aria-hidden="true"
        className="shrink-0 text-brand [&>svg]:size-10 md:[&>svg]:size-14"
      >
        {icon}
      </span>
      <div className="min-w-0">
        {/* h2, not h3: these sit under the page h1 and before another h2, so
            an h3 would skip a level and break heading navigation. */}
        <Title as="h2" level="section">
          {title}
        </Title>
        <p className="mt-1 text-sm text-text-secondary md:mt-2">{children}</p>
      </div>
    </Card>
  );
}

/**
 * The (i) popup on step 3. Reads `REFERRAL_TIERS`, the same list "Fee tiers"
 * renders, so the two cannot disagree about a threshold or a percentage.
 */
function FeesDetailsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Modal open={open} onClose={onClose} title="Fee tier details">
      <div className="flex flex-col gap-3">
        <p className="text-sm text-text-secondary">
          Your cut of the 5% platform fee grows with how many friends you've
          referred — an influencer flag overrides the ladder entirely.
        </p>
        <ul className="flex flex-col gap-1">
          {REFERRAL_TIERS.map((row) => (
            <li
              key={row.minReferees}
              className="flex items-center justify-between rounded-md bg-surface-bright/60 px-3 py-2 text-sm"
            >
              <span className="text-text-secondary">
                {referralTierLabel(row)} invited
              </span>
              <span className="font-semibold text-text tabular-nums">
                {row.feePercent}%
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  );
}

/**
 * The step-card icons. `currentColor` throughout: the color is a token on the
 * wrapper, never a fill here, which keeps the no-hex-in-TSX invariant true of
 * an inline SVG.
 */
const STEP_ICON_CLASS = "size-14";

function ShareNodesIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 60 60"
      fill="currentColor"
      className={STEP_ICON_CLASS}
    >
      <path d="M50 45C50 42.2386 47.7614 40 45 40C42.2386 40 40 42.2386 40 45C40 47.7614 42.2386 50 45 50C47.7614 50 50 47.7614 50 45ZM20 30C20 27.2386 17.7614 25 15 25C12.2386 25 10 27.2386 10 30C10 32.7614 12.2386 35 15 35C17.7614 35 20 32.7614 20 30ZM50 15C50 12.2386 47.7614 10 45 10C42.2386 10 40 12.2386 40 15C40 17.7614 42.2386 20 45 20C47.7614 20 50 17.7614 50 15ZM55 15C55 20.5229 50.5229 25 45 25C41.99 25 39.2918 23.6692 37.4585 21.5649L24.7778 27.9053C24.9219 28.5809 25 29.2814 25 30C25 30.7178 24.9216 31.4173 24.7778 32.0923L37.4585 38.4326C39.2918 36.3292 41.9907 35 45 35C50.5229 35 55 39.4772 55 45C55 50.5229 50.5229 55 45 55C39.4772 55 35 50.5229 35 45C35 44.2815 35.0758 43.5808 35.2197 42.9053L22.5391 36.5649C20.7058 38.6685 18.0094 40 15 40C9.47715 40 5 35.5229 5 30C5 24.4772 9.47715 20 15 20C18.0087 20 20.7058 21.3299 22.5391 23.4326L35.2197 17.0923C35.0761 16.4175 35 15.7176 35 15C35 9.47715 39.4772 5 45 5C50.5229 5 55 9.47715 55 15Z" />
    </svg>
  );
}

function UsersIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 60 60"
      fill="currentColor"
      className={STEP_ICON_CLASS}
    >
      <path d="M42.4995 54C42.4995 52.7379 41.6347 51.1672 39.3208 49.7788C37.0567 48.4203 33.7664 47.501 29.9995 47.501C26.2334 47.5011 22.9447 48.4208 20.6807 49.7788C18.3667 51.1672 17.4995 52.7379 17.4995 54C17.4995 55.3807 16.3802 56.5 14.9995 56.5C13.619 56.4997 12.4995 55.3806 12.4995 54C12.4995 50.2916 14.9924 47.3607 18.1074 45.4917C21.272 43.5931 25.4826 42.5011 29.9995 42.501C34.5168 42.501 38.7293 43.5928 41.894 45.4917C45.0088 47.3607 47.4995 50.2918 47.4995 54C47.4995 55.3807 46.3802 56.5 44.9995 56.5C43.619 56.4997 42.4995 55.3806 42.4995 54ZM0.5 45.001C0.500049 42.2592 1.88494 39.913 3.84229 38.1528C5.7928 36.399 8.42948 35.102 11.3667 34.332C12.7021 33.9823 14.0684 34.7813 14.4185 36.1167C14.7681 37.4521 13.9692 38.8184 12.6338 39.1685C10.2737 39.7872 8.40952 40.7695 7.18457 41.8711C5.96655 42.9665 5.50005 44.0523 5.5 45.001C5.5 46.3817 4.38071 47.501 3 47.501C1.61929 47.501 0.5 46.3817 0.5 45.001ZM54.499 45.001C54.499 44.0522 54.0326 42.9665 52.8145 41.8711C51.5895 40.7696 49.7251 39.7871 47.3652 39.1685C46.0304 38.8181 45.2311 37.4518 45.5806 36.1167C45.9307 34.7811 47.2992 33.9819 48.6348 34.332C51.572 35.1021 54.2088 36.3989 56.1592 38.1528C58.1164 39.913 59.499 42.2593 59.499 45.001C59.499 46.3817 58.3797 47.501 56.999 47.501C55.6188 47.5004 54.499 46.3814 54.499 45.001ZM36.501 27.0005C36.501 23.4106 33.5894 20.499 29.9995 20.499C26.4099 20.4993 23.5005 23.4108 23.5005 27.0005C23.5008 30.59 26.41 33.4992 29.9995 33.4995C33.5892 33.4995 36.5007 30.5901 36.501 27.0005ZM6.50098 17.999C6.5015 11.6482 11.6491 6.5 18 6.5C20.9438 6.5 23.6355 7.61019 25.6685 9.42969C26.6963 10.3506 26.7843 11.9315 25.8638 12.96C24.9432 13.9884 23.3623 14.0753 22.3335 13.1553C21.1819 12.1245 19.6664 11.5 18 11.5C14.4105 11.5 11.5015 14.4096 11.501 17.999C11.501 19.9236 12.333 21.6515 13.6665 22.8452C14.6953 23.766 14.7826 25.3467 13.8618 26.3755C12.9409 27.4039 11.3602 27.4915 10.3315 26.5708C7.98331 24.4687 6.50098 21.4048 6.50098 17.999ZM48.5005 17.999C48.5 14.4096 45.5886 11.5 41.999 11.5C40.333 11.5002 38.8194 12.1247 37.668 13.1553C36.6394 14.0758 35.0586 13.988 34.1377 12.96C33.217 11.9312 33.3044 10.3505 34.333 9.42969C36.3657 7.61039 39.0556 6.50025 41.999 6.5C48.35 6.5 53.5 11.6482 53.5005 17.999C53.5005 21.405 52.016 24.4687 49.6675 26.5708C48.6387 27.4916 47.058 27.4043 46.1372 26.3755C45.2164 25.3467 45.3037 23.766 46.3325 22.8452C47.6663 21.6514 48.5005 19.9239 48.5005 17.999ZM41.501 27.0005C41.5007 33.3515 36.3506 38.4995 29.9995 38.4995C23.6486 38.4992 18.5008 33.3514 18.5005 27.0005C18.5005 20.6494 23.6485 15.4993 29.9995 15.499C36.3508 15.499 41.501 20.6492 41.501 27.0005Z" />
    </svg>
  );
}

function EarnFeesIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 60 60"
      fill="currentColor"
      className={STEP_ICON_CLASS}
    >
      <path d="M54.9152 15.8354C54.9151 14.9819 54.5861 14.1785 54.0238 13.5984C53.4645 13.0215 52.7236 12.7123 51.9681 12.712H8.03443C7.27834 12.712 6.53581 13.021 5.97616 13.5984C5.41398 14.1785 5.08487 14.9819 5.08483 15.8354V44.1645C5.08483 45.0178 5.41425 45.8214 5.97616 46.4015C6.53581 46.9789 7.27835 47.2879 8.03443 47.2879H51.9681C52.7238 47.2876 53.4645 46.9786 54.0238 46.4015C54.586 45.8214 54.9152 45.018 54.9152 44.1645V15.8354ZM60 44.1645C60 46.3163 59.1736 48.397 57.6761 49.942C56.1762 51.4893 54.1244 52.3724 51.9681 52.3727H8.03443C5.87804 52.3727 3.82643 51.4891 2.32641 49.942C0.828916 48.397 0 46.3163 0 44.1645V15.8354C3.63748e-05 13.6837 0.828948 11.6054 2.32641 10.0604C3.8265 8.51277 5.87768 7.6272 8.03443 7.6272H51.9681C54.1245 7.6275 56.1762 8.51289 57.6761 10.0604C59.1732 11.6053 60 13.6839 60 15.8354V44.1645Z" />
      <path d="M35.0855 30C35.0855 27.1917 32.809 24.9152 30.0007 24.9152C27.1924 24.9152 24.9159 27.1917 24.9159 30C24.9159 32.8083 27.1924 35.0848 30.0007 35.0848C32.809 35.0848 35.0855 32.8083 35.0855 30ZM40.1704 30C40.1704 35.6165 35.6173 40.1696 30.0007 40.1696C24.3842 40.1696 19.8311 35.6165 19.8311 30C19.8311 24.3834 24.3842 19.8303 30.0007 19.8303C35.6173 19.8303 40.1704 24.3834 40.1704 30Z" />
      <path d="M43.9336 49.8303C43.9339 46.1761 45.3393 42.6553 47.8664 40.048C50.3961 37.4381 53.8448 35.9565 57.4576 35.9563C58.8615 35.9563 59.9996 37.0949 60 38.4987C60 39.9028 58.8617 41.0411 57.4576 41.0411C55.2454 41.0414 53.1079 41.9488 51.5187 43.5885C49.9267 45.2309 49.0187 47.4743 49.0185 49.8303C49.0185 51.2342 47.8799 52.3723 46.476 52.3727C45.0719 52.3727 43.9336 51.2344 43.9336 49.8303ZM10.984 10.1696C10.984 8.76548 12.1223 7.6272 13.5264 7.6272C14.9302 7.62763 16.0689 8.76574 16.0689 10.1696C16.0689 13.8241 14.6609 17.3443 12.1336 19.952C9.60362 22.562 6.15555 24.0436 2.54241 24.0436C1.13828 24.0436 0 22.9054 0 21.5012C0.000153301 20.0972 1.13837 18.9588 2.54241 18.9588C4.75492 18.9588 6.89431 18.0538 8.48382 16.4139C10.076 14.7712 10.984 12.5259 10.984 10.1696Z" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-7"
    >
      <rect x="4" y="10" width="16" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16v-5" />
      <path d="M12 8h.01" />
    </svg>
  );
}

/**
 * The gate for viewers without the badge, and one of the surfaces that sell
 * PRO. Once the purchase mines and the indexer flips `claimed_badge`, the
 * queries `useBuyPro` invalidates re-run `canSeeReferrals` and this card gives
 * way to the dashboard on its own.
 *
 * The price stays inside `BuyProModal`, where it is read from the contract:
 * that is the only number ever charged.
 */
function UnlockCard() {
  const [buyOpen, setBuyOpen] = useState(false);

  // Sibling, not child: Card's backdrop filter is the containing block for the
  // modal's `fixed` layer, which would render it inside the card.
  return (
    <>
      <Card
        padding="lg"
        className="flex flex-col items-center gap-5 text-center"
      >
        <span
          aria-hidden="true"
          className="flex size-14 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent"
        >
          <LockIcon />
        </span>
        <div className="flex flex-col gap-2">
          <Title as="h2" level="section">
            Unlock invites with the PRO badge
          </Title>
          <p className="mx-auto max-w-[520px] text-base text-text-secondary">
            Unlock your personal referral code by holding the PRO badge. A PRO
            badge you buy is permanent. A PRO badge you earn with a streak lasts
            as long as the streak does.
          </p>
          <p className="mx-auto max-w-[520px] text-sm text-text-secondary">
            Every player also has a free invite code.{" "}
            <Link to="/reward-hub" className="font-semibold text-accent">
              Find it in the Reward Hub
            </Link>
            .
          </p>
        </div>
        <Button variant="primary" size="md" onClick={() => setBuyOpen(true)}>
          Become PRO
        </Button>
      </Card>

      <BuyProModal open={buyOpen} onClose={() => setBuyOpen(false)} />
    </>
  );
}

/**
 * The invite code and the share link, each paired with the actions that operate
 * on it.
 *
 * Only a viewer who cleared `canSeeReferrals` renders this, so there is no
 * locked variant.
 */
function CodeAndLinkCard({ code }: { code: string | null }) {
  const { toast } = useToast();
  const link = code ? referralShareLink(code, window.location.origin) : null;

  const copy = async (value: string, what: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast({ message: `${what} copied.` });
    } catch {
      toast({
        message: `Couldn't copy — long-press the ${what.toLowerCase()} instead.`,
      });
    }
  };

  const share = async () => {
    if (!link || !code) return;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: "Join me on League.fun",
          text: `Join me on league.fun — fantasy sports meets crypto. Use the code ${code}`,
          url: link,
        });
        return;
      } catch {
        // Cancelled or unsupported mid-flight; fall through to copy.
      }
    }
    await copy(link, "Link");
  };

  return (
    <Card padding="md">
      {/*
        The field sits ABOVE its actions on a phone and beside them from `sm`.
        Sharing one line, the link input took whatever the buttons left it —
        measured at 320px that was 30px, showing "http", which is neither
        readable nor selectable. The value is the point of this card, so it
        gets the full width and the buttons take the row underneath.
      */}
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Input
              label="Your referral code"
              value={code ?? ""}
              readOnly
              disabled={!code}
              onFocus={(event) => event.target.select()}
            />
          </div>
          <Button
            size="md"
            disabled={!code}
            onClick={() => code && void copy(code, "Code")}
          >
            Copy
          </Button>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Input
              label="Your referral link"
              value={link ?? ""}
              readOnly
              disabled={!link}
              onFocus={(event) => event.target.select()}
            />
          </div>
          {/* Equal halves of the row on a phone; content-sized from `sm`. */}
          <div className="flex gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
            <Button
              variant="ghost"
              size="md"
              disabled={!link}
              onClick={() => void share()}
            >
              Share
            </Button>
            <Button
              size="md"
              disabled={!link}
              onClick={() => link && void copy(link, "Link")}
            >
              Copy
            </Button>
          </div>
        </div>
      </div>
      {!code ? (
        <p className="mt-3 text-xs text-text-muted">
          Your referral code is being issued — check back shortly.
        </p>
      ) : null}
    </Card>
  );
}

function ReferralDashboard({ status }: { status: ReferralStatus }) {
  const { linkedExternalWallets, host } = useAuth();

  const referees = useQuery(refereesQuery(apiClient, true));
  const [search, setSearch] = useState("");

  // The chain is the authority on what is claimable; the API mirrors it.
  const { wallets: referrers, noteFor } = useClaimWallets();
  const chainClaimable = useQuery(
    walletReferralClaimablesQuery(
      publicClient,
      {
        gatewayAddress: gatewayAddress ?? ZERO_ADDRESS,
        referrers,
      },
      chainConfigured && referrers.length > 0,
    ),
  );
  const claimable = chainClaimable.isError
    ? null
    : (chainClaimable.data?.total ?? null);
  const externalFor = (address: `0x${string}`) =>
    linkedExternalWalletFor(linkedExternalWallets, address);

  const tier = currentReferralTier(status.referees_count);
  // Base's balance is the Gateway's; each Solana chain's is its program's.
  // A page the URL fixes to one chain shows that chain's balance only.
  const scope = useChainScope();
  const showBase = scope.fixed === null || scope.fixed.key === baseChainKey;
  const solanaBalances = (status.chains ?? []).filter(
    (entry) =>
      host.kind === "web" &&
      (scope.fixed === null || scope.fixed.key === entry.chain) &&
      parseAtomicOr0(entry.claimable) > 0n,
  );
  // A box that runs Solana shows its claim cards instead. While `/chains`
  // loads, neither shows.
  const noSolana =
    scope.chains !== undefined &&
    !scope.chains.some((chain) => chain.encoding === "solana");

  return (
    <>
      <CodeAndLinkCard code={status.referral_code} />

      {/* Two headers rather than one flat four-stat row, so the claim button
          sits beside the figure it acts on. */}
      <Card title="Referrals details" padding="sm">
        <div className="grid grid-cols-2 gap-2">
          <Stat
            label="Friends referred"
            value={String(status.referees_count)}
          />
          <Stat
            label="Current cut"
            value={formatBps(status.current_split_bps)}
          />
        </div>
      </Card>

      {showBase ? (
        <>
          <EarningsCard
            status={status}
            claimable={claimable}
            pending={
              chainConfigured &&
              referrers.length > 0 &&
              chainClaimable.isPending
            }
            rpcError={chainClaimable.isError}
            noWallet={referrers.length === 0}
            onRetry={() => void chainClaimable.refetch()}
            chain={scope.multi ? baseChainKey : null}
          />
          {referrers.map((wallet) => {
            const external = externalFor(wallet);
            return (
              <ReferralWalletClaim
                key={wallet}
                wallet={wallet}
                amount={
                  chainClaimable.isError
                    ? 0n
                    : (chainClaimable.data?.perWallet.find(
                        (share) =>
                          share.player.toLowerCase() === wallet.toLowerCase(),
                      )?.amount ?? 0n)
                }
                external={external !== undefined}
                connected={external?.connected ?? true}
                readOnlyNote={noteFor(wallet)}
              />
            );
          })}
        </>
      ) : null}
      {solanaBalances.map((entry) => (
        <ChainEarningsCard
          key={`${entry.chain}|${entry.wallet}`}
          status={status}
          entry={entry}
        />
      ))}
      {noSolana ? <SolanaClaimRow what="Referral earnings" /> : null}

      <Card title="Fee tiers" padding="sm">
        <ul className="flex flex-col gap-1">
          {REFERRAL_TIERS.map((row) => {
            const current = row === tier;
            return (
              <li
                key={row.minReferees}
                className={cx(
                  "flex items-center justify-between rounded-md px-3 py-2 text-sm",
                  current ? "bg-accent-soft" : "bg-transparent",
                )}
              >
                <span
                  className={
                    current ? "font-semibold text-text" : "text-text-secondary"
                  }
                >
                  {referralTierLabel(row)} invited
                  {current ? " · you are here" : ""}
                </span>
                <span
                  className={cx(
                    "tabular-nums",
                    current ? "font-semibold text-accent" : "text-text-muted",
                  )}
                >
                  {row.feePercent}%
                </span>
              </li>
            );
          })}
        </ul>
      </Card>

      <Card title="Your referred friends" padding="sm">
        <div className="flex flex-col gap-3">
          <Input
            label="Search referred friends"
            hideLabel
            type="search"
            placeholder="Search by username"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <RefereeList query={referees} search={search} />
        </div>
      </Card>
    </>
  );
}

function Stat({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: string;
  accent?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-md bg-surface-bright/60 px-3 py-2.5">
      {/* Neither line truncates. At 320px these sit two to a row, where
          "Available to claim" clipped to "AVAILABLE TO C…" and the figure
          beside it to "40.00 U…" — and a clipped money figure hides the
          number the tile exists to show (the same rule `DataStat` states). */}
      <span className="text-xs font-medium uppercase tracking-wide text-text-muted">
        {label}
      </span>
      <span
        className={cx(
          "min-w-0 font-display text-lg font-bold tabular-nums [overflow-wrap:anywhere]",
          accent ? "text-accent" : "text-text",
        )}
      >
        {value}
      </span>
    </div>
  );
}

const CLAIM_STEP_LABEL: Record<string, string> = {
  preflight: "Checking the contract…",
  verify: "Verifying on-chain…",
};

/** The referral balance on one Solana chain, claimed from its program. */
function ChainEarningsCard({
  status,
  entry,
}: {
  status: ReferralStatus;
  entry: ReferralChainBalance;
}) {
  const claim = useSolanaReferralClaim(entry);
  return (
    <EarningsCard
      status={status}
      claimable={parseAtomicOr0(entry.claimable)}
      claim={claim}
      chain={entry.chain}
      baseLedger={false}
    />
  );
}

function EarningsCard({
  status,
  claimable,
  claim,
  pending = false,
  rpcError = false,
  noWallet = false,
  onRetry,
  chain = null,
  baseLedger = true,
}: {
  status: ReferralStatus;
  claimable: bigint | null;
  claim?: UseClaim;
  pending?: boolean;
  rpcError?: boolean;
  noWallet?: boolean;
  onRetry?: () => void;
  /** Badged when the page shows balances on several chains. */
  chain?: string | null;
  /**
   * The Gateway's card: the account's totals and last claim are Base
   * figures, and its button needs this build's Base addresses.
   */
  baseLedger?: boolean;
}) {
  if (claim?.result) {
    const txUrl = claim.result.hash
      ? explorerTxUrl(claim.result.hash, claim.result.chain)
      : null;
    return (
      <Card title="Your rewards" padding="sm">
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone="success">Claimed</Badge>
          <p className="min-w-0 flex-1 text-sm text-text-secondary">
            <span className="font-semibold text-accent tabular-nums">
              {formatUsdcAmount(claim.result.amount)}
            </span>{" "}
            in referral earnings is on its way to your wallet.
          </p>
          {txUrl ? (
            <a
              href={txUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs text-accent underline underline-offset-2"
            >
              View transaction
            </a>
          ) : null}
        </div>
      </Card>
    );
  }

  const lastClaimUrl = status.last_claim_tx_hash
    ? explorerTxUrl(status.last_claim_tx_hash)
    : null;

  return (
    <Card title="Your rewards" padding="sm">
      {chain ? (
        <div className="mb-2">
          <ChainBadge chain={chain} />
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        {baseLedger ? (
          <Stat
            label="Total earned"
            value={formatUsdcAmount(parseAtomicOr0(status.claimed_amount))}
          />
        ) : null}
        <Stat
          label="Available to claim"
          value={
            claimable !== null
              ? formatUsdcAmount(claimable)
              : pending
                ? "Checking…"
                : "Unavailable"
          }
          accent={claimable !== null && claimable > 0n}
        />
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 text-xs text-text-muted">
          {baseLedger && status.last_claim_at ? (
            <>
              Last claimed {formatDate(status.last_claim_at)}
              {lastClaimUrl ? (
                <>
                  {" · "}
                  <a
                    href={lastClaimUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-accent underline underline-offset-2"
                  >
                    tx
                  </a>
                </>
              ) : null}
            </>
          ) : (
            "Earnings accrue on-chain as your invitees pay entries."
          )}
        </p>
        <EarningsAction
          claim={claim}
          claimable={claimable}
          baseLedger={baseLedger}
          rpcError={rpcError}
          noWallet={noWallet}
          onRetry={onRetry}
        />
      </div>
      {claimable === null && parseAtomicOr0(status.pending_amount) > 0n ? (
        <p className="mt-2 text-xs text-text-muted">
          The account record estimates{" "}
          {formatUsdcAmount(parseAtomicOr0(status.pending_amount))} pending.
          Check the contract before claiming.
        </p>
      ) : null}
    </Card>
  );
}

/** The available action for one referral ledger. */
function EarningsAction({
  claim,
  claimable,
  baseLedger,
  rpcError,
  noWallet,
  onRetry,
}: {
  claim?: UseClaim;
  claimable: bigint | null;
  baseLedger: boolean;
  rpcError: boolean;
  noWallet: boolean;
  onRetry?: () => void;
}) {
  if (!baseLedger && claim) {
    return (
      <div className="flex flex-col gap-2">
        <Button
          onClick={() => void claim.run()}
          loading={claim.busy}
          disabled={claimable === null || claimable <= 0n}
        >
          {claim.busy ? "Claiming…" : "Claim"}
        </Button>
        {/* A Solana claim's failure, or "still confirming" from another
            surface, needs saying here, or the button reads as dead. */}
        {claim.error ? (
          <ClaimErrorNotice
            error={claim.error}
            onRetry={() => void claim.run()}
            onDismiss={claim.reset}
          />
        ) : null}
      </div>
    );
  }
  if (rpcError && onRetry) {
    return (
      <Button size="sm" variant="ghost" onClick={onRetry}>
        Retry on-chain check
      </Button>
    );
  }
  if (noWallet) {
    return (
      <p className="text-xs text-text-muted">
        Connect the wallet linked to your account to check earnings.
        Farcaster-only accounts claim in the mini app.
      </p>
    );
  }
  if (baseLedger && !chainConfigured) {
    return (
      <p className="text-xs text-text-muted">
        On-chain addresses aren't configured in this build.
      </p>
    );
  }
  return null;
}

function ReferralWalletClaim({
  wallet,
  amount,
  external,
  connected,
  readOnlyNote,
}: {
  wallet: `0x${string}`;
  amount: bigint;
  external: boolean;
  connected: boolean;
  /** Set when this surface cannot sign for the wallet: the card says where. */
  readOnlyNote: string | null;
}) {
  const claim = useClaim("referral", wallet);
  const label = shortenHex(wallet, 6, 4);
  if (claim.result) {
    return (
      <Card padding="sm">
        <Badge tone="success">Claimed</Badge>
        <p className="mt-2 text-sm text-text-secondary">
          {formatUsdcAmount(claim.result.amount)} is on its way to {label}.
        </p>
      </Card>
    );
  }
  if (amount <= 0n && !claim.error) return null;
  return (
    <Card padding="sm">
      <p className="flex items-center gap-1.5 text-xs text-text-muted uppercase tracking-wide">
        Claim from <ChainLogo network="base" /> {label}
      </p>
      <p className="font-display text-2xl font-bold text-accent tabular-nums">
        {formatUsdcAmount(amount)}
      </p>
      <NetworkFeeNote signer={claim.signer} />
      {readOnlyNote ? (
        <p className="mt-2 text-xs text-text-muted">{readOnlyNote}</p>
      ) : external && !connected ? (
        <p className="mt-2 text-xs text-text-muted">
          Unlock or reconnect {label} in your wallet extension, then reload.
          Claiming must use that address.
        </p>
      ) : (
        <div className="mt-3">
          <Button
            onClick={() => void claim.run()}
            loading={claim.busy}
            disabled={amount <= 0n}
          >
            {claim.busy ? "Claiming…" : "Claim"}
          </Button>
        </div>
      )}
      {claim.busy && claim.step ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-text-muted">
          <Spinner size="sm" />{" "}
          {claim.step === "send"
            ? sendStepLabel(claim.signer)
            : (CLAIM_STEP_LABEL[claim.step] ?? "Working…")}
        </p>
      ) : null}
      {claim.error ? (
        <ClaimErrorNotice
          error={claim.error}
          onRetry={() => void claim.run()}
          onDismiss={claim.reset}
        />
      ) : null}
    </Card>
  );
}

type RefereesQueryLike = {
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  data: Referee[] | undefined;
  refetch: () => unknown;
};

function RefereeList({
  query,
  search,
}: {
  query: RefereesQueryLike;
  search: string;
}) {
  if (query.isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1].map((index) => (
          <Skeleton key={index} className="h-12" shape="md" />
        ))}
      </div>
    );
  }
  if (query.isError) {
    return (
      <ErrorState
        message={`Couldn't load your friends: ${query.error?.message ?? "unknown error"}`}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const needle = search.trim().toLowerCase();
  const visible = (query.data ?? []).filter((referee) =>
    referee.username.toLowerCase().includes(needle),
  );

  if (visible.length === 0) {
    return (
      <EmptyState
        title={
          needle ? "No friends match your search" : "No referred friends yet"
        }
        description={
          needle
            ? "Try another username."
            : "Share your link — every signup lands here."
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-1">
      {/* Column header. It mirrors ListRow's own layout — same padding, gap,
          leading spacer and trailing widths — so each label lands directly
          above its values. Hidden below sm, where each row labels its own
          figures. */}
      <div className="hidden items-center gap-3 px-3 py-1 text-xs font-medium text-text-muted uppercase tracking-wide sm:flex">
        <span className="w-8 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">Username</span>
        <div className="flex shrink-0 items-center gap-3 text-right sm:gap-4">
          <span className="w-20">Leagues</span>
          <span className="w-24">XP</span>
          <span className="w-28">Volume</span>
        </div>
      </div>
      <ul className="flex flex-col gap-1">
        {visible.map((referee) => (
          <li key={referee.privy_user_id}>
            <ListRow
              leading={
                <Avatar
                  pfpIndex={referee.pfp_index}
                  imageUrl={resolvePlayerMascotUrl(referee.pfp_index)}
                  username={referee.username}
                  size="sm"
                />
              }
              title={referee.username}
              /*
                On a phone the leagues-and-XP line moves UNDER the name
                instead of competing with it for the row's width: beside a
                three-column trailing block the username was squeezed to
                nothing at 320px, which is the one thing a friends list has
                to show. From `sm` the columns return and the subtitle is the
                invite date the header expects.
              */
              subtitle={
                <>
                  <span className="sm:hidden">
                    {referee.leagues_played} leagues · {formatXp(referee.xp)} XP
                  </span>
                  <span className="hidden sm:inline">
                    Invited {formatDate(referee.created_at)}
                  </span>
                </>
              }
              trailing={
                <div className="flex items-center gap-3 text-right text-xs tabular-nums text-text-secondary sm:gap-4">
                  <span className="hidden w-20 sm:inline">
                    {referee.leagues_played}
                  </span>
                  <span className="hidden w-24 sm:inline">
                    {formatXp(referee.xp)} XP
                  </span>
                  <span className="w-28 font-semibold text-text max-sm:w-auto">
                    {formatUsdcAmount(atomicFromCents(referee.total_volume))}
                  </span>
                </div>
              }
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
