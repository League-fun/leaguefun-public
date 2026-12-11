import type { ApiClient, ApiErrorCode } from "../api/client.ts";
import type {
  JoinLeagueRequest,
  JoinRefusal,
  SignedVoucher,
  SolanaVoucher,
} from "../api/types.ts";
import { type ChainInfo, chainEncoding, findChain } from "../chain/chains.ts";
import {
  encodeApplyLeague,
  encodeApplyLeagueV2,
  encodeApprove,
  isVoucherV2,
} from "../chain/encode.ts";
import { gatewayPreflight } from "../chain/gatewayConfig.ts";
import type { ChainReader } from "../chain/reads.ts";
import {
  readPaymentToken,
  readUsdcAllowance,
  readUsdcBalance,
} from "../chain/reads.ts";
import {
  readSolanaTokenBalance,
  type SolanaRpc,
  type SolanaTransactionWire,
  solanaRequestFromWire,
} from "../chain/solana.ts";
import {
  SolanaTransactionRefused,
  verifySolanaJoin,
} from "../chain/solanaVerify.ts";
import { isJoinRefusal } from "../eligibility.ts";
import type { HostAdapter } from "../host/HostAdapter.ts";
import { evmTransactionHash, HostTxError } from "../host/HostAdapter.ts";
import { approveIntent, chainJoinIntent, joinIntent } from "../host/intents.ts";
import { toHostTxError, unlessProvablyUnsent } from "../host/txErrors.ts";
import { X_ACCOUNT_RULE_COPY, X_CHECK_UNAVAILABLE_COPY } from "../identity.ts";
import {
  PayFromWalletError,
  type PayFromWalletResult,
  type RandomBytes,
} from "../payFromWallet.ts";
import {
  type FundingStore,
  fundedFrom,
  fundLeagueWallet,
  memoryFundingStore,
  type PersistedFunding,
} from "./fund.ts";

/**
 * The join flow, four steps that each fail differently:
 *
 *   1. voucher — POST /leagues/:id/join returns a signed voucher for the
 *      league's chain: a legacy or Merkle EIP-712 voucher on Base, or an
 *      Ed25519 voucher with its transaction on Solana.
 *   2. approve — USDC.approve(gateway, fee). Base only; skipped when the fee
 *      is 0 or the allowance already covers it.
 *   3. apply   — applyLeague, applyLeagueV2, or the Solana join transaction.
 *      Money moves here.
 *   4. confirm — long-poll until the indexer has seen the on-chain event.
 *
 * The flow is resumable, never double-spends, and preflights before it
 * prompts. The backend replays the same voucher for an existing pending row,
 * but only within its deadline. A `HostTxError` marked `nonRetryable` may
 * arrive after broadcast, so it stops the flow instead of resubmitting. See
 * packages/core/CLAUDE.md, "The join flow".
 */

export type JoinStep =
  | "idle"
  | "voucher"
  /** Pay from your wallet: the brought wallet funds the League.fun wallet. */
  | "fund"
  | "preflight"
  | "approve"
  | "apply"
  | "confirm"
  /** The player's wallet is in the way, and a retry alone does not fix it. See `JoinBlocker`. */
  | "blocked"
  | "refused"
  | "done";

export type JoinErrorKind =
  | "rejected"
  | "insufficient_funds"
  /** A wallet that pays its own gas holds too little ETH for the sends. */
  | "insufficient_gas"
  | "wrong_chain"
  | "voucher_expired"
  | "wrong_payment_token"
  /** The backend signs for a different Gateway, chain, or voucher tuple. */
  | "gateway_mismatch"
  | "reverted"
  | "timeout"
  | "unavailable"
  /** Gas sponsorship did not apply. The player's wallet is fine. */
  | "sponsorship_unavailable"
  /** The server refused the voucher: the wallet is not linked to this account. */
  | "wallet_not_owned"
  /** A free public league needs a linked X account. */
  | "x_not_linked"
  /** A free public league needs a follow of League.fun on X. */
  | "x_not_following"
  /** A free public league needs an active, established X account. */
  | "x_account_not_eligible"
  /** The X check got no answer. Nothing was sent, so a retry is safe. */
  | "x_check_unavailable"
  /** The sponsor paid for the wallet's Solana USDC account, and it is gone. */
  | "token_account_closed"
  /** The wallet's Solana USDC account is frozen or another wallet owns it. */
  | "token_account_unusable"
  /** Another league's live entry pass offers the USDC account. A retry later works. */
  | "token_account_pending"
  /** The brought wallet returned an ERC-6492 signature. See `payFromWallet.ts`. */
  | "undeployed_smart_wallet"
  /** Pay from your wallet named the League.fun wallet as the source. */
  | "invalid_wallets"
  /** The USDC contract's EIP-712 domain differs from the one we sign. */
  | "domain_mismatch"
  /** The brought wallet's signature came back too close to expiry. */
  | "authorization_expired"
  /** An earlier payment from the brought wallet can still land. */
  | "payment_pending"
  /** An earlier payment landed in a previous League.fun wallet. */
  | "landed_elsewhere"
  /** The backend replayed a pending entry's voucher for another wallet. */
  | "pending_other_wallet"
  | "api"
  | "unknown";

/**
 * The ways a player's own wallet blocks a join.
 *
 * A blocker is a state, not an error: each has one remedy the player can
 * perform without leaving the flow, and the persisted voucher is still good
 * when they come back.
 *
 * `no_wallet` carries no amounts because it is raised before the voucher
 * exists, so there is no authoritative fee to quote.
 *
 * Amounts are atomic units of their own asset: USDC for `insufficient_funds`
 * (invariant 2), wei for `insufficient_gas`. Formatting happens at the UI edge.
 */
export type JoinBlocker =
  /** No wallet is linked to (or hydrated for) this session yet. */
  | { kind: "no_wallet" }
  /** A wallet is present but holds less USDC than the entry fee. */
  | {
      kind: "insufficient_funds";
      /** The voucher's `expectedValue`: what the entry costs. */
      required: bigint;
      balance: bigint;
      /** `required - balance`: the minimum deposit that unblocks the join. */
      shortfall: bigint;
    }
  /** The wallet pays its own gas and holds less ETH than the sends need. */
  | {
      kind: "insufficient_gas";
      required: bigint;
      balance: bigint;
      shortfall: bigint;
    };

