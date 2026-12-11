import {
  ApiError,
  type ApiErrorCode,
  claimQuestMutation,
  EARLIER_XP_LABEL,
  formatDate,
  formatXpDown,
  formatXpReward,
  INVITE_EMPTY_COPY,
  inviteCopy,
  inviteShareLink,
  inviteStatusLabel,
  inviteStatusTone,
  type PaidLeagueBar,
  PRO_CODE_PITCH,
  type ProCodeRedeemed,
  paidLeagueBar,
  type Quest,
  type QuestControls,
  questAction,
  questClaimedMessage,
  questClaimMessage,
  questControls,
  questOpenKey,
  questStateLabel,
  questSummary,
  type RewardHub,
  type RewardHubInvite,
  rewardHubQuery,
  selfQuery,
  XP_PAUSED_COPY,
  type XPHistoryRow,
  xpHistoryEntry,
  xpHistoryInfiniteQuery,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  buttonClasses,
  CheckIcon,
  cx,
  EmptyState,
  ErrorState,
  glassSurface,
  Input,
  Progress,
  SectionHeader,
  Skeleton,
  Title,
  useToast,
} from "@leaguefun/ui";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import {
  BoltIcon,
  ChatIcon,
  ClockIcon,
  FriendsIcon,
  RepostIcon,
  TargetIcon,
  TrophyIcon,
  UserIcon,
  XIcon,
} from "../components/icons";
import { ProCodeSuccess } from "../components/ProCodeSuccess";
import { RedeemProCodeForm } from "../components/RedeemProCodeForm";
import { SignInCta } from "../components/SignInCta";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";

/**
 * The Reward Hub: the XP balance, the bar to the free-league XP, the
 * paid-league bar, the quests, the invite list and the XP history
 * (docs/DECISIONS.md, 2026-11-20, row 19). The API decides each quest's state; core decides the
 * controls and the copy. The look follows the CCG mockups
 * (docs/DECISIONS.md, 2026-11-23).
 */
