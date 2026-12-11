import {
  displayIdentity,
  formatLp,
  formatMultiplier,
  formatUsdc,
  formatUsdcAmount,
  formatXp,
  type LeagueReveal,
  type RevealOutcome,
  type RevealStanding,
  sendStepLabel,
} from "@leaguefun/core";
import {
  Avatar,
  Badge,
  Button,
  ListRow,
  ListRowHeader,
  Sheet,
  Spinner,
} from "@leaguefun/ui";
import { type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router";
import type { UseClaim } from "../hooks/useClaim";
import { explorerTxUrl } from "../lib/chain";
import { resolvePlayerMascotUrl } from "../lib/playerMascot";
import { isPrizeUncovered, markPrizeUncovered } from "../lib/uncoveredPrizes";
import { ChainLogo } from "./ChainLogo";
import { ClaimErrorNotice } from "./ClaimErrorNotice";
import { CoinAvatar } from "./CoinAvatar";
import { NetworkFeeNote } from "./NetworkFeeNote";
import {
  ConfettiLayer,
  ScratchCard,
  ShareResultLink,
  useCountUp,
} from "./PrizeCelebration";
import { RankBadge } from "./RankBadge";
import { StandingColumns } from "./StandingColumns";

/**
 * The winners reveal: where you placed, what the league paid, what it did to
 * your XP, who won, and the button that moves the money.
 *
 * Every number arrives on `reveal`. `buildLeagueReveal` in `@leaguefun/core`
 * owns the arithmetic — the badge-multiplier gate, the LP→XP clamp, who is on
 * the board, whether a claim is offerable — and this file chooses words and
 * boxes, so the reveal is testable without a browser.
 *
 * The claim is the same claim: `useClaim("prize")` → core's `runClaim` → the
 * HostAdapter's tx sender, byte for byte what /rewards and /referral send. The
 * never-resend-after-broadcast rule is enforced once, in core, so a new surface
 * cannot forget it.
 *
 * `Gateway.claim()` pays out the wallet's whole accumulator; there is no
 * per-league claim on-chain. When the wallet is owed more than this league won,
 * the button says what it is about to collect.
 */

const OUTCOME_COPY: Record<RevealOutcome, { title: string; body: string }> = {
  champion: {
    title: "You won the league",
    body: "First place. Nobody in this league scored higher.",
  },
  podium: {
    title: "Podium finish",
    body: "A share of the pool is yours.",
  },
  paid: {
    title: "In the money",
    body: "You finished inside the paying places.",
  },
  placed: {
    title: "League finished",
    body: "No payout this time.",
  },
  unranked: {
    title: "Final standings",
    body: "You have no finishing position in this league.",
  },
};

export interface RevealWinnersSheetProps {
  open: boolean;
  onClose: () => void;
  /** The league's id: the foil's latch and the shared link both need it. */
  leagueId: string;
  /**
   * Opens the share link through the host. Set in the mini app, which has
   * no new tab. Unset on the web, where the link opens a tab itself.
   */
  openInHost?: (url: string) => void;
  reveal: LeagueReveal;
  /**
   * The wallet's on-chain claimable, when the contract has answered. Null
   * means "not read": the button then names this league's prize.
   */
  claimable: bigint | null;
  /**
   * Shortened address of the wallet the claim is signed from, when
   * that is not the session's active wallet (see core's `orphanSweep.ts`).
   * Null in the ordinary case. It is named because `Gateway.claim()` pays
   * msg.sender: a winner who is not told which wallet was paid goes looking
   * for the prize elsewhere.
   */
  claimWalletLabel?: string | null;
  /**
   * True while the multi-wallet claimable read is in flight, so there is no chosen
   * signer yet. The CTA must not be pressable then: `useClaim` with no wallet
   * override signs from the active wallet, and `canClaim` comes from the API
   * reward row, which knows nothing about the chain. A duplicate-wallet winner
   * clicking in that window gets `nothing_to_claim`, which is not retryable and
   * whose copy tells them not to resend — and the notification path opens this
   * sheet on arrival, so the first click lands exactly here.
   */
  sourcePending?: boolean;
  sourceUnavailable?: boolean;
  sourceMissingWallet?: boolean;
  sourceConnected?: boolean;
  sourceExternal?: boolean;
  sourceHolderSigns?: boolean;
  sourceNeedsWeb?: boolean;
  onRetrySource?: () => void;
  /**
   * How many other linked wallets still hold a claimable. Non-zero means one
   * `claim()` does not empty the account, because `Gateway.claim()` drains
   * msg.sender and nobody else, so the receipt must not read as the end.
   */
  othersFunded?: number;
  claim: UseClaim;
  /** False in a build with no gateway address: claiming cannot work at all. */
  chainConfigured: boolean;
  /**
   * Set when this surface cannot sign for the wallet that holds the prize.
   * The sheet shows it in place of the claim button. Core's `claimPlaceNote`.
   */
  claimNote?: string | null;
  /**
   * This league's reward row reads claimed, but the account's reward list
   * still owes a prize from it on another wallet. The per-league read
   * returns one wallet's row only, so the sheet points to Rewards, which
   * lists a claim per wallet (`docs/DECISIONS.md`, 2026-12-01 #3).
   */
  owedElsewhere?: boolean;
}

const STEP_LABEL: Record<string, string> = {
  preflight: "Checking the contract…",
  verify: "Verifying on-chain…",
};

export function RevealWinnersSheet({
  open,
  onClose,
  leagueId,
  openInHost,
  reveal,
  claimable,
  claimWalletLabel = null,
  sourcePending = false,
  sourceUnavailable = false,
  sourceMissingWallet = false,
  sourceConnected = true,
  sourceExternal = false,
  sourceHolderSigns = true,
  sourceNeedsWeb = false,
  onRetrySource,
  othersFunded = 0,
  claim,
  chainConfigured,
  claimNote = null,
  owedElsewhere = false,
}: RevealWinnersSheetProps) {
  const copy = OUTCOME_COPY[reveal.outcome];
  const outcomeBody =
    reveal.outcome === "unranked"
      ? copy.body
      : `${copy.body} ${reveal.prizeShape}`;

  /*
    The foil covers an unclaimed prize only. The card on the dashboard already
    says the player won, so the amount is what is left to uncover. A claimed
    prize, or one still distributing, has nothing to scratch.
  */
  const scratchable =
    reveal.prize.kind === "won" &&
    !reveal.prize.claimed &&
    reveal.prize.amount > 0n;
  const [uncovered, setUncovered] = useState(() => isPrizeUncovered(leagueId));
  const [counting, setCounting] = useState(false);
  const [burst, setBurst] = useState(0);
  const hidden = scratchable && !uncovered;
  const uncover = () => {
    markPrizeUncovered(leagueId);
    setUncovered(true);
    setCounting(true);
    setBurst((count) => count + 1);
  };
  // The second burst fires on the receipt, never on the click: a press that
  // fails must not celebrate.
  const claimResult = claim.result;
  useEffect(() => {
    if (claimResult) setBurst((count) => count + 1);
  }, [claimResult]);

  const share =
    reveal.rank === null ? null : (
      <ShareResultLink
        leagueId={leagueId}
        leagueName={reveal.leagueName}
        rank={reveal.rank}
        totalPlayers={reveal.totalPlayers}
        prize={reveal.prize.kind === "won" ? reveal.prize.amount : null}
        openInHost={openInHost}
      />
    );

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={reveal.leagueName}
      description={copy.title}
      footer={
        hidden ? (
          <UncoverFooter onUncover={uncover} />
        ) : (
          <div className="flex flex-col gap-2">
            <ClaimFooter
              reveal={reveal}
              claimable={claimable}
              claimWalletLabel={claimWalletLabel}
              sourcePending={sourcePending}
              sourceUnavailable={sourceUnavailable}
              sourceMissingWallet={sourceMissingWallet}
              sourceConnected={sourceConnected}
              sourceExternal={sourceExternal}
              sourceHolderSigns={sourceHolderSigns}
              sourceNeedsWeb={sourceNeedsWeb}
              onRetrySource={onRetrySource}
              othersFunded={othersFunded}
              claim={claim}
              chainConfigured={chainConfigured}
              claimNote={claimNote}
              share={share}
            />
            {owedElsewhere ? <OwedElsewhereNote /> : null}
          </div>
        )
      }
    >
      <div className="flex flex-col gap-4">
        <RankHero
          reveal={reveal}
          body={outcomeBody}
          share={hidden || claimResult ? null : share}
        />
        <PrizePanel
          reveal={reveal}
          hidden={hidden}
          counting={counting}
          onUncover={uncover}
        />
        {/* Masked until the prize is known too: the foil only appears once
            the reward answers, and the board already carries the payout. */}
        <StandingsPanel
          reveal={reveal}
          maskSelfPayout={
            hidden ||
            reveal.prize.kind === "unknown" ||
            reveal.prize.kind === "pending"
          }
        />
      </div>
      {open ? <ConfettiLayer burst={burst} /> : null}
    </Sheet>
  );
}