const NO_WALLET: JoinBlocker = { kind: "no_wallet" };

const X_GATE_REFUSAL = {
  x_not_linked: "Connect your X account to join this free league.",
  x_not_following: "Follow League.fun on X to join this free league.",
  x_account_not_eligible: X_ACCOUNT_RULE_COPY,
  x_check_unavailable: X_CHECK_UNAVAILABLE_COPY,
};

/**
 * Is the wallet in the way, and how? Pure, so the sheet and the flow cannot
 * disagree about whether a deposit is needed.
 *
 * A free league (`expectedValue === 0n`) is never blocked by a balance: the
 * contract pulls nothing. A missing wallet still blocks, because `applyLeague`
 * needs a sender.
 */
export function joinBlocker(params: {
  walletAddress: string | null;
  expectedValue: bigint;
  balance: bigint;
}): JoinBlocker | null {
  if (!params.walletAddress) return NO_WALLET;
  if (params.expectedValue > 0n && params.balance < params.expectedValue) {
    return {
      kind: "insufficient_funds",
      required: params.expectedValue,
      balance: params.balance,
      shortfall: params.expectedValue - params.balance,
    };
  }
  return null;
}

/**
 * Gas limits for the two sends, above `packages/contracts/.gas-snapshot`:
 * `applyLeague` costs 429,159 on its most expensive path, a paid entry with a
 * referral. A USDC approve costs about 56,000.
 */
const APPLY_GAS = 450_000n;
const APPROVE_GAS = 60_000n;
/**
 * `receiveWithAuthorization` to a fresh payee estimates at 145,884 on Base
 * USDC with a passkey Coinbase Smart Wallet signer, the largest case measured
 * (Base fork, block 52544282). Plus 15%, rounded up: longer WebAuthn data and
 * multi-owner ERC-1271 wallets cost more. Too low lets the send start without
 * the ETH to finish. Re-measure: `packages/contracts/script/ops/measure-receive-gas.sh`.
 */
const RECEIVE_GAS = 170_000n;

/**
 * The gas price can rise between the read and the send, and Base adds an L1
 * data fee that the gas price does not include.
 */
const GAS_PRICE_HEADROOM = 2n;

/** Wei a self-paid join needs: the sends it makes, at twice today's price. */
export function requiredGasWei(params: {
  gasPrice: bigint;
  needsApprove: boolean;
  /** Pay from your wallet adds the League.fun wallet's receive send. */
  needsFund?: boolean;
}): bigint {
  const units =
    APPLY_GAS +
    (params.needsApprove ? APPROVE_GAS : 0n) +
    (params.needsFund ? RECEIVE_GAS : 0n);
  return units * params.gasPrice * GAS_PRICE_HEADROOM;
}

/**
 * The gas half of the preflight. Null when the surface sponsors the gas, or
 * when the wallet holds enough ETH. A Farcaster host wallet pays its own gas
 * (docs/DECISIONS.md, 2026-09-14).
 */
async function gasBlocker(
  deps: JoinFlowDeps,
  walletAddress: `0x${string}`,
  plan: JoinPlan,
  needsFund = false,
): Promise<JoinBlocker | null> {
  if ((await deps.host.gasPolicy()) !== "self") return null;
  const [balance, gasPrice] = await Promise.all([
    deps.chain.getBalance({ address: walletAddress }),
    deps.chain.getGasPrice(),
  ]);
  const required = requiredGasWei({
    gasPrice,
    needsApprove: plan.needsApprove,
    needsFund,
  });
  if (balance >= required) return null;
  return {
    kind: "insufficient_gas",
    required,
    balance,
    shortfall: required - balance,
  };
}

export class JoinError extends Error {
  readonly kind: JoinErrorKind;
  readonly step: JoinStep;
  /** False when a retry could double-spend. */
  readonly retryable: boolean;
  readonly refusal: JoinRefusal | null;

  constructor(
    kind: JoinErrorKind,
    step: JoinStep,
    message: string,
    retryable = true,
    refusal: JoinRefusal | null = null,
  ) {
    super(message);
    this.name = "JoinError";
    this.kind = kind;
    this.step = step;
    this.retryable = retryable;
    this.refusal = refusal;
  }
}

/** The voucher names a fee other than the one the player saw. */
function feeMismatch(): JoinError {
  return new JoinError(
    "gateway_mismatch",
    "voucher",
    "The server asked for a different entry fee than this page shows, so nothing was sent. Reload the league and try again.",
    false,
  );
}

/** A transaction the API built does not match the join, so nothing was sent. */
function transactionRefused(cause: SolanaTransactionRefused): JoinError {
  return new JoinError(
    "gateway_mismatch",
    "preflight",
    `${cause.message} Nothing was sent. Contact support.`,
    false,
  );
}

/**
 * A Solana voucher and the transaction the API built around it. The team
 * rides along because a retry asks the API again for the same voucher with a
 * transaction built from the league's current state.
 */
export interface SolanaJoinTicket {
  encoding: "solana";
  chain: string;
  voucher: SolanaVoucher;
  transaction: SolanaTransactionWire;
  team: Omit<JoinLeagueRequest, "wallet_address">;
}

/** A Base voucher (legacy or Merkle), or a Solana ticket. */
export type JoinVoucher = SignedVoucher | SolanaJoinTicket;

export function isSolanaTicket(
  voucher: JoinVoucher | null | undefined,
): voucher is SolanaJoinTicket {
  return (
    voucher !== null &&
    voucher !== undefined &&
    (voucher as Partial<SolanaJoinTicket>).encoding === "solana"
  );
}

export interface JoinState {
  leagueId: string;
  step: JoinStep;
  /** Present once the voucher is issued. */
  voucher: JoinVoucher | null;
  approveHash: `0x${string}` | null;
  /** The apply transaction's hash, or its signature on Solana. */
  applyHash: string | null;
  /**
   * Set exactly when `step === "blocked"`, and cleared when the flow re-enters
   * preflight. The UI renders this instead of the error panel: the remedy is a
   * deposit or a wallet, not a retry.
   */
  blocker: JoinBlocker | null;
  /** The eligibility code when `step === "refused"`. */
  refusal?: JoinRefusal | null;
  /**
   * The transfer from the brought wallet, once mined. When it is set and
   * `error` is too, the USDC is on the League.fun wallet and a retry joins
   * without a new transfer. Absent or null: nothing was transferred.
   */
  funded?: PayFromWalletResult | null;
  error: JoinError | null;
}

