import {
  buildClaimCards,
  type ChainClaimCard,
  type ChainClaimLine,
  type ChainInfo,
  chainEncoding,
  claimCardLines,
  claimCardsQuery,
  findChain,
  formatDate,
  formatUsdcAmount,
  leaguesQuery,
  linkedExternalWalletFor,
  onChain,
  parseAtomicOr0,
  type Reward,
  selfRewardsQuery,
  sendStepLabel,
  shortenHex,
  unclaimedPrizeAmount,
  walletClaimablesQuery,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  ListRow,
  SectionHeader,
  Skeleton,
  Spinner,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ChainBadge } from "../components/ChainBadge";
import { ChainLogo } from "../components/ChainLogo";
import { ClaimErrorNotice } from "../components/ClaimErrorNotice";
import { TrophyIcon } from "../components/icons";
import { NetworkFeeNote } from "../components/NetworkFeeNote";
import { SolanaClaimRow } from "../components/walletParts";
import { env } from "../env";
import { useChainClaim } from "../hooks/useChainClaim";
import { useChainScope } from "../hooks/useChains";
import type { UseClaim } from "../hooks/useClaim";
import { useClaimWallets } from "../hooks/useClaimWallets";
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

/**
 * Prize history and the on-chain claim: one card per wallet per chain, which
 * pays every prize and refund that wallet is owed there (DECISIONS
 * 2026-09-23 #16). On Base a card joins the legacy `Gateway.claim()` balance
 * with the Merkle leaves; on Solana every league is a Merkle league.
 *
 * A legacy failure that may have been broadcast is never offered a retry,
 * because a second `claim()` can send money twice. A Merkle leaf is paid once
 * whoever sends it, so its failures stay retryable.
 */