/** A prize from this league still waits on another wallet; Rewards pays it. */
function OwedElsewhereNote() {
  return (
    <p className="text-xs text-text-muted">
      Another wallet still holds a prize from this league.{" "}
      <Link to="/rewards" className="text-accent underline underline-offset-2">
        Open Rewards
      </Link>{" "}
      to claim it.
    </p>
  );
}

/**
 * The footer while the foil is on. The button is the foil's plain path: a
 * keyboard, a screen reader, and a player who does not want to scratch all
 * use it. The claim button replaces it, so the amount is named before the
 * press that signs.
 */
function UncoverFooter({ onUncover }: { onUncover: () => void }) {
  return (
    <div className="flex flex-col gap-2">
      <Button fullWidth size="lg" onClick={onUncover}>
        Reveal your prize
      </Button>
      <p className="text-center text-xs text-text-muted">
        Scratch the silver card, or tap the button.
      </p>
    </div>
  );
}

function RankHero({
  reveal,
  body,
  share,
}: {
  reveal: LeagueReveal;
  body: string;
  share: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <p className="text-xs uppercase tracking-wide text-text-muted">
        Your final rank
      </p>
      {reveal.rank === null ? (
        <p className="font-display text-2xl font-bold text-text">Not ranked</p>
      ) : (
        <p className="flex items-baseline gap-2">
          <RankBadge rank={reveal.rank} size="hero" />
          <span className="text-lg font-medium text-text-secondary tabular-nums">
            of {reveal.totalPlayers}
          </span>
        </p>
      )}
      <p className="text-sm text-text-secondary">{body}</p>
      {share}
    </div>
  );
}

