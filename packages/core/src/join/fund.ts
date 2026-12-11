import type { ChainReader } from "../chain/reads.ts";
import { readReceiptStatus, readUsdcBalance } from "../chain/reads.ts";
import { formatUsdcAmount } from "../format.ts";
import type { HostAdapter } from "../host/HostAdapter.ts";
import {
  PayFromWalletError,
  type PayFromWalletParams,
  type PayFromWalletResult,
  payFromWallet,
  type RandomBytes,
  readAuthorizationAtLatestBlock,
  readAuthorizationUsed,
  type SignedAuthorization,
  SUBMIT_MARGIN_SECONDS,
  submitAuthorization,
} from "../payFromWallet.ts";

/**
 * A payment, saved before it is sent and kept until the join is done. A retry
 * or a reload settles it before it pays again. Bigints are decimal strings,
 * so it is JSON.
 */
interface FundingBase {
  leagueId: string;
  from: `0x${string}`;
  to: `0x${string}`;
  value: string;
  /** Chain time. Past it plus the grace, a payment that has not landed cannot land. */
  validBefore: string;
  /** True once `authorizationState` or a receipt shows the transfer. */
  landed: boolean;
  hash: `0x${string}` | null;
  savedAt: number;
}

/** A signed authorization. A resubmit is safe: a used nonce reverts. */
export interface AuthorizationFunding extends FundingBase {
  kind?: "authorization";
  validAfter: string;
  nonce: `0x${string}`;
  signature: `0x${string}`;
}

/**
 * The fallback transfer. Nothing on-chain stops a second one, so it is
 * settled by its receipt and never sent again while it can still mine.
 */
interface TransferFunding extends FundingBase {
  kind: "transfer";
}

export type PersistedFunding = AuthorizationFunding | TransferFunding;

export interface FundingStore {
  readFunding(leagueId: string): PersistedFunding | null;
  writeFunding(record: PersistedFunding): void;
  clearFunding(leagueId: string): void;
}

/**
 * A payment that has not landed is dropped only this long after
 * `validBefore`. The latest block is the unsafe head, and a reorg can
 * replace it.
 */
const EXPIRY_GRACE_SECONDS = 60n;

function toPersisted(
  leagueId: string,
  signed: SignedAuthorization,
  savedAt: number,
): AuthorizationFunding {
  const a = signed.authorization;
  return {
    leagueId,
    from: a.from,
    to: a.to,
    value: a.value.toString(),
    validAfter: a.validAfter.toString(),
    validBefore: a.validBefore.toString(),
    nonce: a.nonce,
    signature: signed.signature,
    landed: false,
    hash: null,
    savedAt,
  };
}

function signedFrom(record: AuthorizationFunding): SignedAuthorization {
  return {
    authorization: {
      from: record.from,
      to: record.to,
      value: BigInt(record.value),
      validAfter: BigInt(record.validAfter),
      validBefore: BigInt(record.validBefore),
      nonce: record.nonce,
    },
    signature: record.signature,
  };
}

/** The transfer a landed record stands for. */
export function fundedFrom(record: PersistedFunding): PayFromWalletResult {
  return {
    hash: record.hash,
    from: record.from,
    to: record.to,
    amount: BigInt(record.value),
  };
}

export interface FundRequest {
  host: HostAdapter;
  chain: ChainReader;
  store: FundingStore;
  chainId: number;
  usdcAddress: `0x${string}`;
  leagueId: string;
  /** The brought wallet. */
  from: `0x${string}`;
  /** The League.fun wallet. */
  to: `0x${string}`;
  /** Atomic USDC the League.fun wallet must hold. */
  amount: bigint;
  /** Device clock, for `savedAt` only. Expiry uses chain time. */
  now: () => number;
  randomBytes?: RandomBytes;
}

const sameAddress = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

function markLanded(
  req: FundRequest,
  record: PersistedFunding,
  hash: `0x${string}` | null,
): PayFromWalletResult {
  const landed = { ...record, landed: true, hash: hash ?? record.hash };
  req.store.writeFunding(landed);
  return fundedFrom(landed);
}

