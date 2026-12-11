import {
  bytesToHex,
  domainSeparator,
  encodeFunctionData,
  isErc6492Signature,
} from "viem";
import { encodeUsdcTransfer } from "./chain/encode.ts";
import type { ChainReader } from "./chain/reads.ts";
import { readUsdcBalance } from "./chain/reads.ts";
import type {
  EvmTransactionRequest,
  HostAdapter,
  HostTxErrorKind,
  HostTypedData,
} from "./host/HostAdapter.ts";
import { evmTransactionHash, HostTxError } from "./host/HostAdapter.ts";
import { payFromWalletIntent } from "./host/intents.ts";
import { toHostTxError } from "./host/txErrors.ts";

/**
 * Pay from your wallet: the brought wallet signs one EIP-3009
 * `ReceiveWithAuthorization`, and the League.fun wallet submits it. FiatToken
 * 2.2 requires `msg.sender == to` for `receiveWithAuthorization`, so only the
 * recipient can submit, and the player pays no gas.
 *
 * Each path hands the caller a record before anything is sent, so a reload
 * cannot pay twice: `onSigned` for the authorization, whose used nonce makes
 * a resubmit revert, and `onTransfer` for the fallback transfer, which
 * `join/fund.ts` settles by its receipt or waits out.
 */

/** FiatToken 2.2 type order and names. A reorder changes the typehash. */
export const RECEIVE_WITH_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/**
 * FiatToken 2.x's EIP-712 version. The name is read from the token: Base
 * USDC uses "USD Coin", and Base Sepolia USDC uses "USDC".
 */
const USDC_EIP712_VERSION = "2";

/** Long enough to read the wallet prompt; short enough to bound a leaked signature. */
export const AUTHORIZATION_VALIDITY_SECONDS = 5 * 60;

/**
 * An authorization this close to `validBefore` is not submitted: the send
 * could mine after it expires and revert.
 */
export const SUBMIT_MARGIN_SECONDS = 60;

/**
 * How long, in chain time, a fallback transfer with no receipt blocks a new
 * one. A transfer not mined by then counts as dropped. This is an
 * assumption: a transfer has no on-chain deadline. A wallet prompt still open
 * when the window ends can also send after a retry has sent its own.
 */
const TRANSFER_PENDING_SECONDS = 10 * 60;

export interface ReceiveAuthorization {
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: `0x${string}`;
}

/** What the brought wallet signed. Submitting it twice cannot move USDC twice. */
export interface SignedAuthorization {
  authorization: ReceiveAuthorization;
  signature: `0x${string}`;
}

export type RandomBytes = (length: number) => Uint8Array;

function defaultRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

/** The authorization and the typed data the brought wallet signs. */
export function buildReceiveWithAuthorization(params: {
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  chainId: number;
  usdcAddress: `0x${string}`;
  /** The token's `name()`, which is its EIP-712 domain name. */
  tokenName: string;
  /** Chain time, from `readPayChainNow`. */
  nowSeconds: bigint;
  randomBytes?: RandomBytes;
  validForSeconds?: number;
}): { authorization: ReceiveAuthorization; typedData: HostTypedData } {
  const random = params.randomBytes ?? defaultRandomBytes;
  const nonce = random(32);
  if (nonce.length !== 32) throw new Error("A nonce must be 32 bytes.");
  const validFor = params.validForSeconds ?? AUTHORIZATION_VALIDITY_SECONDS;
  const authorization: ReceiveAuthorization = {
    from: params.from,
    to: params.to,
    value: params.value,
    validAfter: 0n,
    validBefore: params.nowSeconds + BigInt(validFor),
    nonce: bytesToHex(nonce),
  };
  return {
    authorization,
    typedData: {
      domain: {
        name: params.tokenName,
        version: USDC_EIP712_VERSION,
        chainId: params.chainId,
        verifyingContract: params.usdcAddress,
      },
      types: RECEIVE_WITH_AUTHORIZATION_TYPES,
      primaryType: "ReceiveWithAuthorization",
      message: { ...authorization },
    },
  };
}