/** Earnings on the left, the XP arithmetic on the right. */
function PrizePanel({
  reveal,
  hidden,
  counting,
  onUncover,
}: {
  reveal: LeagueReveal;
  /** The foil is on: the amount sits under it. */
  hidden: boolean;
  /** The foil just came off: count the amount up. */
  counting: boolean;
  onUncover: () => void;
}) {
  const { prize, xp, badge } = reveal;
  const shown = useCountUp(prize.kind === "won" ? prize.amount : 0n, counting);
  const amount = (
    <p className="flex items-center gap-2 font-display text-3xl font-bold text-accent tabular-nums">
      <CoinAvatar coinId="usd-coin" label="USDC" size="row" />
      <span>
        {prize.kind === "won"
          ? formatUsdc(shown)
          : prize.kind === "unknown"
            ? "…"
            : formatUsdc(0n)}
      </span>
      <span className="sr-only"> USDC</span>
    </p>
  );

  return (
    <div className="flex flex-col gap-3 rounded-lg bg-surface-bright p-3 sm:flex-row">
      <div className="flex flex-1 flex-col gap-1">
        <p className="text-xs uppercase tracking-wide text-text-muted">
          Your earnings
        </p>
        {hidden ? (
          <>
            <ScratchCard onUncover={onUncover}>{amount}</ScratchCard>
            <p className="sr-only">
              Your prize is hidden. Use Reveal your prize to show it.
            </p>
          </>
        ) : (
          amount
        )}
        {prize.kind === "pending" ? (
          <p className="mt-1 text-xs text-text-muted">
            Prize distribution is in progress — check back in a few minutes.
          </p>
        ) : null}
        {prize.kind === "won" && prize.claimed ? (
          <p className="mt-1 text-xs text-text-muted">
            Already claimed to your wallet.
          </p>
        ) : null}
      </div>

      <div className="flex-1">
        {badge ? (
          // The tier held during this league, on the same Badge the profile's
          // ladder uses, so a player recognizes it.
          <div className="mb-2 flex items-center gap-2">
            <Badge tone={badge.tier}>{badge.tier}</Badge>
            <span className="text-xs text-text-muted">
              {formatMultiplier(badge.multiplier)} XP multiplier
              {badge.applied ? "" : " (held, not applied)"}
            </span>
          </div>
        ) : null}
        <XpRow label="League points" value={xp ? formatLp(xp.lp) : "—"} />
        <XpRow
          label={
            badge && !badge.applied
              ? "Badge bonus (not applied)"
              : "Badge bonus"
          }
          value={xp && xp.bonusXp > 0 ? `${formatXp(xp.bonusXp)} XP` : "—"}
        />
        <div className="my-2 h-px bg-line" />
        <XpRow
          label="Total XP earned"
          value={xp ? `${formatXp(xp.totalXp)} XP` : "—"}
          strong
        />
        {badge && !badge.applied ? (
          // Say why the bonus is zero rather than printing it bare.
          <p className="mt-2 text-xs text-text-muted">
            {reveal.freeLeague
              ? "Free leagues pay XP at ×1.0, so your badge didn't multiply these points."
              : "Your badge was claimed after this league ended, so it didn't multiply these points."}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function XpRow({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-1">
      <span
        className={
          strong
            ? "text-sm font-semibold text-text"
            : "text-sm text-text-secondary"
        }
      >
        {label}
      </span>
      <span
        className={
          strong
            ? "text-sm font-semibold text-text tabular-nums"
            : "text-sm text-text-secondary tabular-nums"
        }
      >
        {value}
      </span>
    </div>
  );
}

function StandingsPanel({
  reveal,
  maskSelfPayout,
}: {
  reveal: LeagueReveal;
  /** The foil is on, so the player's own payout must not show here either. */
  maskSelfPayout: boolean;
}) {
  if (reveal.standings.length === 0) {
    return (
      <p className="text-sm text-text-muted">
        Final standings aren't available for this league.
      </p>
    );
  }

  return (
    <div>
      <p className="mb-1 text-xs uppercase tracking-wide text-text-muted">
        Final standings
      </p>
      {/*
        Figma labels these columns (docs/DECISIONS.md #61 C5), and "12.5 / $40"
        needs saying which is
        which. `ListRowHeader` mirrors `ListRow`'s box model so each label
        lands over its column; StandingRow holds the shared widths.
      */}
      <ListRowHeader
        title="Player"
        trailing={<StandingColumns lp="LP" payout="Payout" />}
      />
      <ol className="flex flex-col gap-1">
        {reveal.standings.map((row) => (
          <li key={row.userId}>
            <StandingRow row={row} masked={maskSelfPayout && row.isSelf} />
          </li>
        ))}
        {reveal.selfBelow ? (
          <li>
            {/* A gap, so a jump from #5 to #23 doesn't read as a missing row. */}
            <p aria-hidden="true" className="py-1 text-center text-text-muted">
              ⋯
            </p>
            <StandingRow row={reveal.selfBelow} masked={maskSelfPayout} />
          </li>
        ) : null}
      </ol>
    </div>
  );
}

function StandingRow({
  row,
  masked = false,
}: {
  row: RevealStanding;
  masked?: boolean;
}) {
  return (
    <ListRow
      highlighted={row.isSelf}
      leading={
        <span className="flex items-center gap-2">
          <RankBadge rank={row.rank} />
          <Avatar
            pfpIndex={row.pfpIndex}
            imageUrl={resolvePlayerMascotUrl(row.pfpIndex)}
            username={row.username}
            size="sm"
          />
        </span>
      }
      title={
        // The same identity rule as the live board, through core, so a player
        // cannot be named one way mid-league and another when it ends.
        row.isSelf ? (
          <>
            {
              displayIdentity({
                username: row.username,
                x_handle: row.xHandle,
                privy_user_id: row.userId,
              }).label
            }{" "}
            <span className="text-xs font-normal text-text-muted">(you)</span>
          </>
        ) : (
          displayIdentity({
            username: row.username,
            x_handle: row.xHandle,
            privy_user_id: row.userId,
          }).label
        )
      }
      subtitle={
        // Mobile only. At 320px the row spends 24px of padding, a 76px rank
        // plate, a 32px avatar and the payout before the name gets a pixel, so
        // LP stays under the name. From `sm` up it moves into the labelled
        // column, and this must not double it.
        <span className="tabular-nums sm:hidden">{formatLp(row.lp)} LP</span>
      }
      trailing={
        <StandingColumns
          lp={<span className="tabular-nums">{formatLp(row.lp)} LP</span>}
          payout={
            masked ? (
              <span className="font-semibold text-accent">$?</span>
            ) : row.payout > 0n ? (
              <span className="font-semibold text-accent tabular-nums">
                {`$${formatUsdc(row.payout)}`}
              </span>
            ) : (
              <span className="text-text-muted">—</span>
            )
          }
        />
      }
    />
  );
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Each source state prevents a wrong-wallet claim.
function ClaimFooter({
  reveal,
  claimable,
  claimWalletLabel,
  sourcePending,
  sourceUnavailable,
  sourceMissingWallet,
  sourceConnected,
  sourceExternal,
  sourceHolderSigns,
  sourceNeedsWeb,
  onRetrySource,
  othersFunded,
  claim,
  chainConfigured,
  claimNote,
  share,
}: {
  reveal: LeagueReveal;
  claimable: bigint | null;
  claimWalletLabel: string | null;
  sourcePending: boolean;
  sourceUnavailable: boolean;
  sourceMissingWallet: boolean;
  sourceConnected: boolean;
  sourceExternal: boolean;
  sourceHolderSigns: boolean;
  sourceNeedsWeb: boolean;
  onRetrySource?: () => void;
  othersFunded: number;
  claim: UseClaim;
  chainConfigured: boolean;
  claimNote: string | null;
  /** "Share on X" for the receipt, or null for an unranked result. */
  share: ReactNode;
}) {
  // Only a Solana leaf is paid to its wallet whoever signs (`useRevealClaim`).
  const network = sourceHolderSigns ? "base" : "solana";
  if (claim.result) {
    return (
      <ClaimReceipt
        result={claim.result}
        othersFunded={othersFunded}
        share={share}
      />
    );
  }

  /*
    Nothing left to claim. An error still shows — a failure whose reward row
    has since flipped to claimed is when a player most needs telling — but
    never beside a dead "Claim 0.00 USDC" button, which reads as lost money.
  */
  if (!reveal.canClaim) {
    const alreadyClaimed = reveal.prize.kind === "won" && reveal.prize.claimed;
    if (!alreadyClaimed && !claim.error) return null;
    return (
      <div className="flex flex-col gap-2">
        {alreadyClaimed ? (
          <Button fullWidth size="lg" disabled>
            Already claimed
          </Button>
        ) : null}
        {claim.error ? (
          <ClaimErrorNotice
            error={claim.error}
            // Re-running is safe: core's preflight re-reads the on-chain
            // balance and refuses with `nothing_to_claim` rather than sending
            // a second transaction.
            onRetry={() => void claim.run()}
            onDismiss={claim.reset}
          />
        ) : null}
      </div>
    );
  }

  if (claim.error && !claim.error.retryable) {
    return (
      <ClaimErrorNotice
        error={claim.error}
        onRetry={() => void claim.run()}
        onDismiss={claim.reset}
      />
    );
  }

  if (!chainConfigured) {
    return (
      <p className="text-xs text-text-muted">
        On-chain addresses aren't configured in this build, so claiming is
        unavailable here.
      </p>
    );
  }

  if (sourceNeedsWeb) {
    return (
      <p className="text-xs text-text-muted">
        Open League.fun on the web to claim this prize with its wallet.
      </p>
    );
  }

  if (claimNote) {
    return (
      <p className="text-xs text-text-muted">
        {claimWalletLabel ? (
          <ChainLogo network={network} className="mr-1 align-middle" />
        ) : null}
        This prize belongs to {claimWalletLabel ?? "another wallet"}.{" "}
        {claimNote}
      </p>
    );
  }

  if (sourceMissingWallet) {
    return (
      <p className="text-xs text-text-muted">
        Connect a wallet linked to your account to check this prize.
        Farcaster-only accounts claim in the mini app.
      </p>
    );
  }

  if (sourceUnavailable) {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-xs text-text-muted">
          Couldn't check the on-chain prize. Your reward is still in your
          history.
        </p>
        {onRetrySource ? (
          <Button size="sm" variant="ghost" onClick={onRetrySource}>
            Retry on-chain check
          </Button>
        ) : null}
      </div>
    );
  }

  if (sourceExternal && !sourceConnected) {
    return (
      <p className="text-xs text-text-muted">
        {claimWalletLabel ? (
          <ChainLogo network={network} className="mr-1 align-middle" />
        ) : null}
        Unlock or reconnect {claimWalletLabel ?? "the credited wallet"} in your
        wallet extension, then reload. Claiming must use that address.
      </p>
    );
  }

  if (!sourcePending && claimable === 0n) {
    return (
      <p className="text-xs text-text-muted">
        The contract has no claimable prize for your linked wallets yet. Check
        back shortly.
      </p>
    );
  }

  // The contract pays the whole accumulator, not only this league's prize.
  // During the read, the button stays disabled until the signer is known.
  const prizeAmount = reveal.prize.kind === "won" ? reveal.prize.amount : 0n;
  const amount = claimable !== null && claimable > 0n ? claimable : prizeAmount;
  const claimsMore = claimable !== null && claimable > prizeAmount;

  return (
    <div className="flex flex-col gap-2">
      {/*
        `sourcePending` disables the button as a correctness gate, not a
        spinner: until the fan-out answers there is no chosen signer. See the
        prop's own doc above.
      */}
      <Button
        fullWidth
        size="lg"
        onClick={() => void claim.run()}
        loading={claim.busy || sourcePending}
        disabled={!reveal.canClaim || sourcePending}
      >
        {claim.busy
          ? "Claiming…"
          : sourcePending
            ? "Checking your wallets…"
            : `Claim ${formatUsdcAmount(amount)}`}
      </Button>

      {claimWalletLabel ? (
        <p className="text-xs text-text-muted">
          <ChainLogo network={network} className="mr-1 align-middle" />
          This prize is held by your {claimWalletLabel} wallet.{" "}
          {sourceHolderSigns
            ? "The claim is signed from it, and the USDC lands there."
            : "The claim pays it there, and your signed-in wallet signs."}
        </p>
      ) : null}

      <NetworkFeeNote signer={claim.signer} />

      {claimsMore ? (
        <p className="text-xs text-text-muted">
          One transaction collects everything the contract owes this wallet,
          including winnings from other leagues.
        </p>
      ) : null}

      {claim.busy && claim.step ? (
        <p className="flex items-center gap-2 text-xs text-text-muted">
          <Spinner size="sm" />
          {claim.step === "send"
            ? sendStepLabel(claim.signer)
            : (STEP_LABEL[claim.step] ?? "Working…")}
        </p>
      ) : null}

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

/**
 * A finished claim's receipt, and the way to the rest of the money when this
 * is not all of it.
 *
 * `Gateway.claim()` drains msg.sender and no other wallet, so on a
 * duplicate-wallet account a successful claim can leave a second accumulator
 * untouched. `claim.result` survives closing and reopening, so a bare
 * "Claimed" would tell a winner they are paid in full and never offer that
 * money again from this screen. /rewards renders one card per funded wallet.
 */
function ClaimReceipt({
  result,
  othersFunded,
  share,
}: {
  result: NonNullable<UseClaim["result"]>;
  othersFunded: number;
  share: ReactNode;
}) {
  const txUrl = result.hash ? explorerTxUrl(result.hash, result.chain) : null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone="success">Claimed</Badge>
        <p className="min-w-0 flex-1 text-sm text-text-secondary">
          <span className="font-semibold text-accent tabular-nums">
            {formatUsdcAmount(result.amount)}
          </span>{" "}
          {result.outcome === "confirmed_after_timeout"
            ? "was already on its way — the claim confirmed on-chain."
            : "is on its way to your wallet."}
        </p>
        {txUrl ? (
          <a
            href={txUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="text-xs text-accent underline underline-offset-2"
          >
            View transaction
          </a>
        ) : null}
      </div>

      {share}

      {othersFunded > 0 ? (
        <p className="text-xs text-text-muted">
          You still have winnings on{" "}
          {othersFunded === 1 ? "another wallet" : "other wallets"}. Each wallet
          is claimed separately —{" "}
          <Link
            to="/rewards"
            className="text-accent underline underline-offset-2"
          >
            open Rewards
          </Link>{" "}
          to collect the rest.
        </p>
      ) : null}
    </div>
  );
}