/** Save each payment under `req.leagueId` before it is sent. */
function saveBeforeSend(
  req: FundRequest,
): Pick<PayFromWalletParams, "onSigned" | "onTransfer" | "onTransferSent"> {
  return {
    onSigned: (signed) =>
      req.store.writeFunding(toPersisted(req.leagueId, signed, req.now())),
    onTransfer: (transfer) =>
      req.store.writeFunding({
        kind: "transfer",
        leagueId: req.leagueId,
        from: transfer.from,
        to: transfer.to,
        value: transfer.value.toString(),
        validBefore: transfer.pendingUntil.toString(),
        landed: false,
        hash: null,
        savedAt: req.now(),
      }),
    onTransferSent: ({ hash, pendingUntil }) => {
      const record = req.store.readFunding(req.leagueId);
      if (record?.kind !== "transfer" || record.landed) return;
      req.store.writeFunding({
        ...record,
        hash,
        validBefore: pendingUntil.toString(),
      });
    },
  };
}

/**
 * Keep the hash of a send that may land. Drop a transfer record only when a
 * hashless error proves the wallet refused to send: a cancel, or too little
 * gas. Any other error can follow a broadcast that returned no hash, and
 * `retryable` does not rule that out.
 */
function recordFailure(req: FundRequest, error: unknown): void {
  if (!(error instanceof PayFromWalletError)) return;
  const record = req.store.readFunding(req.leagueId);
  if (!record || record.landed) return;
  if (error.hash) {
    req.store.writeFunding({ ...record, hash: error.hash });
  } else if (
    record.kind === "transfer" &&
    (error.kind === "rejected" || error.kind === "insufficient_funds")
  ) {
    req.store.clearFunding(req.leagueId);
  }
}

const usedOnChain = (req: FundRequest, record: AuthorizationFunding) =>
  readAuthorizationUsed(req.chain, {
    usdcAddress: req.usdcAddress,
    authorizer: record.from,
    nonce: record.nonce,
  });

async function resubmit(
  req: FundRequest,
  record: AuthorizationFunding,
  nowSeconds: bigint,
): Promise<PayFromWalletResult> {
  try {
    const sent = await submitAuthorization({
      host: req.host,
      signed: signedFrom(record),
      chainId: req.chainId,
      usdcAddress: req.usdcAddress,
      nowSeconds,
    });
    return markLanded(req, record, sent.hash);
  } catch (error) {
    // The earlier submit can mine first. Then this one reverts on a used nonce.
    if (await usedOnChain(req, record)) {
      const hash = error instanceof PayFromWalletError ? error.hash : null;
      return markLanded(req, record, hash);
    }
    recordFailure(req, error);
    throw error;
  }
}

type Landing =
  | { state: "landed"; hash: `0x${string}` | null }
  /** It can never land. */
  | { state: "dead" }
  | { state: "pending"; nowSeconds: bigint };

function pendingOrDead(record: PersistedFunding, nowSeconds: bigint): Landing {
  return nowSeconds > BigInt(record.validBefore) + EXPIRY_GRACE_SECONDS
    ? { state: "dead" }
    : { state: "pending", nowSeconds };
}

/**
 * The block is read before the receipt, so a node that lags the time read
 * cannot turn a mined transfer into a dropped one.
 */
async function transferLanding(
  req: FundRequest,
  record: TransferFunding,
): Promise<Landing> {
  try {
    const { timestamp } = await req.chain.getBlock();
    const status = record.hash
      ? await readReceiptStatus(req.chain, record.hash)
      : null;
    if (status === "success") return { state: "landed", hash: record.hash };
    if (status === "reverted") return { state: "dead" };
    return pendingOrDead(record, timestamp);
  } catch {
    throw new PayFromWalletError(
      "unknown",
      "submit",
      "Could not read the network. A payment you sent may still arrive. Try again in a minute.",
    );
  }
}

