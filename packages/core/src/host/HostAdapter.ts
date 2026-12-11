/**
 * The seam between League.fun and whatever surface hosts it. One
 * implementation per surface (web + Privy, Farcaster mini app, embedded wallet
 * browser). Everything platform-specific about identity, wallets, navigation
 * and signing goes through here; core and UI never talk to a host SDK. The
 * surface branch happens once, when the app picks an adapter.
 *
 * Invariants this interface encodes:
 *  - Identity is `getDid()` (the Privy DID). `getActiveWalletAddress()` is a
 *    session attribute: it changes, goes null, and differs between surfaces
 *    for one account. Never key anything off the address.
 *  - `sendTransaction` resolves only once the transaction is mined and not
 *    reverted, so a caller cannot mistake broadcast for success.
 *  - Errors carry `nonRetryable` when a retry could double-spend: a host
 *    wallet timeout can arrive after the transaction was broadcast.
 */

import { toHostTxError } from "./txErrors.ts";

export type HostKind = "web" | "farcaster" | "embedded";

/**
 * Who pays the gas for a transaction sent right now. A property of the surface
 * and its current wallet, not of the call site: only the adapter knows whether
 * the signing wallet is one we provisioned.
 *
 *  - `sponsored` — we pay. True only for a Privy embedded wallet. Without it a
 *    new player must acquire ETH on Base before joining a free league, which
 *    PRODUCT.md §2 promises they do not need.
 *  - `self` — the user's wallet pays. An external wallet or a Farcaster host
 *    wallet is theirs.
 *
 * The UI states it before a player commits, and the adapters use it to tell
 * "you have no ETH" apart from "our sponsorship did not apply" — identical
 * on-chain, opposite in what the player must do.
 */
export type GasPolicy = "sponsored" | "self";

/**
 * What a transaction is for, in words a person can check. The wallet's
 * confirmation is the last place a user can catch a wrong amount or a wrong
 * recipient, so every send that moves money attaches one and names both.
 *
 * Optional because a surface that draws its own sheet (a Farcaster host)
 * cannot render it. Never load-bearing for correctness.
 */
export interface HostTxIntent {
  /** One line, imperative, with the amount: `Claim 40.00 USDC`. */
  title: string;
  /** The contract call, the amount, the recipient address, and the chain. */
  description: string;
  /** The confirm button's verb: `Claim`, `Approve`, `Join`. */
  action?: string;
}

/**
 * A transaction request, discriminated by its encoding. `encoding` is optional on
 * the EVM arm so the existing Base call sites stay valid; narrow on
 * `tx.encoding === "solana"`.
 */
export type HostTransactionRequest =
  | EvmTransactionRequest
  | SolanaTransactionRequest;

/** A Solana instruction account, as the API returns it. */
export interface SolanaAccountMeta {
  /** Base58. */
  pubkey: string;
  is_signer: boolean;
  is_writable: boolean;
}

/** One Solana instruction. Keys are base58; `data` is base64. */
export interface SolanaInstruction {
  program: string;
  accounts: SolanaAccountMeta[];
  data: string;
}

/**
 * A Solana transaction for one deployment. The instructions run in order in
 * one transaction; a voucher's Ed25519 verification must come immediately
 * before the create or join it authorizes.
 */
export interface SolanaTransactionRequest {
  encoding: "solana";
  /** CAIP-2 key of the cluster the adapter must sign for. */
  chain: string;
  deploymentId: string;
  /** The base58 wallet that signs. Vouchers are wallet-bound. */
  from: string;
  instructions: SolanaInstruction[];
  /** Address lookup tables the host compiles a v0 message against. */
  lookupTables?: string[];
  intent?: HostTxIntent;
  signing?: "prompt" | "auto";
  /**
   * A USDC deposit into the League.fun Solana wallet may come from a
   * connected wallet the player brought. That wallet always prompts and is
   * never sponsored. Every other Solana send uses the League.fun wallet.
   */
  allowLinkedExternalWallet?: boolean;
}