/** A resumable in-flight join, as persisted by the host app. */
export interface PersistedJoin {
  leagueId: string;
  /** A 0x address on Base, a base58 address on Solana. */
  walletAddress: string;
  voucher: JoinVoucher;
  step: JoinStep;
  applyHash: string | null;
  savedAt: number;
}

/**
 * Storage seam, so core stays DOM-free. Synchronous: a resume decision must be
 * made during the first render, not a tick later.
 */
export interface JoinStore {
  read(leagueId: string): PersistedJoin | null;
  write(record: PersistedJoin): void;
  clear(leagueId: string): void;
  /** Every in-flight join, so the app can offer to resume after a reload. */
  list(): PersistedJoin[];
  /**
   * Pay from your wallet's signed authorization (`join/fund.ts`). Optional:
   * without them it lives in memory and does not survive a reload.
   */
  readFunding?(leagueId: string): PersistedFunding | null;
  writeFunding?(record: PersistedFunding): void;
  clearFunding?(leagueId: string): void;
}

/**
 * The app's store, backed by memory: a storage write that fails must not let
 * a retry in the same session sign a second authorization.
 */
function fundingStoreOf(store: JoinStore): FundingStore {
  const memory = memoryFundingStore();
  return {
    readFunding: (leagueId) =>
      store.readFunding?.(leagueId) ?? memory.readFunding(leagueId),
    writeFunding: (record) => {
      memory.writeFunding(record);
      store.writeFunding?.(record);
    },
    clearFunding: (leagueId) => {
      memory.clearFunding(leagueId);
      store.clearFunding?.(leagueId);
    },
  };
}

export interface JoinFlowDeps {
  api: ApiClient;
  host: HostAdapter;
  chain: ChainReader;
  store: JoinStore;
  addresses: {
    gateway: `0x${string}`;
    usdc: `0x${string}`;
  };
  chainId: number;
  /** `GET /chains`, read at call time: names the chain and its token. */
  chains?: () => readonly ChainInfo[] | undefined;
  /** Reads a Solana wallet's balance before the join asks for money. */
  solanaRpc?: SolanaRpc;
  /** Injected for tests. */
  now?: () => number;
  /** Injected for tests — the confirm loop's backoff. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected for tests — the pay-from-wallet nonce. */
  randomBytes?: RandomBytes;
  /**
   * Runs `task` alone across every tab of this account. Without it, two tabs
   * can each read no saved authorization and each sign one.
   */
  lock?: <T>(name: string, task: () => Promise<T>) => Promise<T>;
}

export interface JoinInput {
  leagueId: string;
  /** The league's chain key; empty or absent means this box's Base chain. */
  chain?: string;
  team: Omit<JoinLeagueRequest, "wallet_address">;
  /**
   * The entry fee the player saw, atomic USDC. The League.fun wallet signs
   * with no prompt, so a voucher for any other amount is refused.
   */
  expectedFee: bigint;
  /**
   * Pay from your wallet: `from` covers the League.fun wallet's shortfall
   * against `amount` (atomic USDC, the entry fee the player saw) before the
   * voucher is requested. Absent: the League.fun wallet pays alone.
   */
  fund?: { from: `0x${string}`; amount: bigint };
}

/**
 * A voucher must have this much life left to be worth submitting. A voucher
 * that expires in-flight burns gas on a guaranteed `VoucherExpired` revert.
 */
export const VOUCHER_MIN_REMAINING_MS = 45_000;

/** Persisted joins older than this are stale — the voucher cannot still be valid. */
export const JOIN_RESUME_MAX_AGE_MS = 60 * 60 * 1000;

/** The confirm long-poll returns after ~30s server-side; loop a few times. */
const CONFIRM_ATTEMPTS = 6;
const CONFIRM_BACKOFF_MS = 2_000;

/** How long a join waits for the API to read a league it has not seen yet. */
const NOT_LIVE_ATTEMPTS = 30;
const NOT_LIVE_BACKOFF_MS = 3_000;

/** The API has not read the league from its chain yet; a retry will pass. */
function isNotYetLive(response: {
  ok: boolean;
  status?: number;
  error?: string;
}): boolean {
  return (
    !response.ok &&
    response.status === 409 &&
    /not yet live|retry shortly/i.test(response.error ?? "")
  );
}

export interface JoinPlan {
  /** Skip the approve prompt entirely when false. */
  needsApprove: boolean;
  /** The exact atomic amount to approve — the voucher's expectedValue. */
  approveAmount: bigint;
}

/**
 * Decide whether an approve is needed.
 *
 * Throws on insufficient balance rather than returning it: no plan succeeds,
 * and an error field the caller must re-check is one a caller can skip.
 */
export function planJoin(params: {
  expectedValue: bigint;
  balance: bigint;
  allowance: bigint;
}): JoinPlan {
  const { expectedValue, balance, allowance } = params;
  if (expectedValue === 0n) {
    // Free league: the contract pulls nothing, so no allowance is needed.
    return { needsApprove: false, approveAmount: 0n };
  }
  if (balance < expectedValue) {
    throw new JoinError(
      "insufficient_funds",
      "preflight",
      "Not enough USDC to cover the entry fee.",
    );
  }
  return {
    needsApprove: allowance < expectedValue,
    approveAmount: expectedValue,
  };
}

/** Has the voucher expired, or will it before we can plausibly mine it? */
export function isVoucherUsable(
  voucher: JoinVoucher,
  nowMs: number,
  bufferMs: number = VOUCHER_MIN_REMAINING_MS,
): boolean {
  const expiresAtSeconds = isSolanaTicket(voucher)
    ? voucher.voucher.expires_at
    : voucher.deadline;
  return expiresAtSeconds * 1000 - nowMs > bufferMs;
}