/** The `bytes signature` overload, which accepts EOA and ERC-1271 signers. */
const receiveWithAuthorizationAbi = [
  {
    type: "function",
    name: "receiveWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [],
  },
] as const;

const fiatTokenReadAbi = [
  {
    type: "function",
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
  {
    type: "function",
    name: "DOMAIN_SEPARATOR",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "authorizationState",
    stateMutability: "view",
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

export function encodeReceiveWithAuthorization(params: {
  usdcAddress: `0x${string}`;
  authorization: ReceiveAuthorization;
  signature: `0x${string}`;
}): EvmTransactionRequest {
  const a = params.authorization;
  return {
    to: params.usdcAddress,
    data: encodeFunctionData({
      abi: receiveWithAuthorizationAbi,
      functionName: "receiveWithAuthorization",
      args: [
        a.from,
        a.to,
        a.value,
        a.validAfter,
        a.validBefore,
        a.nonce,
        params.signature,
      ],
    }),
  };
}

/** FiatToken `authorizationState`: true once the nonce is used. */
export async function readAuthorizationUsed(
  chain: ChainReader,
  params: {
    usdcAddress: `0x${string}`;
    authorizer: `0x${string}`;
    nonce: `0x${string}`;
    blockNumber?: bigint;
  },
): Promise<boolean> {
  return (await chain.readContract({
    address: params.usdcAddress,
    abi: fiatTokenReadAbi,
    functionName: "authorizationState",
    args: [params.authorizer, params.nonce],
    ...(params.blockNumber === undefined
      ? {}
      : { blockNumber: params.blockNumber }),
  })) as boolean;
}

export type PayFromWalletErrorKind =
  | HostTxErrorKind
  /** The brought wallet holds less USDC than the amount. */
  | "insufficient_funds"
  /** The brought Solana wallet holds too little SOL for the fee and rent. */
  | "insufficient_sol"
  /** The brought Solana wallet is on another Solana cluster. */
  | "wrong_solana_network"
  /**
   * An ERC-6492 signature: a smart wallet that is not deployed yet. FiatToken
   * cannot verify it, so the send would revert.
   */
  | "undeployed_smart_wallet"
  /** `from` is the League.fun wallet, or `to` is not. */
  | "invalid_wallets"
  /** The token's domain differs from the one we would sign. */
  | "domain_mismatch"
  /** Too little validity is left to submit safely. */
  | "authorization_expired"
  /** An earlier payment can still land. A retry later is safe. */
  | "payment_pending"
  /** An earlier payment landed in a League.fun wallet this session no longer uses. */
  | "landed_elsewhere";

/** Where the pay failed. Only `submit` can fail after money moved. */
export type PayFromWalletStep = "balance" | "sign" | "submit";

export class PayFromWalletError extends Error {
  readonly kind: PayFromWalletErrorKind;
  readonly step: PayFromWalletStep;
  /** False when the transfer may have landed: check `authorizationState`. */
  readonly retryable: boolean;
  /** Set when the submit was broadcast. */
  readonly hash: `0x${string}` | null;

  constructor(
    kind: PayFromWalletErrorKind,
    step: PayFromWalletStep,
    message: string,
    options: { retryable?: boolean; hash?: `0x${string}` | null } = {},
  ) {
    super(message);
    this.name = "PayFromWalletError";
    this.kind = kind;
    this.step = step;
    this.retryable = options.retryable ?? true;
    this.hash = options.hash ?? null;
  }
}

export interface PayFromWalletParams {
  host: HostAdapter;
  chain: ChainReader;
  /** The wallet the player brought. It signs and pays. */
  from: `0x${string}`;
  /** The League.fun wallet. It receives and submits. */
  to: `0x${string}`;
  /** Atomic USDC. */
  amount: bigint;
  chainId: number;
  usdcAddress: `0x${string}`;
  randomBytes?: RandomBytes;
  /**
   * Called after the signature and before the submit. Persist the
   * authorization here, so a retry submits it again instead of signing a
   * second one.
   */
  onSigned?: (signed: SignedAuthorization) => void;
  /**
   * Called before the fallback transfer's prompt. Persist it here, so a
   * retry waits for it instead of sending a second one.
   */
  onTransfer?: (transfer: PendingTransfer) => void;
  /**
   * Called once the wallet returns the transfer's hash, before the receipt
   * wait. `pendingUntil` restarts here, so a prompt left open does not use
   * up the window.
   */
  onTransferSent?: (sent: {
    hash: `0x${string}`;
    pendingUntil: bigint;
  }) => void;
}

/** A fallback transfer that may be sent. `pendingUntil` is chain time. */
interface PendingTransfer {
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  pendingUntil: bigint;
}

export interface PayFromWalletResult {
  /** Null when an earlier attempt landed and its hash is not known. */
  hash: `0x${string}` | null;
  from: `0x${string}`;
  to: `0x${string}`;
  amount: bigint;
}

function asPayError(error: unknown, step: PayFromWalletStep) {
  if (error instanceof PayFromWalletError) return error;
  const host = error instanceof HostTxError ? error : toHostTxError(error);
  return new PayFromWalletError(host.kind, step, host.message, {
    retryable: !host.nonRetryable,
    hash: host.hash,
  });
}

const sameAddress = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

/** Only the session's League.fun wallet may receive, and never from itself. */
async function assertWallets(params: PayFromWalletParams): Promise<void> {
  const active = await params.host.getActiveWalletAddress();
  if (
    sameAddress(params.from, params.to) ||
    !active ||
    !sameAddress(params.to, active)
  ) {
    throw new PayFromWalletError(
      "invalid_wallets",
      "balance",
      "Choose a wallet other than your League.fun wallet to pay from.",
      { retryable: false },
    );
  }
}

/** The token must hash our domain to its own separator, or the signature is wasted. */
async function assertDomain(
  chain: ChainReader,
  typedData: HostTypedData,
): Promise<void> {
  const onChain = (await chain.readContract({
    address: typedData.domain.verifyingContract,
    abi: fiatTokenReadAbi,
    functionName: "DOMAIN_SEPARATOR",
  })) as `0x${string}`;
  if (!sameAddress(onChain, domainSeparator({ domain: typedData.domain }))) {
    throw new PayFromWalletError(
      "domain_mismatch",
      "sign",
      "This app and the USDC contract disagree about the signature format, so nothing was signed. Contact support.",
      { retryable: false },
    );
  }
}

/**
 * A failed read sends nothing, so a retry is safe. It is not a `timeout`:
 * that kind marks a send that may be on its way and blocks the retry.
 */
function chainReadError(
  step: PayFromWalletStep,
  message = "Could not read the network. Nothing was sent. Try again.",
): PayFromWalletError {
  return new PayFromWalletError("unknown", step, message);
}

/**
 * The latest block's timestamp, in seconds. USDC checks `validBefore`
 * against it, and a device clock can be minutes off. A failed read rejects:
 * a fallback clock that runs ahead clears a live authorization and signs a
 * second one.
 */
async function readPayChainNow(
  chain: ChainReader,
  step: PayFromWalletStep,
): Promise<bigint> {
  try {
    return (await chain.getBlock()).timestamp;
  } catch {
    throw chainReadError(step);
  }
}

async function readTokenName(
  chain: ChainReader,
  usdcAddress: `0x${string}`,
): Promise<string> {
  try {
    return (await chain.readContract({
      address: usdcAddress,
      abi: fiatTokenReadAbi,
      functionName: "name",
    })) as string;
  } catch {
    throw chainReadError("sign");
  }
}

/**
 * Chain time and the nonce state, read at one block. A load-balanced RPC can
 * answer from a node that lags the time read and report a used nonce as
 * unused.
 */
export async function readAuthorizationAtLatestBlock(
  chain: ChainReader,
  params: {
    usdcAddress: `0x${string}`;
    authorizer: `0x${string}`;
    nonce: `0x${string}`;
  },
): Promise<{ nowSeconds: bigint; used: boolean }> {
  try {
    const block = await chain.getBlock();
    const used = await readAuthorizationUsed(chain, {
      ...params,
      blockNumber: block.number,
    });
    return { nowSeconds: block.timestamp, used };
  } catch {
    // An earlier run may have sent this authorization.
    throw chainReadError(
      "submit",
      "Could not read the network. A transfer you signed may still arrive. Try again in a minute.",
    );
  }
}

/** Refuse an authorization that could expire before it mines. */
function assertSubmittable(
  authorization: ReceiveAuthorization,
  nowSeconds: bigint,
): void {
  if (authorization.validBefore - nowSeconds <= BigInt(SUBMIT_MARGIN_SECONDS)) {
    throw new PayFromWalletError(
      "authorization_expired",
      "submit",
      "The signature took too long and is about to expire. Nothing was sent. Try again.",
    );
  }
}

async function requestSignature(
  params: PayFromWalletParams,
  typedData: HostTypedData,
): Promise<`0x${string}`> {
  if (!params.host.signTypedData) {
    throw new PayFromWalletError(
      "unavailable",
      "sign",
      "Paying from another wallet is not available here.",
    );
  }
  let signature: `0x${string}`;
  try {
    signature = await params.host.signTypedData(typedData, params.from);
  } catch (error) {
    throw asPayError(error, "sign");
  }
  if (isErc6492Signature(signature)) {
    throw new PayFromWalletError(
      "undeployed_smart_wallet",
      "sign",
      "This wallet is a smart wallet that is not set up on Base yet. Send USDC to your League.fun wallet instead.",
      { retryable: false },
    );
  }
  return signature;
}

async function assertBalance(params: PayFromWalletParams): Promise<void> {
  let balance: bigint;
  try {
    balance = await readUsdcBalance(params.chain, {
      usdcAddress: params.usdcAddress,
      owner: params.from,
    });
  } catch (error) {
    throw asPayError(error, "balance");
  }
  if (balance < params.amount) {
    throw new PayFromWalletError(
      "insufficient_funds",
      "balance",
      "Not enough USDC in the wallet you chose.",
    );
  }
}

/** Checks, then the brought wallet's prompt. Nothing is sent. */
export async function signAuthorization(
  params: PayFromWalletParams,
): Promise<SignedAuthorization> {
  if (params.amount <= 0n) {
    throw new PayFromWalletError("unknown", "balance", "Nothing to pay.");
  }
  await assertWallets(params);
  await assertBalance(params);
  const { authorization, typedData } = buildReceiveWithAuthorization({
    from: params.from,
    to: params.to,
    value: params.amount,
    chainId: params.chainId,
    usdcAddress: params.usdcAddress,
    tokenName: await readTokenName(params.chain, params.usdcAddress),
    nowSeconds: await readPayChainNow(params.chain, "sign"),
    ...(params.randomBytes ? { randomBytes: params.randomBytes } : {}),
  });
  try {
    await assertDomain(params.chain, typedData);
  } catch (error) {
    throw asPayError(error, "sign");
  }
  const signature = await requestSignature(params, typedData);
  return { authorization, signature };
}

/** Send a signed authorization from the League.fun wallet and wait for it. */
export async function submitAuthorization(params: {
  host: HostAdapter;
  signed: SignedAuthorization;
  chainId: number;
  usdcAddress: `0x${string}`;
  /** Chain time, from `readPayChainNow`. */
  nowSeconds: bigint;
}): Promise<PayFromWalletResult> {
  const { authorization, signature } = params.signed;
  assertSubmittable(authorization, params.nowSeconds);
  try {
    const sent = await params.host.sendTransaction({
      ...encodeReceiveWithAuthorization({
        usdcAddress: params.usdcAddress,
        authorization,
        signature,
      }),
      // FiatToken requires msg.sender == to.
      from: authorization.to,
      // The brought wallet's prompt was the confirmation.
      signing: "auto",
      intent: payFromWalletIntent({
        amount: authorization.value,
        from: authorization.from,
        to: authorization.to,
        chainId: params.chainId,
      }),
    });
    return {
      hash: evmTransactionHash(sent),
      from: authorization.from,
      to: authorization.to,
      amount: authorization.value,
    };
  } catch (error) {
    throw asPayError(error, "submit");
  }
}

/**
 * Whether a refused signature falls back to a plain transfer. Only in the
 * mini app, where the Farcaster wallet is the one funding source: it may not
 * sign typed data, and a Base App smart wallet may not be deployed yet.
 * A cancelled prompt never falls back.
 */
function transferFallbackApplies(
  host: HostAdapter,
  error: PayFromWalletError,
): boolean {
  return (
    host.kind === "farcaster" &&
    error.step === "sign" &&
    (error.kind === "unavailable" || error.kind === "undeployed_smart_wallet")
  );
}

/**
 * `USDC.transfer` from the brought wallet: one prompt in that wallet, which
 * pays its own gas. No nonce stops a second transfer, so `onTransfer` gets
 * the record before the prompt.
 */
async function transferFromBroughtWallet(
  params: PayFromWalletParams,
): Promise<PayFromWalletResult> {
  const pendingFor = BigInt(TRANSFER_PENDING_SECONDS);
  const promptedAt = await readPayChainNow(params.chain, "sign");
  params.onTransfer?.({
    from: params.from,
    to: params.to,
    value: params.amount,
    pendingUntil: promptedAt + pendingFor,
  });
  const onBroadcast = async (hash: `0x${string}`) => {
    // A failed read keeps the window from before the prompt; the hash still
    // settles the transfer by its receipt.
    const sentAt = await params.chain.getBlock().then(
      (block) => block.timestamp,
      () => promptedAt,
    );
    params.onTransferSent?.({ hash, pendingUntil: sentAt + pendingFor });
  };
  try {
    const sent = await params.host.sendTransaction({
      onBroadcast,
      ...encodeUsdcTransfer({
        usdcAddress: params.usdcAddress,
        to: params.to,
        amount: params.amount,
      }),
      from: params.from,
      allowLinkedExternalWallet: true,
      intent: payFromWalletIntent({
        amount: params.amount,
        from: params.from,
        to: params.to,
        chainId: params.chainId,
      }),
    });
    return {
      hash: evmTransactionHash(sent),
      from: params.from,
      to: params.to,
      amount: params.amount,
    };
  } catch (error) {
    throw asPayError(error, "submit");
  }
}

/**
 * Move `amount` USDC from the brought wallet to the League.fun wallet.
 * Resolves once the transfer is mined. Rejects with `PayFromWalletError`.
 */
export async function payFromWallet(
  params: PayFromWalletParams,
): Promise<PayFromWalletResult> {
  let signed: SignedAuthorization;
  try {
    signed = await signAuthorization(params);
  } catch (error) {
    if (
      error instanceof PayFromWalletError &&
      transferFallbackApplies(params.host, error)
    ) {
      return transferFromBroughtWallet(params);
    }
    throw error;
  }
  // The prompt can take minutes; the window is measured again after it.
  const nowSeconds = await readPayChainNow(params.chain, "submit");
  assertSubmittable(signed.authorization, nowSeconds);
  params.onSigned?.(signed);
  return submitAuthorization({
    host: params.host,
    signed,
    chainId: params.chainId,
    usdcAddress: params.usdcAddress,
    nowSeconds,
  });
}