/** An EVM transaction request, pre-encoded by `chain/encode.ts`. */
export interface EvmTransactionRequest {
  encoding?: "evm";
  to: `0x${string}`;
  data?: `0x${string}`;
  /** Wei. bigint only — a JS number loses precision above 2^53. */
  value?: bigint;
  /**
   * The address the calldata was built for. Vouchers are caller-bound, so the
   * adapter refuses to sign from a different account rather than using the
   * host's active one.
   */
  from?: `0x${string}`;
  /**
   * A claim, or a USDC transfer into the League.fun wallet, may use a
   * connected brought wallet. A join never does.
   */
  allowLinkedExternalWallet?: boolean;
  /** What the user agrees to. Attach one to anything that moves money. */
  intent?: HostTxIntent;
  /**
   * Where the host collects the confirmation.
   *  - "prompt" (default): the host shows its own confirmation UI.
   *  - "auto": sign without a host prompt when the signer is a wallet we
   *    provisioned (a Privy embedded wallet). The app's own UI is then the
   *    confirmation, so a caller may send "auto" only after showing the amount
   *    and the recipient itself. A host whose wallet always prompts (an
   *    external wallet, a Farcaster host wallet) ignores it.
   */
  signing?: "prompt" | "auto";
  /**
   * Called with the hash once the wallet returns it, before the receipt wait.
   * A caller saves the hash here, so a reload during the wait can settle the
   * send by its receipt. A rejection fails the send, with the hash.
   */
  onBroadcast?: (hash: `0x${string}`) => void | Promise<void>;
}

/** The result of a sent transaction, in the encoding of its request. */
export type HostTransactionResult =
  | EvmTransactionResult
  | SolanaTransactionResult;

export interface EvmTransactionResult {
  encoding: "evm";
  hash: `0x${string}`;
}

export interface SolanaTransactionResult {
  encoding: "solana";
  /** Base58 transaction signature. */
  signature: string;
}

/**
 * The hash of an EVM send. A Solana result here means an adapter answered an
 * EVM request in the wrong encoding, which is a bug, not a user-facing failure.
 */
export function evmTransactionHash(
  result: HostTransactionResult,
): `0x${string}` {
  if (result.encoding !== "evm") {
    throw new Error("An EVM transaction returned a Solana result.");
  }
  return result.hash;
}

/**
 * Thrown by `sendTransaction`. The UI branches on `kind` to pick a recovery,
 * instead of regex-matching wallet vendors' error prose.
 */
export type HostTxErrorKind =
  | "rejected"
  | "insufficient_funds"
  | "wrong_chain"
  | "reverted"
  | "timeout"
  | "unavailable"
  /**
   * We said we would pay the gas and did not. Distinct from
   * `insufficient_funds` because "you need ETH" is a false instruction for a
   * player with a sponsored embedded wallet: they hold none by design. The UI
   * must say "try again shortly", not "top up".
   */
  | "sponsorship_unavailable"
  | "unknown";

export class HostTxError extends Error {
  readonly kind: HostTxErrorKind;
  /**
   * True when re-submitting could double-spend: the send may have been
   * broadcast before the failure surfaced. Retry UI must respect this.
   *
   * The default is the whole rule, not a guess. A hash proves broadcast, so
   * an error with one is non-retryable unless it is a revert, which proves
   * the transfer did not happen. Without a hash, a timeout is non-retryable
   * unless it is a warm-up failure (see `isWarmupTimeout`). `toHostTxError`
   * passes the kind, message, and hash through and lets this decide — one
   * rule, one place.
   */
  readonly nonRetryable: boolean;
  readonly hash: `0x${string}` | null;

  constructor(
    kind: HostTxErrorKind,
    message: string,
    options: { nonRetryable?: boolean; hash?: `0x${string}` | null } = {},
  ) {
    super(message);
    this.name = "HostTxError";
    this.kind = kind;
    this.nonRetryable =
      options.nonRetryable ??
      (options.hash != null
        ? kind !== "reverted"
        : kind === "timeout" && !isWarmupTimeout(message));
    this.hash = options.hash ?? null;
  }
}