/** Is a persisted join worth resuming, or should it be discarded? */
export function isResumable(
  record: PersistedJoin,
  nowMs: number,
  maxAgeMs: number = JOIN_RESUME_MAX_AGE_MS,
): boolean {
  if (record.step === "done" || record.step === "idle") return false;
  // Confirmation does not use the voucher. Keep polling until the backend
  // resolves the application, even after the local record becomes old.
  if (record.step === "confirm") return true;
  if (nowMs - record.savedAt > maxAgeMs) return false;
  // A `blocked` record stays resumable: the player left to deposit, and the
  // same voucher is still theirs while it lives.
  return isVoucherUsable(record.voucher, nowMs, 0);
}

function initialState(leagueId: string): JoinState {
  return {
    leagueId,
    step: "idle",
    voucher: null,
    approveHash: null,
    applyHash: null,
    blocker: null,
    refusal: null,
    funded: null,
    error: null,
  };
}

/** Translate a host/tx failure into a join failure without losing the kind. */
function asJoinError(error: unknown, step: JoinStep): JoinError {
  if (error instanceof JoinError) return error;
  if (error instanceof PayFromWalletError) {
    const kind =
      error.kind === "insufficient_sol"
        ? "insufficient_gas"
        : error.kind === "wrong_solana_network"
          ? "wrong_chain"
          : error.kind;
    return new JoinError(kind, step, error.message, error.retryable);
  }
  if (error instanceof HostTxError) {
    return new JoinError(error.kind, step, error.message, !error.nonRetryable);
  }
  const hostError = toHostTxError(error);
  return new JoinError(
    hostError.kind,
    step,
    hostError.message,
    !hostError.nonRetryable,
  );
}

async function assertCanTransact(deps: JoinFlowDeps): Promise<void> {
  if (!(await deps.host.canTransact(deps.chainId))) {
    throw new JoinError(
      "wrong_chain",
      "preflight",
      "Your wallet can't sign on the network League.fun uses.",
    );
  }
}

/**
 * The backend signs the voucher's EIP-712 digest over (chainId,
 * verifyingContract, VOUCHER_TYPEHASH). A backend signing for a different
 * Gateway, chain, or field list produces a well-formed voucher that fails
 * signature recovery on-chain, which is invisible without asking.
 *
 * Only a verified disagreement is fatal. `unanswerable` covers an unreachable
 * endpoint and a 200 with no usable body alike: blocking joins on an advisory
 * endpoint would add a failure mode.
 */
async function assertGatewayMatches(deps: JoinFlowDeps): Promise<void> {
  const pre = await gatewayPreflight(deps.api, {
    chainId: deps.chainId,
    gateway: deps.addresses.gateway,
  });
  if (!pre.ok && !pre.unanswerable) {
    throw new JoinError(
      "gateway_mismatch",
      "preflight",
      "This app and the server disagree about the contract to use, so nothing was sent. Contact support.",
      false,
    );
  }
}

/** Approving the wrong ERC-20 succeeds silently and then applyLeague reverts. */
async function assertPaymentToken(deps: JoinFlowDeps): Promise<void> {
  const paymentToken = await readPaymentToken(deps.chain, {
    gatewayAddress: deps.addresses.gateway,
  });
  if (paymentToken.toLowerCase() !== deps.addresses.usdc.toLowerCase()) {
    throw new JoinError(
      "wrong_payment_token",
      "preflight",
      "This app is configured with the wrong payment token. Contact support.",
      false,
    );
  }
}

/**
 * True when the player already joined. Pay from your wallet asks before it
 * funds: a finished join leaves the wallet short by the fee, and the fund
 * step would read that as a shortfall. A failed read sends nothing.
 */
async function isParticipant(
  deps: JoinFlowDeps,
  leagueId: string,
): Promise<boolean> {
  const league = await deps.api.getLeague(leagueId);
  if (!league.ok) {
    throw new JoinError(
      "api",
      "preflight",
      "Could not check this league. Nothing was sent. Try again.",
    );
  }
  return league.data.joined;
}

/**
 * Pay from your wallet, before the voucher: a failed preflight moves no USDC,
 * and a slow wallet prompt cannot expire a voucher.
 */
async function fundBeforeVoucher(
  deps: JoinFlowDeps,
  fundings: FundingStore,
  state: JoinState,
  walletAddress: `0x${string}`,
  fund: NonNullable<JoinInput["fund"]>,
  emit: (state: JoinState) => void,
): Promise<JoinState> {
  if (fund.amount <= 0n) return state;
  const preflight: JoinState = { ...state, step: "preflight", blocker: null };
  emit(preflight);
  let gasShort: JoinBlocker | null;
  try {
    await assertCanTransact(deps);
    await assertGatewayMatches(deps);
    await assertPaymentToken(deps);
    const allowance = await readUsdcAllowance(deps.chain, {
      usdcAddress: deps.addresses.usdc,
      owner: walletAddress,
      spender: deps.addresses.gateway,
    });
    const plan = {
      needsApprove: allowance < fund.amount,
      approveAmount: fund.amount,
    };
    gasShort = await gasBlocker(deps, walletAddress, plan, true);
  } catch (error) {
    throw asJoinError(error, "preflight");
  }
  if (gasShort) {
    emit({ ...preflight, step: "blocked", blocker: gasShort });
    throw new JoinError(
      "insufficient_gas",
      "blocked",
      "Not enough ETH to pay the network fee.",
    );
  }

  const funding: JoinState = { ...preflight, step: "fund" };
  emit(funding);
  let funded: PayFromWalletResult | null;
  const fundOnce = () =>
    fundLeagueWallet({
      host: deps.host,
      chain: deps.chain,
      store: fundings,
      chainId: deps.chainId,
      usdcAddress: deps.addresses.usdc,
      leagueId: state.leagueId,
      from: fund.from,
      to: walletAddress,
      amount: fund.amount,
      now: deps.now ?? (() => Date.now()),
      ...(deps.randomBytes ? { randomBytes: deps.randomBytes } : {}),
    });
  try {
    // From the read of the saved authorization until a new one is stored.
    funded = deps.lock
      ? await deps.lock(`fund:${state.leagueId}`, fundOnce)
      : await fundOnce();
  } catch (error) {
    throw asJoinError(error, "fund");
  }
  const next: JoinState = { ...funding, funded };
  emit(next);
  return next;
}