/** Where a saved payment stands. It reads and sends nothing. */
async function landingOf(
  req: FundRequest,
  record: PersistedFunding,
): Promise<Landing> {
  if (record.landed) return { state: "landed", hash: record.hash };
  if (record.kind === "transfer") return transferLanding(req, record);
  const { nowSeconds, used } = await readAuthorizationAtLatestBlock(req.chain, {
    usdcAddress: req.usdcAddress,
    authorizer: record.from,
    nonce: record.nonce,
  });
  return used
    ? { state: "landed", hash: null }
    : pendingOrDead(record, nowSeconds);
}

/** The wait is in chain time. A retry after it settles the record again. */
function pendingError(
  record: PersistedFunding,
  nowSeconds: bigint,
  what: string,
): PayFromWalletError {
  const left = BigInt(record.validBefore) + EXPIRY_GRACE_SECONDS - nowSeconds;
  const minutes = left > 60n ? (left + 59n) / 60n : 1n;
  return new PayFromWalletError(
    "payment_pending",
    "submit",
    `${what} Nothing new was sent. If you did not approve it, or it does not arrive, it clears in about ${minutes} ${minutes === 1n ? "minute" : "minutes"}. Then try again.`,
  );
}

/**
 * Finish a saved payment. Null when it can never land, or when it is pending
 * and the wallet is not `short`, so nothing waits on it.
 */
async function settleSaved(
  req: FundRequest,
  record: PersistedFunding,
  short = true,
): Promise<PayFromWalletResult | null> {
  const landing = await landingOf(req, record);
  if (landing.state === "landed") return markLanded(req, record, landing.hash);
  if (landing.state === "dead") {
    req.store.clearFunding(req.leagueId);
    return null;
  }
  if (!short) return null;
  const { nowSeconds } = landing;
  if (
    record.kind !== "transfer" &&
    BigInt(record.validBefore) - nowSeconds > BigInt(SUBMIT_MARGIN_SECONDS)
  ) {
    return resubmit(req, record, nowSeconds);
  }
  throw pendingError(
    record,
    nowSeconds,
    "A payment from your wallet may still arrive.",
  );
}

/**
 * A saved payment to a League.fun wallet that is no longer active. This
 * session may not control that wallet, so it only waits until the payment
 * lands or dies. It never counts as funding the active wallet, so a pending
 * one blocks only when the active wallet is `short`.
 */
async function settleForeign(
  req: FundRequest,
  record: PersistedFunding,
  short: boolean,
): Promise<void> {
  const landing = await landingOf(req, record);
  if (landing.state === "pending") {
    if (!short) return;
    throw pendingError(
      record,
      landing.nowSeconds,
      `A payment to your previous League.fun wallet ${record.to} may still arrive.`,
    );
  }
  // Cleared before the throw, so the next attempt pays the active wallet.
  req.store.clearFunding(req.leagueId);
  if (landing.state === "landed") {
    throw new PayFromWalletError(
      "landed_elsewhere",
      "submit",
      `Your earlier payment of ${formatUsdcAmount(BigInt(record.value))} arrived in your previous League.fun wallet ${record.to}. Nothing new was sent. ${short ? "Try again to pay into your current wallet." : "Try again to continue."}`,
    );
  }
}

async function fundFresh(
  req: FundRequest,
  balance: bigint,
): Promise<PayFromWalletResult> {
  try {
    const result = await payFromWallet({
      host: req.host,
      chain: req.chain,
      from: req.from,
      to: req.to,
      amount: req.amount - balance,
      chainId: req.chainId,
      usdcAddress: req.usdcAddress,
      ...(req.randomBytes ? { randomBytes: req.randomBytes } : {}),
      ...saveBeforeSend(req),
    });
    const record = req.store.readFunding(req.leagueId);
    return record ? markLanded(req, record, result.hash) : result;
  } catch (error) {
    recordFailure(req, error);
    throw error;
  }
}