export function RewardsPage() {
  const { isAuthenticated } = useAuth();
  const rewards = useQuery(selfRewardsQuery(apiClient, isAuthenticated));
  // League names for the rows — usually already cached from the dashboard.
  const leagues = useQuery(leaguesQuery(apiClient));
  const scope = useChainScope();
  const claimCards = useRewardCards();
  // A box that runs Solana shows its claim cards instead. While `/chains`
  // loads, neither shows.
  const noSolana =
    scope.chains !== undefined &&
    !scope.chains.some((chain) => chain.encoding === "solana");

  const history = rewards.data
    ? onChain(rewards.data, scope.fixed?.key ?? null, scope.chains)
    : [];

  const leagueName = (leagueId: string) =>
    leagues.data?.find((league) => league.id === leagueId)?.name ?? null;

  return (
    <div className="flex flex-col gap-4">
      <SectionHeader
        as="h1"
        icon={<TrophyIcon />}
        title="Rewards"
        subtitle="Winnings are claimed directly from the contract — League.fun never holds them."
      />

      {!isAuthenticated ? (
        <EmptyState
          title="Sign in to see your rewards"
          description="Your prize history is tied to your account."
        />
      ) : rewards.isPending ? (
        <Card padding="sm">
          <div className="flex flex-col gap-2" aria-busy="true">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-14" shape="md" />
            ))}
          </div>
        </Card>
      ) : rewards.isError ? (
        <ErrorState
          message={`Couldn't load your rewards: ${rewards.error.message}`}
          onRetry={() => void rewards.refetch()}
        />
      ) : (
        <>
          <ClaimableNotices cards={claimCards} rewards={rewards.data} />
          {claimCards.cards.map((card) => (
            <WalletClaim
              key={`${card.chain}|${card.wallet.toLowerCase()}`}
              {...claimCards.propsFor(card)}
            />
          ))}
          {noSolana ? <SolanaClaimRow what="Prizes" /> : null}

          {history.length === 0 ? (
            <EmptyState
              title="No rewards yet"
              description="Finish in one of a league's paid places to win a share of the pool."
            />
          ) : (
            <Card title="History" padding="sm">
              <ul className="flex flex-col gap-1">
                {history.map((reward) => (
                  <li
                    key={`${reward.league_id}-${reward.wallet_address}-${reward.leaf_index ?? "legacy"}`}
                  >
                    <RewardRow
                      reward={reward}
                      chain={findChain(scope.chains, reward.chain)}
                      leagueName={leagueName(reward.league_id)}
                    />
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

/**
 * The claim cards this host can show. `claim()` pays and drains msg.sender,
 * and a Merkle leaf pays the wallet it names, so each wallet on each chain
 * gets its own card, signed from that wallet. A page the URL fixes to one
 * chain shows that chain's cards.
 */
function useRewardCards() {
  const {
    isAuthenticated,
    walletAddress,
    linkedExternalWallets,
    solanaWalletAddress,
    host,
  } = useAuth();
  const claims = useQuery(claimCardsQuery(apiClient, isAuthenticated));
  const scope = useChainScope();
  // A linked wallet can hold a prize when the active wallet does not.
  const { wallets: players, miniAppRecorded, noteFor } = useClaimWallets();
  const chainClaimables = useQuery(
    walletClaimablesQuery(
      publicClient,
      { gatewayAddress: gatewayAddress ?? ZERO_ADDRESS, players },
      chainConfigured && players.length > 0,
    ),
  );
  const activeWallets = [walletAddress, solanaWalletAddress ?? null].filter(
    (wallet): wallet is string => wallet !== null,
  );
  // The mini app signs Base only, so it shows no Solana card.
  const hostCards = buildClaimCards({
    chains: scope.chains,
    cards: claims.data?.cards,
    legacy: chainClaimables.isError
      ? undefined
      : chainClaimables.data?.perWallet,
    activeWallets,
    base: { key: baseChainKey, name: env.chain.name },
  }).filter((card) => host.kind === "web" || card.encoding === "evm");

  const propsFor = (card: ChainClaimCard): WalletClaimProps => {
    const same = (wallet: string | null) =>
      wallet?.toLowerCase() === card.wallet.toLowerCase();
    // Core's `claimPlace`. A Solana card reaches only the web, where it signs.
    const readOnlyNote = noteFor(card.wallet as `0x${string}`);
    return {
      card,
      secondary: !activeWallets.some(same),
      external: linkedExternalWalletFor(linkedExternalWallets, card.wallet),
      recorded: same(miniAppRecorded),
      readOnlyNote,
      needsWeb: host.kind !== "web" && readOnlyNote !== null,
    };
  };

  return {
    cards: onChain(hostCards, scope.fixed?.key ?? null, scope.chains),
    showBase: scope.fixed === null || scope.fixed.key === baseChainKey,
    players,
    chainClaimables,
    propsFor,
  };
}

/** The Base read's loading, error and fallback states, above the cards. */
function ClaimableNotices({
  cards,
  rewards,
}: {
  cards: ReturnType<typeof useRewardCards>;
  rewards: Reward[];
}) {
  const { showBase, players, chainClaimables } = cards;
  const estimate = unclaimedPrizeAmount(rewards, undefined);
  return (
    <>
      {showBase &&
      chainConfigured &&
      players.length > 0 &&
      chainClaimables.isPending ? (
        <Card padding="sm">
          <p
            className="flex items-center gap-2 text-sm text-text-muted"
            aria-busy="true"
          >
            <Spinner size="sm" /> Checking on-chain claimables…
          </p>
        </Card>
      ) : null}
      {showBase && chainClaimables.isError ? (
        <ErrorState
          message="Couldn't check on-chain claimables. Your reward history remains below."
          onRetry={() => void chainClaimables.refetch()}
        />
      ) : null}
      {showBase &&
      (!chainConfigured || players.length === 0) &&
      estimate > 0n ? (
        <Card padding="sm">
          <p className="text-sm text-text-secondary">
            Your reward history estimates {formatUsdcAmount(estimate)}{" "}
            unclaimed. Connect a linked wallet to check the contract before
            claiming.
          </p>
        </Card>
      ) : null}
    </>
  );
}

const CLAIM_STEP_LABEL: Record<string, string> = {
  preflight: "Checking the contract…",
  verify: "Verifying on-chain…",
};

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Each signer state needs distinct claim copy.
function ClaimCard({
  claimable,
  claim,
  walletLabel,
  chain,
  lines = [],
  holderSigns = true,
  readOnlyNote = null,
  walletAddress = null,
  external = false,
  recorded = false,
  connected = true,
  needsWeb = false,
}: {
  claimable: bigint;
  claim: UseClaim;
  /**
   * Whether the held wallet signs its own claim. A Solana leaf pays its wallet
   * whoever sends it, so the session's Solana wallet signs instead.
   */
  holderSigns?: boolean;
  /** What the total pays, one line per league. */
  lines?: ChainClaimLine[];
  /** The chain the card pays on, badged when the page shows several. */
  chain: string;
  /** Set when this surface cannot sign for the wallet: the card says where. */
  readOnlyNote?: string | null;
  /**
   * Set when this card claims for a non-active wallet on the DID.
   * `claim()` pays msg.sender, so the USDC lands on that wallet and the card
   * has to name it.
   */
  walletLabel?: string;
  walletAddress?: `0x${string}` | null;
  external?: boolean;
  /** The recorded mini app wallet, which no linked wallet matches. */
  recorded?: boolean;
  connected?: boolean;
  /** The current host cannot sign with this card's wallet. */
  needsWeb?: boolean;
}) {
  if (claim.result) {
    const txUrl = claim.result.hash
      ? explorerTxUrl(claim.result.hash, claim.result.chain)
      : null;
    return (
      <Card padding="sm">
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone="success">Claimed</Badge>
          <p className="min-w-0 flex-1 text-sm text-text-secondary">
            <span className="font-semibold text-accent tabular-nums">
              {formatUsdcAmount(claim.result.amount)}
            </span>{" "}
            {claim.result.outcome === "confirmed_after_timeout"
              ? "was already on its way — the claim confirmed on-chain."
              : walletLabel && !external
                ? `is on its way to ${walletLabel}. Use "Recover funds" on your profile to move it to your main wallet.`
                : `is on its way to ${walletLabel ?? "your wallet"}.`}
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
        <p className="mt-2 text-xs text-text-muted">
          The list below can take a moment to catch up with the chain.
        </p>
      </Card>
    );
  }

  if (claimable <= 0n && !claim.error) {
    return null;
  }

  return (
    <Card padding="sm">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="flex flex-wrap items-center gap-2 text-xs text-text-muted uppercase tracking-wide">
            {walletLabel ? "Claimable on another wallet" : "Claimable now"}
            <ChainBadge chain={chain} />
          </p>
          <p className="font-display text-2xl font-bold text-accent tabular-nums">
            {formatUsdcAmount(claimable)}
          </p>
          <ClaimLines lines={lines} />
          {walletLabel ? (
            <p className="mt-1 text-xs text-text-muted">
              Held by{" "}
              <ChainLogo
                network={chainEncoding(chain) === "solana" ? "solana" : "base"}
                className="align-middle"
              />{" "}
              <span className="tabular-nums">{walletLabel}</span>,{" "}
              <HeldByCopy
                needsWeb={needsWeb}
                recorded={recorded}
                external={external}
                holderSigns={holderSigns}
              />
            </p>
          ) : null}
          <NetworkFeeNote
            signer={claim.signer}
            className="mt-1 text-xs text-text-muted"
          />
        </div>
        {readOnlyNote ? (
          <p className="max-w-xs text-xs text-text-muted">{readOnlyNote}</p>
        ) : external && !connected ? (
          <p className="max-w-xs text-xs text-text-muted">
            Unlock or reconnect {shortenHex(walletAddress ?? "", 6, 4)} in your
            wallet extension, then reload. Claiming must use that address.
          </p>
        ) : chainConfigured ? (
          <Button
            size="lg"
            onClick={() => void claim.run()}
            loading={claim.busy}
            disabled={claimable <= 0n}
          >
            {claim.busy
              ? "Claiming…"
              : walletLabel
                ? "Claim from this wallet"
                : "Claim all"}
          </Button>
        ) : (
          <p className="text-xs text-text-muted">
            On-chain addresses aren't configured in this build.
          </p>
        )}
      </div>

      {claim.busy && claim.step ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-text-muted">
          <Spinner size="sm" />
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

interface WalletClaimProps {
  card: ChainClaimCard;
  /** Held by a wallet this session is not using, so the card names it. */
  secondary: boolean;
  external: ReturnType<typeof linkedExternalWalletFor>;
  /** The recorded mini app wallet, which no linked wallet matches. */
  recorded: boolean;
  /** Core's `claimPlaceNote`, or null when this host signs. */
  readOnlyNote: string | null;
  /** The current host cannot sign with this card's wallet. */
  needsWeb: boolean;
}

/**
 * One wallet on one chain. A component rather than a loop body, because each
 * card needs its own claim state.
 */
function WalletClaim({
  card,
  secondary,
  external,
  recorded,
  readOnlyNote,
  needsWeb,
}: WalletClaimProps) {
  const claim = useChainClaim(card);
  return (
    <ClaimCard
      claimable={card.total}
      claim={claim}
      chain={card.chain}
      lines={claimCardLines(card)}
      holderSigns={card.encoding === "evm"}
      readOnlyNote={readOnlyNote}
      walletAddress={card.wallet as `0x${string}`}
      external={external !== undefined}
      connected={external?.connected ?? true}
      recorded={recorded}
      needsWeb={needsWeb}
      {...(secondary ? { walletLabel: shortenHex(card.wallet, 6, 4) } : {})}
    />
  );
}

function RewardRow({
  reward,
  chain,
  leagueName,
}: {
  reward: Reward;
  /** The chain that paid the row; its explorer links the transaction. */
  chain: ChainInfo | undefined;
  leagueName: string | null;
}) {
  const txUrl = reward.claimed_tx_hash
    ? explorerTxUrl(reward.claimed_tx_hash, chain)
    : null;

  return (
    <ListRow
      title={formatUsdcAmount(parseAtomicOr0(reward.amount_usdt))}
      subtitle={
        <>
          {/*
            The name is the link, not the whole row: `ListRow` becomes an `<a>`
            when given `href`, and the trailing cell already holds the explorer
            anchor. An anchor inside an anchor is invalid HTML.

            Linked off `league_id`, so the row works before the leagues query
            lands and `leagueName` is still null.
          */}
          <Link
            to={`/leagues/${reward.league_id}`}
            /*
              The visible fallback is the word "League", so unnamed rows would
              announce as identical links. The id keeps each one distinct until
              the name resolves.
            */
            aria-label={leagueName ?? `League ${reward.league_id.slice(0, 8)}`}
            /*
              `py-1 -my-1` grows the tap target and gives the space back to the
              layout. An inline link in a dense row cannot reach 44px.
            */
            className="-my-1 inline-block rounded-sm py-1 underline underline-offset-2 transition-colors hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {leagueName ?? "League"}
          </Link>
          {reward.claimed_at
            ? ` · claimed ${formatDate(reward.claimed_at)}`
            : ""}
        </>
      }
      trailing={
        <span className="flex items-center gap-2">
          {txUrl ? (
            <a
              href={txUrl}
              target="_blank"
              rel="noreferrer"
              className="text-xs text-accent underline underline-offset-2"
            >
              Tx
            </a>
          ) : null}
          {reward.kind === "refund" ? (
            <Badge tone="neutral">Refund</Badge>
          ) : null}
          <Badge tone={reward.claimed ? "neutral" : "success"}>
            {reward.claimed ? "Claimed" : "Unclaimed"}
          </Badge>
        </span>
      }
    />
  );
}

/** Who holds a secondary card's money, and who signs its claim. */
function HeldByCopy({
  needsWeb,
  recorded,
  external,
  holderSigns,
}: {
  needsWeb: boolean;
  recorded: boolean;
  external: boolean;
  holderSigns: boolean;
}) {
  if (needsWeb) {
    return (
      <>
        another wallet on your account. Open League.fun on the web to claim it.
      </>
    );
  }
  if (recorded) {
    return (
      <>
        the wallet this account joined with in the mini app. Claiming pays that
        wallet.
      </>
    );
  }
  return (
    <>
      {external ? "a linked external wallet" : "an older wallet"} on your
      account.{" "}
      {external || holderSigns
        ? "Claiming signs from that wallet and pays it there."
        : "Claiming pays it there, and your signed-in wallet signs."}
    </>
  );
}

/** What a claim card pays, one line per league. */
function ClaimLines({ lines }: { lines: readonly ChainClaimLine[] }) {
  if (lines.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-col gap-0.5 text-xs text-text-secondary">
      {lines.map((line) => (
        <li
          key={`${line.leagueId ?? "legacy"}-${line.leafIndex ?? "legacy"}`}
          className="flex flex-wrap items-center gap-2"
        >
          <span>{line.leagueName}</span>
          <Badge tone="neutral">
            {line.kind === "refund" ? "Refund" : "Prize"}
          </Badge>
          {/* A single line's amount is the total above it. */}
          {lines.length > 1 ? (
            <span className="tabular-nums">
              {formatUsdcAmount(line.amount)}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