export interface JoinFlow {
  /** Run the whole sequence. Resumes automatically if a record exists. */
  run(
    input: JoinInput,
    onState?: (state: JoinState) => void,
  ): Promise<JoinState>;
  /** Resume a persisted join after a reload. Null when nothing to resume. */
  resume(
    leagueId: string,
    onState?: (state: JoinState) => void,
  ): Promise<JoinState | null>;
  /** Every resumable in-flight join. */
  pending(): PersistedJoin[];
  /** Give up on an in-flight join (user dismissed the resume prompt). */
  abandon(leagueId: string): void;
}

/** A voucher's persisted state, advanced one step at a time. */
interface Stepper {
  readonly current: JoinState;
  advance(next: Partial<JoinState>): JoinState;
}

export function createJoinFlow(deps: JoinFlowDeps): JoinFlow {
  const now = deps.now ?? (() => Date.now());
  const fundings = fundingStoreOf(deps.store);
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  function persist(state: JoinState, walletAddress: string): void {
    if (!state.voucher) return;
    deps.store.write({
      leagueId: state.leagueId,
      walletAddress,
      voucher: state.voucher,
      step: state.step,
      applyHash: state.applyHash,
      savedAt: now(),
    });
  }

  function stepper(
    state: JoinState,
    walletAddress: string,
    emit: (state: JoinState) => void,
  ): Stepper {
    let current = state;
    return {
      get current() {
        return current;
      },
      advance(next) {
        current = { ...current, ...next };
        persist(current, walletAddress);
        emit(current);
        return current;
      },
    };
  }

  /** Steps 2-3 on Base, for a legacy or a Merkle voucher. */
  async function driveEvm(
    run: Stepper,
    voucher: SignedVoucher,
    walletAddress: `0x${string}`,
  ): Promise<void> {
    const expectedValue = BigInt(voucher.expectedValue);

    // `blocker: null` on the way in: a resume after a deposit must not paint
    // the old shortfall over a preflight that is about to pass.
    run.advance({ step: "preflight", error: null, blocker: null });

    await assertCanTransact(deps);
    if (!isVoucherUsable(voucher, now())) {
      throw new JoinError(
        "voucher_expired",
        "preflight",
        "This join request expired. Start again to get a fresh one.",
      );
    }
    await assertGatewayMatches(deps);

    let plan: JoinPlan;
    if (expectedValue === 0n) {
      plan = planJoin({ expectedValue, balance: 0n, allowance: 0n });
    } else {
      await assertPaymentToken(deps);
      const [balance, allowance] = await Promise.all([
        readUsdcBalance(deps.chain, {
          usdcAddress: deps.addresses.usdc,
          owner: walletAddress,
        }),
        readUsdcAllowance(deps.chain, {
          usdcAddress: deps.addresses.usdc,
          owner: walletAddress,
          spender: deps.addresses.gateway,
        }),
      ]);
      // Checked before `planJoin` so the sheet gets the shortfall it names.
      // `planJoin` keeps its own throw so no caller can skip the check.
      const blocked = joinBlocker({ walletAddress, expectedValue, balance });
      if (blocked) {
        run.advance({ step: "blocked", blocker: blocked });
        throw new JoinError(
          "insufficient_funds",
          "blocked",
          "Not enough USDC to cover the entry fee.",
        );
      }
      plan = planJoin({ expectedValue, balance, allowance });
    }

    const gasShort = await gasBlocker(deps, walletAddress, plan);
    if (gasShort) {
      run.advance({ step: "blocked", blocker: gasShort });
      throw new JoinError(
        "insufficient_gas",
        "blocked",
        "Not enough ETH to pay the network fee.",
      );
    }

    if (plan.needsApprove) {
      run.advance({ step: "approve" });
      const approved = await deps.host.sendTransaction({
        ...encodeApprove({
          usdcAddress: deps.addresses.usdc,
          spender: deps.addresses.gateway,
          value: plan.approveAmount,
        }),
        from: walletAddress,
        // No wallet modal on a wallet we provisioned; see the apply send
        // below. The intent still travels, because an external wallet's own
        // prompt renders it.
        signing: "auto",
        intent: approveIntent({
          amount: plan.approveAmount,
          spender: deps.addresses.gateway,
          chainId: deps.chainId,
        }),
      });
      run.advance({ approveHash: evmTransactionHash(approved) });
    }

    // Money moves here.
    run.advance({ step: "apply" });
    const apply = isVoucherV2(voucher)
      ? encodeApplyLeagueV2({ gatewayAddress: deps.addresses.gateway, voucher })
      : encodeApplyLeague({ gatewayAddress: deps.addresses.gateway, voucher });
    try {
      const applied = await deps.host.sendTransaction({
        ...apply,
        // The voucher is signed for this caller. Another sender reverts.
        from: walletAddress,
        /**
         * Both sends skip the wallet modal when the signer is a wallet we
         * provisioned. The app confirms instead: the draft CTA names the fee
         * and the join sheet shows each step. A wallet the player brought
         * still prompts, because the adapters ignore the flag there. See
         * docs/DECISIONS.md.
         */
        signing: "auto",
        intent: joinIntent({
          entryFee: expectedValue,
          gatewayAddress: deps.addresses.gateway,
          chainId: deps.chainId,
        }),
      });
      run.advance({ applyHash: evmTransactionHash(applied) });
    } catch (error) {
      // AlreadyInLeague() means a previous attempt landed on-chain and only
      // the backend confirmation is missing. Fall through to the confirm poll
      // instead of failing.
      const message = error instanceof Error ? error.message : "";
      if (!/AlreadyInLeague/i.test(message)) throw error;
    }
  }

  /**
   * The Solana program keeps no join nonce, so a replayed voucher charges the
   * wallet again (DECISIONS 2026-09-23 #9). A send that may have left is
   * therefore never repeated: a resume past it asks the API whether the
   * application landed, and waits.
   */
  async function driveSolana(
    run: Stepper,
    ticket: SolanaJoinTicket,
    walletAddress: string,
    startAt: JoinStep,
  ): Promise<void> {
    // Past the send, confirmJoin asks the application before it polls.
    if (startAt === "confirm" || startAt === "apply") return;

    run.advance({ step: "preflight", error: null, blocker: null });
    const live =
      startAt === "voucher"
        ? ticket
        : await refreshSolanaTicket(
            run.current.leagueId,
            ticket,
            walletAddress,
          );
    if (live !== ticket) run.advance({ voucher: live });
    if (!isVoucherUsable(live, now())) {
      throw new JoinError(
        "voucher_expired",
        "preflight",
        "This join request expired. Start again to get a fresh one.",
      );
    }
    const amount = BigInt(live.voucher.amount);
    await solanaBalanceGate(run, live, walletAddress, amount);
    await verifyJoinTransaction(live, walletAddress, amount);

    run.advance({ step: "apply" });
    try {
      const sent = await deps.host.sendTransaction(
        solanaRequestFromWire(live.transaction, {
          signing: "auto",
          intent: chainJoinIntent({
            entryFee: amount,
            chainName: chainNameOf(live.chain),
          }),
        }),
      );
      run.advance({
        applyHash: sent.encoding === "solana" ? sent.signature : null,
      });
    } catch (error) {
      const failure = unlessProvablyUnsent(error);
      // Provably never sent: a retry may ask for a fresh transaction.
      if (!failure.nonRetryable) run.advance({ step: "preflight" });
      throw failure;
    }
  }

  async function verifyJoinTransaction(
    ticket: SolanaJoinTicket,
    walletAddress: string,
    amount: bigint,
  ): Promise<void> {
    const chain = findChain(deps.chains?.(), ticket.chain);
    if (!chain?.program) {
      throw new JoinError(
        "unavailable",
        "preflight",
        "This app could not check the join transaction yet. Nothing was sent. Try again.",
      );
    }
    try {
      await verifySolanaJoin(ticket.transaction, {
        chain: chain.key,
        program: chain.program,
        mint: chain.payment_token,
        wallet: walletAddress,
        amount,
      });
    } catch (error) {
      if (error instanceof SolanaTransactionRefused) {
        throw transactionRefused(error);
      }
      throw error;
    }
  }

  function chainNameOf(key: string): string {
    return findChain(deps.chains?.(), key)?.name ?? "Solana";
  }

  /**
   * The same voucher, with a transaction built from the league's current
   * state: a join that lost a race to another join fails on stale roots. A
   * refresh that fails keeps the ticket, and the program decides.
   */
  async function refreshSolanaTicket(
    leagueId: string,
    ticket: SolanaJoinTicket,
    walletAddress: string,
  ): Promise<SolanaJoinTicket> {
    const response = await deps.api.joinLeague(leagueId, {
      ...ticket.team,
      wallet_address: walletAddress,
    });
    if (
      !response.ok ||
      response.data.encoding !== "solana" ||
      !response.data.transaction
    ) {
      return ticket;
    }
    // The first voucher carried the fee the player saw.
    if (response.data.voucher.amount !== ticket.voucher.amount) {
      throw feeMismatch();
    }
    return {
      ...ticket,
      voucher: response.data.voucher,
      transaction: response.data.transaction,
    };
  }

  /** A send may have left: final or unknown waits; failed starts over. */
  async function awaitApplication(leagueId: string): Promise<void> {
    const application = await deps.api.getLeagueApplication(leagueId);
    if (application.ok && application.data.state === "failed") {
      deps.store.clear(leagueId);
      throw new JoinError(
        "voucher_expired",
        "preflight",
        "Your last join attempt did not land and its pass expired. Start again to get a fresh one.",
      );
    }
  }

  /** Solana and Merkle joins have an application row; a legacy voucher does not. */
  function hasApplication(voucher: JoinVoucher): boolean {
    return isSolanaTicket(voucher) || isVoucherV2(voucher);
  }

  async function solanaBalanceGate(
    run: Stepper,
    ticket: SolanaJoinTicket,
    walletAddress: string,
    amount: bigint,
  ): Promise<void> {
    const mint = findChain(deps.chains?.(), ticket.chain)?.payment_token;
    if (amount === 0n || !mint || !deps.solanaRpc) return;
    let balance: bigint;
    try {
      balance = await readSolanaTokenBalance(deps.solanaRpc, {
        owner: walletAddress,
        mint,
      });
    } catch {
      // An unreadable balance is not a shortfall; the program decides.
      return;
    }
    const blocked = joinBlocker({
      walletAddress,
      expectedValue: amount,
      balance,
    });
    if (blocked) {
      run.advance({ step: "blocked", blocker: blocked });
      throw new JoinError(
        "insufficient_funds",
        "blocked",
        "Not enough USDC to cover the entry fee.",
      );
    }
  }

  /**
   * Step 4, on every chain. A failed application can never become a
   * membership, so it ends the poll here; otherwise a resumed confirm would
   * poll forever with no way for the player to start over.
   */
  async function confirmJoin(run: Stepper): Promise<JoinState> {
    const leagueId = run.current.leagueId;
    const voucher = run.current.voucher;
    if (voucher && hasApplication(voucher)) {
      await awaitApplication(leagueId);
    }
    run.advance({ step: "confirm" });
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt += 1) {
      const result = await deps.api.confirmParticipation(leagueId);
      if (result.ok && result.data.confirmed) {
        deps.store.clear(leagueId);
        fundings.clearFunding(leagueId);
        return { ...run.current, step: "done", error: null };
      }
      if (!result.ok && result.status !== 408 && result.status !== 0) {
        throw new JoinError("api", "confirm", result.error);
      }
      if (attempt < CONFIRM_ATTEMPTS - 1) await sleep(CONFIRM_BACKOFF_MS);
    }
    // The chain accepted it and the indexer lags. The record stays persisted
    // so a reload resumes the poll.
    throw new JoinError(
      "timeout",
      "confirm",
      "Your entry is on-chain but our servers haven't caught up yet. It will appear shortly.",
      true,
    );
  }

  /**
   * Steps 2-4. A fresh run starts at "voucher", a resume at the persisted
   * step: one code path for both, so they cannot disagree about whether money
   * already moved.
   */
  async function drive(
    state: JoinState,
    walletAddress: string,
    emit: (state: JoinState) => void,
    startAt: JoinStep,
  ): Promise<JoinState> {
    const voucher = state.voucher;
    if (!voucher) {
      throw new JoinError("unknown", state.step, "No voucher to submit.");
    }
    const run = stepper(state, walletAddress, emit);
    try {
      if (isSolanaTicket(voucher)) {
        await driveSolana(run, voucher, walletAddress, startAt);
      } else if (startAt !== "confirm") {
        // On a resume past apply, go straight to the confirm poll:
        // re-submitting a consumed voucher would double-spend.
        await driveEvm(run, voucher, walletAddress as `0x${string}`);
      }
      const done = await confirmJoin(run);
      emit(done);
      return done;
    } catch (error) {
      // Tag the throw with the step that actually failed.
      throw asJoinError(error, run.current.step);
    }
  }

  /**
   * Hold the last state emitted, including the ones `drive` produced
   * internally. Without it, the error state a subscriber sees carries a stale
   * step.
   */
  function tracked(onState: ((state: JoinState) => void) | undefined) {
    let latest: JoinState | null = null;
    return {
      emit: (state: JoinState) => {
        latest = state;
        onState?.(state);
      },
      latest: () => latest,
    };
  }

  /** The wallet of the league's chain: EVM on Base, Solana on Solana. */
  async function walletFor(
    chain: string | undefined,
  ): Promise<string | null | undefined> {
    const encoding = chain ? chainEncoding(chain) : "evm";
    if (encoding === null) return undefined;
    return encoding === "solana"
      ? deps.host.getSolanaWalletAddress()
      : deps.host.getActiveWalletAddress();
  }

  /** An ambiguous send or active blocker must not be replaced by a voucher. */
  function replacementIsUnsafe(record: PersistedJoin): boolean {
    return ["apply", "confirm", "blocked"].includes(record.step);
  }

  function walletMatchesRecord(
    record: PersistedJoin,
    walletAddress: string,
  ): boolean {
    return isSolanaTicket(record.voucher)
      ? record.walletAddress === walletAddress
      : record.walletAddress.toLowerCase() === walletAddress.toLowerCase();
  }

  function unresolvedRecordError(record: PersistedJoin): JoinError {
    return new JoinError(
      "unknown",
      record.step,
      "An earlier join is still unresolved. Resume or abandon it before starting again.",
      false,
    );
  }

  /**
   * The backend replays a pending entry's voucher for the wallet that started
   * it, which differs after the mini app changes signer. Any other sender
   * reverts. A retry replays the same voucher until the scheduler deletes the
   * pending row, so it is not offered.
   */
  function pendingOtherWallet(): JoinError {
    return new JoinError(
      "pending_other_wallet",
      "voucher",
      "An earlier entry to this league from another of your wallets is still pending. No entry fee was paid. Try again later.",
      false,
    );
  }

  /**
   * Pay from your wallet signs a Base USDC authorization, so it applies only
   * to a league on an EVM chain.
   */
  function fundOf(input: JoinInput): NonNullable<JoinInput["fund"]> | null {
    if (!input.fund) return null;
    if (input.chain && chainEncoding(input.chain) !== "evm") {
      throw new JoinError(
        "unavailable",
        "idle",
        "Paying from another wallet is not available on this chain.",
        false,
      );
    }
    return input.fund;
  }

  /**
   * Pay from your wallet first restarts a join that nothing paid for yet, and
   * the backend replays its voucher. Resuming it would block on the same
   * shortfall the payment is for.
   */
  function fundReplacesRecord(
    input: JoinInput,
    record: PersistedJoin,
  ): boolean {
    return (
      input.fund !== undefined &&
      !isSolanaTicket(record.voucher) &&
      record.step !== "apply" &&
      record.step !== "confirm"
    );
  }

  /**
   * A finished join leaves the wallet short by the fee, and the fund step
   * would read that as a shortfall, so a join finished in another tab ends
   * here as `done`.
   */
  async function fundJoin(
    state: JoinState,
    walletAddress: `0x${string}`,
    fund: NonNullable<JoinInput["fund"]>,
    emit: (state: JoinState) => void,
  ): Promise<JoinState> {
    if (await isParticipant(deps, state.leagueId)) {
      deps.store.clear(state.leagueId);
      fundings.clearFunding(state.leagueId);
      const done: JoinState = { ...state, step: "done", error: null };
      emit(done);
      return done;
    }
    return fundBeforeVoucher(deps, fundings, state, walletAddress, fund, emit);
  }

  async function issueVoucher(
    input: JoinInput,
    walletAddress: string,
  ): Promise<JoinVoucher> {
    const request = { ...input.team, wallet_address: walletAddress };
    let response = await deps.api.joinLeague(input.leagueId, request);
    // A league created a moment ago is on-chain before the API has read it,
    // and the API answers 409 until it has; the wait is seconds.
    for (
      let attempt = 1;
      attempt < NOT_LIVE_ATTEMPTS && isNotYetLive(response);
      attempt += 1
    ) {
      await sleep(NOT_LIVE_BACKOFF_MS);
      response = await deps.api.joinLeague(input.leagueId, request);
    }
    if (!response.ok) throw joinRefusalError(response);
    const data = response.data;
    if (data.encoding !== "solana") {
      if (data.voucher.caller.toLowerCase() !== walletAddress.toLowerCase()) {
        throw pendingOtherWallet();
      }
      if (BigInt(data.voucher.expectedValue) !== input.expectedFee) {
        throw feeMismatch();
      }
      return data.voucher;
    }
    if (!data.transaction) {
      throw new JoinError(
        "api",
        "voucher",
        "The server returned no transaction for this join.",
        false,
      );
    }
    if (data.transaction.from !== walletAddress) throw pendingOtherWallet();
    if (BigInt(data.voucher.amount) !== input.expectedFee) throw feeMismatch();
    return {
      encoding: "solana",
      chain: data.chain,
      voucher: data.voucher,
      transaction: data.transaction,
      team: input.team,
    };
  }

  async function run(
    input: JoinInput,
    onState?: (state: JoinState) => void,
  ): Promise<JoinState> {
    const tracker = tracked(onState);
    const emit = tracker.emit;
    let state = initialState(input.leagueId);
    emit(state);

    const walletAddress = await walletFor(input.chain);
    if (walletAddress === undefined) {
      const error = new JoinError(
        "unavailable",
        "idle",
        "This league runs on a chain this app cannot join.",
        false,
      );
      emit({ ...state, error });
      throw error;
    }
    if (walletAddress === null) {
      // Raised before the voucher is requested: an entry pass signed for a
      // wallet that does not exist spends a voucher on a certain failure.
      const error = new JoinError(
        "unavailable",
        "blocked",
        "Connect a wallet before joining.",
      );
      state = { ...state, step: "blocked", blocker: NO_WALLET, error };
      emit(state);
      throw error;
    }

    let record = deps.store.read(input.leagueId);
    if (record && !fundReplacesRecord(input, record)) {
      const resumed = await resume(input.leagueId, onState);
      if (resumed) return resumed;
      record = deps.store.read(input.leagueId);
      if (record && replacementIsUnsafe(record)) {
        const error = unresolvedRecordError(record);
        emit({
          ...state,
          step: record.step,
          voucher: record.voucher,
          applyHash: record.applyHash,
          error,
        });
        throw error;
      }
      if (record) deps.store.clear(input.leagueId);
    }

    try {
      const fund = fundOf(input);
      if (fund) {
        // fundOf admits an EVM chain only, so the wallet is a 0x address.
        state = await fundJoin(
          state,
          walletAddress as `0x${string}`,
          fund,
          emit,
        );
        if (state.step === "done") return state;
      }
      state = { ...state, step: "voucher" };
      emit(state);
      state = { ...state, voucher: await issueVoucher(input, walletAddress) };
      // Persist before the first wallet prompt: a reload mid-sign must reuse
      // this voucher, not request a second one.
      persist(state, walletAddress);
      emit(state);

      return await drive(state, walletAddress, emit, "voucher");
    } catch (error) {
      const joinError = asJoinError(error, state.step);
      state = joinError.refusal
        ? {
            ...(tracker.latest() ?? state),
            step: "refused",
            refusal: joinError.refusal,
            error: joinError,
          }
        : { ...(tracker.latest() ?? state), error: joinError };
      emit(state);
      throw joinError;
    }
  }

  async function resume(
    leagueId: string,
    onState?: (state: JoinState) => void,
  ): Promise<JoinState | null> {
    const record = deps.store.read(leagueId);
    if (!record) return null;
    let startAt = record.step;
    if (!isResumable(record, now())) {
      if (replacementIsUnsafe(record)) {
        // Legacy Base has no application row. Its nonce prevents a second
        // charge, so an expired local record can safely start again.
        if (!isSolanaTicket(record.voucher) && !isVoucherV2(record.voucher)) {
          deps.store.clear(leagueId);
          return null;
        }
        const application = await deps.api.getLeagueApplication(leagueId);
        if (!application.ok || application.data.state === "provisional") {
          throw unresolvedRecordError(record);
        }
        if (application.data.state === "failed") {
          deps.store.clear(leagueId);
          return null;
        }
        startAt = "confirm";
      } else {
        deps.store.clear(leagueId);
        return null;
      }
    }

    const walletAddress = isSolanaTicket(record.voucher)
      ? await deps.host.getSolanaWalletAddress()
      : await deps.host.getActiveWalletAddress();
    if (!walletAddress || !walletMatchesRecord(record, walletAddress)) {
      throw new JoinError(
        "unavailable",
        record.step,
        "Reconnect the wallet that started this join before resuming it.",
        false,
      );
    }

    const tracker = tracked(onState);
    const emit = tracker.emit;
    // A reload keeps "the USDC already moved".
    const funding = fundings.readFunding(leagueId);
    let state: JoinState = {
      leagueId,
      step: startAt,
      voucher: record.voucher,
      approveHash: null,
      applyHash: record.applyHash,
      blocker: null,
      refusal: null,
      funded: funding?.landed ? fundedFrom(funding) : null,
      error: null,
    };
    emit(state);

    try {
      return await drive(state, record.walletAddress, emit, startAt);
    } catch (error) {
      const joinError = asJoinError(error, state.step);
      state = { ...(tracker.latest() ?? state), error: joinError };
      emit(state);
      throw joinError;
    }
  }

  return {
    run,
    resume,
    pending: () =>
      deps.store.list().filter((record) => isResumable(record, now())),
    abandon: (leagueId: string) => deps.store.clear(leagueId),
  };
}