/**
 * Top up the League.fun wallet from the brought wallet, by the shortfall
 * only. A saved payment is settled first, so a retry never pays a second
 * time while the first can still land, in this League.fun wallet or a
 * previous one. A landed one does not stop a
 * new transfer when the USDC has since left the wallet: before the apply,
 * only the player can have moved it. `run()` resumes a join at apply
 * or later, so the fee the apply pulled never reaches this check. Null when
 * nothing moved.
 */
export async function fundLeagueWallet(
  req: FundRequest,
): Promise<PayFromWalletResult | null> {
  const readBalance = () =>
    readUsdcBalance(req.chain, {
      usdcAddress: req.usdcAddress,
      owner: req.to,
    });
  const saved = req.store.readFunding(req.leagueId);
  let balance = await readBalance();
  const short = balance < req.amount;
  let settled: PayFromWalletResult | null = null;
  if (saved && !sameAddress(saved.to, req.to)) {
    await settleForeign(req, saved, short);
  } else if (saved) {
    settled = await settleSaved(req, saved, short);
    // Settling can move USDC into this wallet.
    if (short) balance = await readBalance();
  }
  if (balance >= req.amount) return settled;
  return fundFresh(req, balance);
}

/**
 * False once a payment that has not landed can no longer mine, by the
 * device clock. The pay panel uses it to show a pending payment. A payment
 * settles the saved one with chain time before it pays again.
 */
export function fundingCanLand(
  record: PersistedFunding,
  nowMs: number,
): boolean {
  if (record.landed) return true;
  const nowSeconds = BigInt(Math.floor(nowMs / 1000));
  return nowSeconds <= BigInt(record.validBefore) + EXPIRY_GRACE_SECONDS;
}

/** The store key of a payment outside a join: one per account and wallet pair. */
export function payFundingKey(
  did: string,
  from: `0x${string}`,
  to: `0x${string}`,
): string {
  return `${did}:${from.toLowerCase()}:${to.toLowerCase()}`;
}

export interface PayOnceRequest extends Omit<FundRequest, "leagueId"> {
  /** From `payFundingKey`. Stored in the record's `leagueId` field. */
  key: string;
}

/**
 * Move `amount` once, outside a join. A saved payment under `key` is
 * settled first and never paid again, so a retry after a lost answer
 * cannot move USDC twice. The record is dropped once the transfer lands.
 * A saved one for another amount is not this payment: it settles, and the
 * player decides again.
 */
export async function payFromWalletOnce(
  req: PayOnceRequest,
): Promise<PayFromWalletResult> {
  const fund: FundRequest = { ...req, leagueId: req.key };
  const saved = req.store.readFunding(req.key);
  const settled = saved ? await settleSaved(fund, saved) : null;
  if (settled) {
    req.store.clearFunding(req.key);
    if (settled.amount !== req.amount) {
      throw new PayFromWalletError(
        "unknown",
        "submit",
        `An earlier payment of ${formatUsdcAmount(settled.amount)} arrived instead. Nothing new was sent. Check your balance, then pay again if you still need to.`,
      );
    }
    return settled;
  }
  try {
    const result = await payFromWallet({
      host: req.host,
      chain: req.chain,
      from: req.from,
      to: req.to,
      amount: req.amount,
      chainId: req.chainId,
      usdcAddress: req.usdcAddress,
      ...(req.randomBytes ? { randomBytes: req.randomBytes } : {}),
      ...saveBeforeSend(fund),
    });
    req.store.clearFunding(req.key);
    return result;
  } catch (error) {
    recordFailure(fund, error);
    throw error;
  }
}

/** A memory store for a `JoinStore` without funding methods. */
export function memoryFundingStore(): FundingStore {
  const records = new Map<string, PersistedFunding>();
  return {
    readFunding: (leagueId) => records.get(leagueId) ?? null,
    writeFunding: (record) => {
      records.set(record.leagueId, record);
    },
    clearFunding: (leagueId) => {
      records.delete(leagueId);
    },
  };
}