/**
 * A Privy embedded-wallet warm-up timeout: the session's first signing
 * operation warms up the wallet auth, and on a cold start that call can time
 * out before any transaction is broadcast. Hashless by construction — the
 * adapters attach a hash only after `sendTransaction` returns one, so a
 * failure carrying a hash is never a warm-up no matter what it says.
 *
 * The shapes are Privy's, not ours (docs/DECISIONS.md, 2026-09-08). v1
 * retried exactly this class once (`sendTxWithWarmupRetry`).
 */
const WARMUP_TIMEOUT_PATTERN = /wallets\/authenticate|no response|aborted/i;

export function isWarmupTimeout(message: string): boolean {
  return WARMUP_TIMEOUT_PATTERN.test(message);
}

/**
 * EIP-712 typed data, in the shape `eth_signTypedData_v4` takes. Message
 * values may be bigint; the host serializes them. `types` omits
 * `EIP712Domain`: a bridge must add it, or a v4 signer hashes an empty domain.
 */
export interface HostTypedData {
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: `0x${string}`;
  };
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** The refusal of a surface with no brought wallet to sign typed data. */
export function typedDataUnavailable(): HostTxError {
  return new HostTxError(
    "unavailable",
    "Paying from another wallet is not available here.",
  );
}

export interface HostAdapter {
  /** EIP-191 proof of the named wallet. Never silently changes the signer. */
  signMessage?(message: string, address: `0x${string}`): Promise<`0x${string}`>;