/**
 * The refusals of a Solana join over the wallet's USDC token account. Only a
 * pending one clears without the player's action.
 */
const TOKEN_ACCOUNT_REFUSAL: Partial<
  Record<
    ApiErrorCode,
    { kind: JoinErrorKind; message: string; retryable: boolean }
  >
> = {
  solana_token_account_closed: {
    kind: "token_account_closed",
    message: "Your USDC account on Solana is closed. Nothing was sent.",
    retryable: false,
  },
  solana_token_account_unusable: {
    kind: "token_account_unusable",
    message:
      "Your USDC account on Solana can't pay an entry. Nothing was sent.",
    retryable: false,
  },
  solana_token_account_pending: {
    kind: "token_account_pending",
    message:
      "Your entry into another league is still open. Nothing was sent. Try again in a few minutes.",
    retryable: true,
  },
};

/** The JoinError for a refused voucher request. */
function joinRefusalError(response: {
  status: number;
  code: ApiErrorCode | null;
  error: string;
}): JoinError {
  if (
    (response.status === 403 || response.status === 503) &&
    response.code !== null &&
    isJoinRefusal(response.code)
  ) {
    return new JoinError(
      "api",
      "refused",
      response.error,
      response.code === "discord_unavailable",
      response.code,
    );
  }
  // The active wallet is not linked to the signed-in account, so a retry
  // with the same wallet can only 403 again.
  if (response.code === "wallet_not_owned") {
    return new JoinError(
      "wallet_not_owned",
      "voucher",
      "An entry pass can only be issued for a wallet linked to your account. Sign in with the wallet you want to play with and try again.",
      false,
    );
  }
  const tokenAccount =
    response.code === null ? undefined : TOKEN_ACCOUNT_REFUSAL[response.code];
  if (tokenAccount !== undefined) {
    return new JoinError(
      tokenAccount.kind,
      "voucher",
      tokenAccount.message,
      tokenAccount.retryable,
    );
  }
  if (
    response.code === "x_not_linked" ||
    response.code === "x_not_following" ||
    response.code === "x_account_not_eligible" ||
    response.code === "x_check_unavailable"
  ) {
    return new JoinError(
      response.code,
      "voucher",
      X_GATE_REFUSAL[response.code],
      // Otherwise the same request can only be refused again; the remedy
      // is on the draft page.
      response.code === "x_check_unavailable",
    );
  }
  return new JoinError("api", "voucher", response.error);
}