export function RewardHubPage() {
  const { isAuthenticated } = useAuth();
  const hub = useQuery(rewardHubQuery(apiClient, isAuthenticated));
  // The posts the player opened on this visit (`questOpenKey`). The header
  // counts and the quest cards both read it.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());

  if (!isAuthenticated) {
    return (
      <div className="flex flex-col gap-6">
        <HubHero>
          <SignedOutPitch />
        </HubHero>
      </div>
    );
  }
  if (hub.isPending) {
    return (
      <div className="flex flex-col gap-6" aria-busy="true">
        <HubHero>
          <Skeleton className="h-24" shape="md" />
        </HubHero>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-16" shape="md" />
          <Skeleton className="h-16" shape="md" />
          <Skeleton className="h-16" shape="md" />
        </div>
      </div>
    );
  }
  if (hub.isError) {
    return (
      <div className="flex flex-col gap-6">
        <HubHero />
        <ErrorState
          message={`Couldn't load the Reward Hub: ${hub.error.message}`}
          onRetry={() => void hub.refetch()}
        />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <HubHero aside={<HubStats hub={hub.data} opened={opened} />}>
        <XpSummary hub={hub.data} />
      </HubHero>
      {/* From `lg` the invite panel and the history sit beside the quests. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <Quests
          hub={hub.data}
          opened={opened}
          onOpen={(key) => setOpened((prev) => new Set(prev).add(key))}
        />
        <div className="flex min-w-0 flex-col gap-6">
          <Invites invite={hub.data.invite} />
          <RedeemProCode />
          <XpHistory />
        </div>
      </div>
    </div>
  );
}

/** A dark pane inside the hero: it holds text over the art. */
const HERO_PANE =
  "rounded-lg border border-line bg-bg-deep/45 shadow-glass-liquid backdrop-blur-glass backdrop-saturate-(--lf-glass-saturate)";

/** The page's hero: the title over the landing page's art. */
function HubHero({
  aside,
  children,
}: {
  /** Sits at the right of the title from `lg`. */
  aside?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="relative overflow-hidden rounded-xl border border-line-strong bg-surface shadow-hero">
      <img
        src="/landing/hero.webp"
        alt=""
        aria-hidden="true"
        decoding="async"
        className="absolute inset-0 size-full object-cover"
      />
      {/* Two scrims: one holds the copy on the left, one the panes at the
          bottom. A single flat wash heavy enough for both dulls the art. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-linear-to-r from-bg-deep/85 via-bg-deep/40 to-transparent"
      />
      <div
        aria-hidden="true"
        className="absolute inset-x-0 bottom-0 h-2/3 bg-linear-to-t from-bg-deep/80 to-transparent"
      />
      <div className="relative flex flex-col gap-4 p-4 sm:p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <Title as="h1" level="page" align="start">
              Reward Hub
            </Title>
            <p className="mt-1 text-sm text-text-secondary sm:text-base">
              Complete quests and paid leagues to get XP.
            </p>
          </div>
          {aside}
        </div>
        {children}
      </div>
    </header>
  );
}

const PITCH_POINTS = [
  {
    title: "Quests",
    text: "Follow, join and win. Each quest pays XP.",
    Icon: TargetIcon,
  },
  {
    title: "Paid leagues",
    text: "Each public paid league you finish fills your XP bar.",
    Icon: TrophyIcon,
  },
  {
    title: "Invites",
    text: "Invite a friend. You both get XP.",
    Icon: FriendsIcon,
  },
] as const;

function SignedOutPitch() {
  return (
    <>
      <div className="flex max-w-xl flex-col items-start gap-2">
        <Title as="h2" level="panel">
          Sign in to get XP
        </Title>
        <p className="text-sm text-text-secondary sm:text-base">
          Quests and paid leagues give XP, which ranks you on the leaderboard.
        </p>
        <SignInCta variant="primary" size="lg">
          Sign in
        </SignInCta>
      </div>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {PITCH_POINTS.map(({ title, text, Icon }) => (
          <li key={title} className={cx(HERO_PANE, "flex gap-3 p-3")}>
            <span
              aria-hidden="true"
              className="flex size-9 shrink-0 items-center justify-center rounded-xs bg-violet text-text shadow-glow"
            >
              <Icon />
            </span>
            <div className="min-w-0">
              <p className="font-display text-sm font-semibold uppercase text-text">
                {title}
              </p>
              <p className="mt-1 text-sm text-text-secondary">{text}</p>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function HubStats({
  hub,
  opened,
}: {
  hub: RewardHub;
  opened: ReadonlySet<string>;
}) {
  const quests = questSummary(hub, opened);
  return (
    <dl
      className={cx(
        HERO_PANE,
        "grid shrink-0 grid-cols-3 divide-x divide-line",
      )}
    >
      <HeroStat label="Quests done" value={`${quests.done}/${quests.total}`} />
      <HeroStat label="To claim" value={quests.ready} accent />
      <HeroStat label="Invited" value={hub.invite.friends_count} />
    </dl>
  );
}

function XpSummary({ hub }: { hub: RewardHub }) {
  const bar = paidLeagueBar(hub.bar, hub.banned);

  return (
    <>
      {hub.banned ? (
        <p
          role="status"
          className="rounded-md bg-warn/15 p-3 text-sm text-warn"
        >
          {XP_PAUSED_COPY}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-[auto_1fr]">
        <div
          className={cx(
            HERO_PANE,
            "flex flex-col justify-center px-4 py-3 md:pr-8",
          )}
        >
          <p className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
            Your XP
          </p>
          {/* The key replays the pop when a claim changes the balance. */}
          <p
            key={hub.xp}
            data-testid="reward-hub-xp"
            className="origin-left animate-(--lf-anim-pop) font-display text-4xl font-bold leading-tight tabular-nums text-accent [text-shadow:var(--lf-text-glow-accent)] sm:text-5xl"
          >
            {formatXpDown(hub.xp)}
          </p>
        </div>
        <div
          className={cx(HERO_PANE, "flex flex-col justify-center px-4 py-3")}
        >
          <PaidLeagueSteps bar={bar} />
        </div>
      </div>
    </>
  );
}

function HeroStat({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: string | number;
  accent?: boolean;
}) {
  return (
    <div className="min-w-0 px-3 py-2.5 sm:px-5">
      <dt className="whitespace-nowrap text-xs text-text-secondary sm:text-sm">
        {label}
      </dt>
      <dd
        className={cx(
          "whitespace-nowrap font-display text-lg font-bold tabular-nums sm:text-xl",
          accent && value !== 0
            ? "text-accent [text-shadow:var(--lf-text-glow-accent)]"
            : "text-text",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

/** A step per league only while the steps stay readable. */
const MAX_STEPS = 10;

/** The paid-league bar: one step per league of the current block. */
function PaidLeagueSteps({ bar }: { bar: PaidLeagueBar }) {
  if (bar.per > MAX_STEPS) {
    return (
      <Progress
        value={bar.done}
        max={bar.per}
        tone="brand"
        label={bar.name}
        caption={bar.label}
      />
    );
  }
  const steps = Array.from({ length: bar.per }, (_, index) => index + 1);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-text-secondary">{bar.label}</p>
      <div
        role="progressbar"
        aria-label={bar.name}
        aria-valuenow={bar.done}
        aria-valuemin={0}
        aria-valuemax={bar.per}
        className="flex gap-1.5"
      >
        {steps.map((step) => (
          <span
            key={step}
            className={cx(
              "h-3 flex-1 rounded-full transition-[background-color,box-shadow] duration-500",
              step <= bar.done ? "bg-violet shadow-glow" : "bg-surface-bright",
            )}
          />
        ))}
      </div>
    </div>
  );
}

function refusalCode(error: Error | null): ApiErrorCode | null {
  return error instanceof ApiError ? error.code : null;
}

// A fixed ladder: Tailwind reads classes from the source, so a computed
// delay compiles to no CSS.
const RISE_DELAYS = [
  "",
  "[animation-delay:40ms]",
  "[animation-delay:80ms]",
  "[animation-delay:120ms]",
  "[animation-delay:160ms]",
  "[animation-delay:200ms]",
] as const;

function riseDelay(index: number): string {
  return RISE_DELAYS[Math.min(index, RISE_DELAYS.length - 1)] ?? "";
}

function Quests({
  hub,
  opened,
  onOpen,
}: {
  hub: RewardHub;
  opened: ReadonlySet<string>;
  onOpen: (key: string) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const claim = useMutation(claimQuestMutation(apiClient, queryClient));

  if (hub.quests.length === 0) {
    return (
      <EmptyState
        title="No quests right now"
        description="New quests appear here."
      />
    );
  }

  const summary = questSummary(hub, opened);

  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Quests">
      <SectionHeader
        title="Quests"
        icon={<TargetIcon />}
        chip={summary.ready > 0 ? `${summary.ready} to claim` : undefined}
        subtitle={`${summary.done} of ${summary.total} done`}
      />
      <ul className="flex flex-col gap-2">
        {hub.quests.map((quest, index) => {
          const mine = claim.variables?.id === quest.id;
          return (
            <QuestCard
              key={quest.id}
              quest={quest}
              banned={hub.banned}
              className={riseDelay(index)}
              claiming={claim.isPending && mine}
              anyPending={claim.isPending}
              refusal={
                claim.isError && mine && quest.state !== "completed"
                  ? claim.error
                  : null
              }
              opened={opened}
              onOpen={() => onOpen(questOpenKey(quest))}
              onClaim={() =>
                claim.mutate(
                  { id: quest.id, postId: quest.post_id },
                  {
                    onSuccess: (paid) =>
                      toast({ message: questClaimedMessage(paid.xp) }),
                  },
                )
              }
            />
          );
        })}
      </ul>
    </section>
  );
}

type IconComponent = (props: { className?: string }) => ReactNode;

const QUEST_ICONS: Record<string, IconComponent> = {
  x_follow: XIcon,
  repost: RepostIcon,
  discord_join: ChatIcon,
  profile: UserIcon,
  win_ladder: TrophyIcon,
  finish_first: TrophyIcon,
  win_streak: BoltIcon,
};

// No shadow here: each tone sets one, and two shadow utilities on one
// element resolve by stylesheet order.
const QUEST_PANE =
  "bg-glass-liquid-card-deep backdrop-blur-glass backdrop-saturate-(--lf-glass-saturate)";

const QUEST_TONES = {
  /** A claim pays now: the row carries the accent. */
  ready: {
    card: "border-accent/60 shadow-live",
    tile: "bg-accent text-text-inverse shadow-tile",
  },
  done: {
    card: "border-line shadow-glass-liquid",
    tile: "bg-accent-soft text-accent",
  },
  open: {
    card: "border-line shadow-glass-liquid hover:border-accent/40",
    tile: "bg-violet-soft text-text",
  },
} as const;

function QuestCard({
  quest,
  banned,
  className,
  claiming,
  anyPending,
  refusal,
  opened,
  onOpen,
  onClaim,
}: {
  quest: Quest;
  banned: boolean;
  className?: string;
  claiming: boolean;
  anyPending: boolean;
  refusal: Error | null;
  opened: ReadonlySet<string>;
  onOpen: () => void;
  onClaim: () => void;
}) {
  const { x, discord } = useAuth();
  const code = refusalCode(refusal);
  const action = questAction(quest, banned, opened);
  const controls = questControls(
    quest,
    action,
    { x: x ? x.linked : null, discord: discord ? discord.linked : null },
    code,
  );
  const state = questStateLabel(quest, banned, opened);
  const done = quest.state === "completed";
  const ready = action.kind === "claim";
  const tone = QUEST_TONES[done ? "done" : ready ? "ready" : "open"];
  const Icon = QUEST_ICONS[quest.kind] ?? TargetIcon;
  const account =
    controls.link === "x" ? x : controls.link === "discord" ? discord : null;
  // The draft page's X link: a second tab, so this page stays in place.
  const linkAccount =
    (controls.link === "x" ? x?.linkInNewTab : account?.link) ?? null;

  return (
    // One row per quest, laid out by the row's own width, not the viewport's:
    // the list is one column on a tablet and shares the page from `lg`.
    // Wide, the controls sit beside the text. Narrow, they go under it. The
    // XP is the last column either way, so it reads as one column down the
    // list whatever controls a row has.
    <li
      data-testid={`quest-${quest.id}`}
      className={cx(
        "@container animate-(--lf-anim-rise-in) rounded-lg border p-3 sm:px-4",
        "transition-[border-color,box-shadow] duration-300",
        QUEST_PANE,
        tone.card,
        className,
      )}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5 @2xl:grid-cols-[auto_minmax(0,1fr)_auto_auto] @2xl:gap-x-4">
        <span
          aria-hidden="true"
          className={cx(
            "flex size-10 shrink-0 items-center justify-center self-start rounded-md",
            tone.tile,
          )}
        >
          {done ? <CheckIcon /> : <Icon className="size-5" />}
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-semibold text-text sm:text-base">
            {quest.title}
          </h3>
          {quest.description ? (
            <p className="text-xs text-text-muted sm:text-sm">
              {quest.description}
            </p>
          ) : null}
          {state ? (
            <QuestState done={done} ready={ready}>
              {state}
            </QuestState>
          ) : null}
          {action.kind === "progress" && action.target > 1 ? (
            <Progress
              value={action.progress}
              max={action.target}
              label={`Progress of ${quest.title}`}
            />
          ) : null}
        </div>
        {/* A banned player earns no new XP, so only a paid quest shows one. */}
        {quest.xp > 0 && (done || !banned) ? (
          <span
            className={cx(
              // One width, so the amounts line up under each other.
              "inline-flex min-w-20 items-center justify-center self-start whitespace-nowrap rounded-full px-2.5 py-1 font-display text-xs font-bold tabular-nums",
              "@2xl:col-start-4 @2xl:row-start-1 @2xl:self-center",
              done ? "bg-text/5 text-text-muted" : "bg-accent-soft text-accent",
            )}
          >
            +{formatXpReward(quest.xp)} XP
          </span>
        ) : null}
        <QuestButtons
          className="col-span-full sm:col-span-2 sm:col-start-2 @2xl:col-span-1 @2xl:col-start-3 @2xl:row-start-1 @2xl:justify-end"
          controls={controls}
          linkAccount={linkAccount}
          claiming={claiming}
          anyPending={anyPending}
          onOpen={onOpen}
          onClaim={onClaim}
        />
        <QuestLinkNotes
          link={controls.link}
          canLink={linkAccount !== null}
          error={account?.error ?? null}
        />
        {refusal ? (
          <p role="alert" className="col-span-full text-sm text-danger">
            {questClaimMessage(code)}
          </p>
        ) : null}
      </div>
    </li>
  );
}

function QuestState({
  done,
  ready,
  children,
}: {
  done: boolean;
  ready: boolean;
  children: string;
}) {
  if (done || ready) {
    return (
      <Badge
        tone={done ? "success" : "accent"}
        dot={ready}
        className="self-start"
      >
        {children}
      </Badge>
    );
  }
  return (
    <p className="text-xs font-semibold text-text-secondary">{children}</p>
  );
}

function QuestButtons({
  className,
  controls,
  linkAccount,
  claiming,
  anyPending,
  onOpen,
  onClaim,
}: {
  /** The controls' cell in the quest row's grid. */
  className?: string;
  controls: QuestControls;
  /** Starts the account link, or null where this build cannot link. */
  linkAccount: (() => void) | null;
  claiming: boolean;
  anyPending: boolean;
  onOpen: () => void;
  onClaim: () => void;
}) {
  if (!controls.link && !controls.open && !controls.claim && !controls.go) {
    return null;
  }

  return (
    // On a phone the controls share a row in equal parts, and wrap at need.
    <div
      className={cx(
        "flex flex-wrap gap-2 [&>a]:flex-1 [&>button]:flex-1 sm:[&>a]:flex-none sm:[&>button]:flex-none",
        className,
      )}
    >
      {controls.link && linkAccount ? (
        <Button variant="ghost" onClick={linkAccount}>
          {controls.link === "x" ? "Connect X" : "Link Discord"}
        </Button>
      ) : null}
      {controls.open ? (
        <a
          href={controls.open.url}
          target="_blank"
          rel="noreferrer"
          onClick={onOpen}
          className={buttonClasses({ variant: "ghost" })}
        >
          {controls.open.label}
        </a>
      ) : null}
      {controls.go ? (
        <Link to={controls.go} className={buttonClasses({ variant: "ghost" })}>
          Start
        </Link>
      ) : null}
      {controls.claim ? (
        <Button
          loading={claiming}
          disabled={(anyPending && !claiming) || controls.openFirst}
          onClick={onClaim}
        >
          {controls.claim}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Why a quest's account link cannot go ahead. It takes the whole row, not the
 * buttons' cell: that column sizes to its content, so a long line there
 * squeezes the quest title to one word per line.
 */
function QuestLinkNotes({
  link,
  canLink,
  error,
}: {
  link: QuestControls["link"];
  canLink: boolean;
  error: string | null;
}) {
  if (!link) return null;
  const accountName = link === "x" ? "X" : "Discord";
  return (
    <>
      {canLink ? null : (
        <p className="col-span-full text-sm text-text-muted">
          Open League.fun in a browser to connect your {accountName} account.
        </p>
      )}
      {error ? (
        <p className="col-span-full text-sm text-danger">{error}</p>
      ) : null}
    </>
  );
}

/**
 * The free invite code and the friends who signed up with it. The premium
 * referral code stays on /referral (docs/DECISIONS.md, 2026-11-21).
 */
function Invites({ invite }: { invite: RewardHubInvite }) {
  const { toast } = useToast();
  const link = inviteShareLink(invite.code, window.location.origin);

  const copy = async (value: string, what: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast({ message: `${what} copied.` });
    } catch {
      toast({
        message: `Couldn't copy. Long-press the ${what.toLowerCase()} instead.`,
      });
    }
  };

  const share = async () => {
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: "Join me on League.fun",
          text: `Join me on League.fun with my invite code ${invite.code}`,
          url: link,
        });
        return;
      } catch {
        // Cancelled or refused: copy the link instead.
      }
    }
    await copy(link, "Link");
  };

  return (
    <section className="flex flex-col gap-3" aria-label="Invite friends">
      <SectionHeader
        title="Invite friends"
        icon={<FriendsIcon />}
        tone="violet"
      />
      {/* Two panes side by side only between `md` and `lg`: from `lg` the
          panel is in the side column. */}
      <div
        data-testid="reward-hub-invite"
        className="grid grid-cols-1 overflow-hidden rounded-lg border border-line-strong shadow-hero md:grid-cols-2 lg:grid-cols-1"
      >
        <div className="flex min-w-0 flex-col justify-center gap-3 bg-linear-to-br from-panel-violet to-surface p-4">
          <dl className="grid grid-cols-2 gap-3">
            <InviteReward label="For you" xp={invite.inviter_xp} accent />
            <InviteReward label="For your friend" xp={invite.friend_xp} />
          </dl>
          <p className="text-sm text-text-secondary">{inviteCopy(invite)}</p>
        </div>
        <div className="flex min-w-0 flex-col justify-center gap-3 bg-panel-violet p-4">
          <Input
            label="Your invite code"
            value={invite.code}
            readOnly
            onFocus={(event) => event.target.select()}
          />
          <div className="flex gap-2 [&>*]:flex-1">
            <Button variant="ghost" onClick={() => void share()}>
              Share link
            </Button>
            <Button onClick={() => void copy(invite.code, "Code")}>
              Copy code
            </Button>
          </div>
        </div>
        <div className="border-t border-line bg-surface px-4 py-3 md:col-span-2 lg:col-span-1">
          {invite.friends.length === 0 ? (
            <p className="text-sm text-text-muted">{INVITE_EMPTY_COPY}</p>
          ) : (
            <ul
              aria-label="Invited friends"
              className="flex flex-col divide-y divide-line"
            >
              {invite.friends.map((friend) => (
                <li
                  key={`${friend.username}:${friend.joined_at}`}
                  className="flex min-h-11 items-center justify-between gap-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-text">
                      {friend.username}
                    </p>
                    <p className="truncate text-xs text-text-muted">
                      Joined {formatDate(friend.joined_at)}
                    </p>
                  </div>
                  <Badge tone={inviteStatusTone(friend.status)}>
                    {inviteStatusLabel(friend.status)}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * The PRO code form (docs/DECISIONS.md, 2026-12-10). It shows only to a player
 * without PRO, the rule of the "Become a PRO" button. The congrats state stays
 * after the redeem, although the refetched profile then reads PRO.
 */
function RedeemProCode() {
  const { isAuthenticated } = useAuth();
  const self = useQuery(selfQuery(apiClient, isAuthenticated));
  const [redeemed, setRedeemed] = useState<ProCodeRedeemed | null>(null);

  if (redeemed === null && (!self.data || self.data.claimed_badge === "pro")) {
    return null;
  }
  return (
    <section className="flex flex-col gap-3" aria-label="Redeem a PRO code">
      <SectionHeader title="Redeem PRO" icon={<BoltIcon />} />
      <div
        className={cx(
          "flex flex-col gap-3 rounded-lg border border-line p-4",
          glassSurface.cardDeep,
        )}
      >
        {redeemed ? (
          <ProCodeSuccess code={redeemed.code} />
        ) : (
          <>
            <p className="text-sm text-text-secondary">{PRO_CODE_PITCH}</p>
            <RedeemProCodeForm onRedeemed={setRedeemed} />
          </>
        )}
      </div>
    </section>
  );
}

function InviteReward({
  label,
  xp,
  accent = false,
}: {
  label: string;
  xp: number;
  accent?: boolean;
}) {
  return (
    <div className="rounded-md border border-line bg-bg-deep/45 px-3 py-2">
      <dt className="text-xs text-text-secondary">{label}</dt>
      <dd
        className={cx(
          "whitespace-nowrap font-display text-lg font-bold tabular-nums",
          accent
            ? "text-accent [text-shadow:var(--lf-text-glow-accent)]"
            : "text-text",
        )}
      >
        +{formatXpReward(xp)} XP
      </dd>
    </div>
  );
}

const HISTORY_ICONS: Record<XPHistoryRow["source"], IconComponent> = {
  league: TrophyIcon,
  quest: TargetIcon,
  bar: BoltIcon,
  grant: BoltIcon,
  invite: FriendsIcon,
};

function XpHistory() {
  const history = useInfiniteQuery(xpHistoryInfiniteQuery(apiClient));
  const pages = history.data?.pages ?? [];
  const rows = pages.flatMap((page) => page.rows);
  const earlier = pages[0]?.earlier_xp ?? 0;

  return (
    <section className="flex flex-col gap-3">
      <SectionHeader title="XP history" icon={<ClockIcon />} tone="neutral" />
      <div
        className={cx(
          "rounded-lg border border-line px-4 py-2",
          glassSurface.cardDeep,
        )}
      >
        {history.isPending ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-12" shape="md" />
            <Skeleton className="h-12" shape="md" />
          </div>
        ) : history.isError ? (
          <ErrorState
            message={`Couldn't load your XP history: ${history.error.message}`}
            onRetry={() => void history.refetch()}
          />
        ) : rows.length === 0 && earlier <= 0 ? (
          <EmptyState
            title="No XP yet"
            description="Quests and public leagues give XP."
          />
        ) : (
          <div className="flex flex-col gap-3">
            <ul className="flex flex-col divide-y divide-line">
              {rows.map((row) => {
                const entry = xpHistoryEntry(row);
                return (
                  <HistoryLine
                    key={row.id}
                    Icon={HISTORY_ICONS[row.source]}
                    title={entry.title}
                    detail={[entry.detail, formatDate(row.created_at)]
                      .filter(Boolean)
                      .join(" · ")}
                    xp={row.xp}
                  />
                );
              })}
              {!history.hasNextPage && earlier > 0 ? (
                <HistoryLine
                  Icon={ClockIcon}
                  title={EARLIER_XP_LABEL}
                  detail={null}
                  xp={earlier}
                />
              ) : null}
            </ul>
            {history.hasNextPage ? (
              <Button
                variant="ghost"
                loading={history.isFetchingNextPage}
                onClick={() => void history.fetchNextPage()}
              >
                Show more
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

function HistoryLine({
  Icon,
  title,
  detail,
  xp,
}: {
  Icon: IconComponent;
  title: string;
  detail: string | null;
  xp: number;
}) {
  return (
    <li className="flex min-h-12 items-center gap-3 py-2">
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-xs bg-text/10 text-text"
      >
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-text">{title}</p>
        {detail ? (
          <p className="truncate text-xs text-text-muted">{detail}</p>
        ) : null}
      </div>
      <span className="shrink-0 font-display text-sm font-bold tabular-nums text-accent">
        +{formatXpDown(xp)} XP
      </span>
    </li>
  );
}