  /**
   * EIP-712 signature from a wallet the player brought (MetaMask), not from a
   * wallet we provisioned. The wallet shows its own prompt. Rejects with
   * `HostTxError`.
   */
  signTypedData?(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`>;

  readonly kind: HostKind;

  /** Resolves once the host SDK has settled (Privy `ready`, mini app probe). */
  isReady(): Promise<boolean>;

  login(): Promise<void>;
  logout(): Promise<void>;

  /** Opens the host's Discord account-link flow when it has one. */
  linkDiscord?(): Promise<void>;

  /**
   * The identity: the Privy DID (`did:privy:…`), or null when logged out. A
   * wallet address is never an identity.
   */
  getDid(): Promise<string | null>;

  /** Bearer token for the API, or null when logged out. */
  getAuthToken(): Promise<string | null>;

  /** The wallet for the CURRENT session. A session attribute, not identity. */
  getActiveWalletAddress(): Promise<`0x${string}` | null>;

  /**
   * The session's Solana wallet (base58), or null when this surface has none.
   * Wallets are per encoding: one address serves every chain of its kind.
   */
  getSolanaWalletAddress(): Promise<string | null>;

  getChainId(): Promise<number | null>;

  /**
   * Whether this host can sign for `chainId` right now. A mini app host
   * answers from `getChains()`; unknown counts as not supported, so the UI
   * never invites a click it cannot honor.
   */
  canTransact(chainId: number): Promise<boolean>;

  /**
   * Who pays the gas on this surface, with the wallet currently in use. The
   * UI reads it to tell a player up front whether they need ETH.
   */
  gasPolicy(): Promise<GasPolicy>;

  /**
   * Sign, broadcast, and wait for the receipt. Rejects with `HostTxError` on
   * every failure path, including an on-chain revert.
   *
   * `tx.intent` is what the user sees before approving. A surface that draws
   * its own confirmation may ignore it; none may contradict it.
   *
   * `tx.signing` says where that approval happens: `"prompt"` (the default)
   * leaves it to the host's own modal, `"auto"` says the app already confirmed
   * it and the host may sign silently — honored only for a wallet we
   * provisioned, ignored by every host whose wallet prompts regardless.
   */
  sendTransaction(tx: HostTransactionRequest): Promise<HostTransactionResult>;

  openUrl(url: string): Promise<void>;
}

/** Configurable in-memory adapter for tests and storybook-style harnesses. */
export class StubHostAdapter implements HostAdapter {
  readonly kind: HostKind;
  did: string | null;
  authToken: string | null;
  walletAddress: `0x${string}` | null;
  solanaWalletAddress: string | null;
  chainId: number | null;
  loggedIn: boolean;
  ready = true;
  gas: GasPolicy;
  /**
   * Set to make the next (or every) send fail with this error. A raw value is
   * classified on the way through, the way a real adapter classifies a vendor
   * throw — so a test that arms a raw vendor error covers the classification
   * path, not just the already-classified branch. (The import below is
   * circular with `txErrors.ts` and safe: it is only called at send time,
   * long after both modules evaluated.)
   */
  nextTxError: unknown = null;
  /** Answers `signTypedData`. Throw from it to simulate a refusal. */
  typedDataSigner: (
    typedData: HostTypedData,
    address: `0x${string}`,
  ) => Promise<`0x${string}`> = () =>
    Promise.reject(new HostTxError("unavailable", "No typed-data signer."));
  readonly signedTypedData: {
    typedData: HostTypedData;
    address: `0x${string}`;
  }[] = [];
  readonly openedUrls: string[] = [];
  readonly sentTransactions: EvmTransactionRequest[] = [];
  readonly sentSolanaTransactions: SolanaTransactionRequest[] = [];

  constructor(
    overrides: Partial<{
      kind: HostKind;
      did: string | null;
      authToken: string | null;
      walletAddress: `0x${string}` | null;
      solanaWalletAddress: string | null;
      chainId: number | null;
      gas: GasPolicy;
    }> = {},
  ) {
    this.kind = overrides.kind ?? "web";
    this.did = overrides.did ?? null;
    this.authToken = overrides.authToken ?? null;
    this.walletAddress = overrides.walletAddress ?? null;
    this.solanaWalletAddress = overrides.solanaWalletAddress ?? null;
    this.chainId = overrides.chainId ?? null;
    this.gas = overrides.gas ?? "self";
    this.loggedIn = this.did !== null || this.authToken !== null;
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(this.ready);
  }

  login(): Promise<void> {
    this.loggedIn = true;
    return Promise.resolve();
  }

  logout(): Promise<void> {
    this.loggedIn = false;
    this.authToken = null;
    this.did = null;
    return Promise.resolve();
  }

  getDid(): Promise<string | null> {
    return Promise.resolve(this.loggedIn ? this.did : null);
  }

  getAuthToken(): Promise<string | null> {
    return Promise.resolve(this.loggedIn ? this.authToken : null);
  }

  getActiveWalletAddress(): Promise<`0x${string}` | null> {
    return Promise.resolve(this.walletAddress);
  }

  getSolanaWalletAddress(): Promise<string | null> {
    return Promise.resolve(this.solanaWalletAddress);
  }

  getChainId(): Promise<number | null> {
    return Promise.resolve(this.chainId);
  }

  canTransact(chainId: number): Promise<boolean> {
    return Promise.resolve(this.chainId === chainId);
  }

  gasPolicy(): Promise<GasPolicy> {
    return Promise.resolve(this.gas);
  }

  signTypedData(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`> {
    this.signedTypedData.push({ typedData, address });
    return this.typedDataSigner(typedData, address);
  }

  async sendTransaction(
    tx: HostTransactionRequest,
  ): Promise<HostTransactionResult> {
    if (this.nextTxError) {
      const error = this.nextTxError;
      this.nextTxError = null;
      throw error instanceof HostTxError ? error : toHostTxError(error);
    }
    if (tx.encoding === "solana") {
      this.sentSolanaTransactions.push(tx);
    } else {
      this.sentTransactions.push(tx);
    }
    // Deterministic fake results so tests can assert on ordering.
    const index = (
      this.sentTransactions.length + this.sentSolanaTransactions.length
    )
      .toString(16)
      .padStart(2, "0");
    if (tx.encoding === "solana") {
      return { encoding: "solana", signature: index.repeat(44) };
    }
    const hash = `0x${index.repeat(32)}` as `0x${string}`;
    try {
      await tx.onBroadcast?.(hash);
    } catch (error) {
      throw toHostTxError(error, { hash });
    }
    return { encoding: "evm", hash };
  }

  openUrl(url: string): Promise<void> {
    this.openedUrls.push(url);
    return Promise.resolve();
  }
}
