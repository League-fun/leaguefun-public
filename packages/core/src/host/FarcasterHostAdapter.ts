import {
  type EvmTransactionRequest,
  type GasPolicy,
  type HostAdapter,
  type HostKind,
  type HostTransactionRequest,
  type HostTransactionResult,
  HostTxError,
  type HostTypedData,
  typedDataUnavailable,
} from "./HostAdapter.ts";
import { toHostTxError } from "./txErrors.ts";
import type { ReceiptWaiter } from "./WebHostAdapter.ts";

/**
 * The mini app surface. The interface is fully satisfied and the shape is
 * final, so adding Farcaster is wiring a bridge in `apps/web`.
 *
 * What differs from web:
 *  - Sign-in is silent: the host already knows the user, so `login()` runs the
 *    host's `signIn` handshake instead of opening a modal.
 *  - Identity is still the Privy DID (invariant 1). `signIn()` exchanges the
 *    host's Farcaster signature for a Privy session, so `getDid()` returns the
 *    same DID the user has on web. An unlinked Farcaster account signs in as a
 *    second Privy user and loses its XP and leagues, which is why `apps/web`
 *    offers a "Link Farcaster" pre-link.
 *  - Which wallet signs is `options.signer`. See `MiniAppSigner`.
 *  - The host may not support our chain. Under the host signer `canTransact`
 *    answers from the host's `getChains()`, and unknown counts as false: an
 *    optimistic default lets writes fire during the ~100ms detection window
 *    and fail inside the host's own sheet. A host with no `getChains()` at all
 *    is a different case, and the bridge substitutes
 *    `FARCASTER_LEGACY_HOST_CHAINS` (see `caip2.ts`).
 *  - Host wallets broadcast without the pre-flight simulation Privy's
 *    sponsored path does, so a revert reads as success unless the receipt is
 *    awaited. Hence `receipts` is required.
 */

/**
 * Who signs inside the mini app.
 *
 * `"embedded"` (the default) is the League.fun wallet, the same Privy wallet
 * the player uses on web: it signs silently and League.fun pays its gas. The
 * Farcaster client's wallet is then a brought wallet. It funds the League.fun
 * wallet and claims the prizes it earned, because `Gateway.claim()` pays
 * `msg.sender` (docs/DECISIONS.md, 2026-10-13).
 *
 * `"host"` is the escape hatch: the client's wallet signs everything and pays
 * its own gas. It stays until the device test in `docs/FARCASTER.md` §5
 * passes on production.
 *
 * `"embedded"` needs `https://farcaster.xyz` in Privy's allowed domains and
 * TEE execution for sponsorship. This code cannot check either.
 */
export type MiniAppSigner = "host" | "embedded";
export interface FarcasterBridge {
  signMessage?(message: string, address: `0x${string}`): Promise<`0x${string}`>;
  linkDiscord?(): Promise<void>;
  /** Resolves the cached mini-app detection probe. Never read a bare flag. */
  isInMiniApp(): Promise<boolean>;
  /**
   * The host's supported chain ids. Empty or unknown counts as unsupported.
   * Consulted only under the `"host"` signer: a Privy embedded wallet signs on
   * the app's chain whatever the client's own wallet can reach.
   */
  getHostChains(): Promise<number[] | null>;
  /**
   * The address that will sign: the host-injected account under `"host"`, the
   * Privy embedded wallet under `"embedded"`. A session attribute either way.
   */
  getHostWalletAddress(): Promise<`0x${string}` | null>;
  /**
   * The identity: the Privy DID from the silent sign-in. Null while the
   * handshake runs, and when it failed.
   */
  getDid(): Promise<string | null>;
  /** Bearer token for our API — the Privy access token, as on web. */
  getAuthToken(): Promise<string | null>;
  /**
   * The silent sign-in handshake (Privy nonce → host signature → Privy
   * session). Idempotent: calling it while a session already exists resolves
   * without prompting.
   */
  signIn(): Promise<void>;
  /** Ends the Privy session. The host's own Farcaster session is untouched. */
  logout?(): Promise<void>;
  /** Attach the wallet. A no-op under `"embedded"` — Privy is already there. */
  connect(): Promise<void>;
  sendTransaction(tx: {
    to: `0x${string}`;
    data?: `0x${string}`;
    value?: bigint;
    account?: `0x${string}`;
    chainId: number;
    /**
     * Ask Privy's paymaster to pay. Meaningful only under `"embedded"`: no
     * paymaster of ours can pay for a wallet the player brought.
     */
    sponsor?: boolean;
    /**
     * What the confirmation should say. Meaningful only under `"embedded"`: a
     * Farcaster client draws its own sheet and cannot be told what to put in
     * it, which is why `HostTxIntent` is optional.
     */
    ui?: { title: string; description: string; buttonText?: string };
    /**
     * Privy's per-action `uiOptions.showWalletUIs`. Meaningful only under
     * `"embedded"`, whose half of the bridge is the same Privy send web uses.
     * A Farcaster client's own sheet cannot be suppressed, so the host port
     * drops this as it drops `ui`.
     */
    showWalletUIs?: boolean;
  }): Promise<`0x${string}`>;
  openUrl(url: string): Promise<void>;
  /**
   * The client's own wallet under `"embedded"`, where it is a brought wallet.
   * Null before it connects. Absent under `"host"`, where it is the signer.
   */
  getClientWalletAddress?(): Promise<`0x${string}` | null>;
  /** EIP-712 from the client's wallet. Its own prompt. */
  signTypedDataWithClient?(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`>;
  /** A send from the client's wallet. Its own prompt and its own gas. */
  sendFromClient?(tx: {
    to: `0x${string}`;
    data?: `0x${string}`;
    value?: bigint;
    account: `0x${string}`;
    chainId: number;
  }): Promise<`0x${string}`>;
}

export interface FarcasterHostAdapterOptions {
  bridge: FarcasterBridge;
  receipts: ReceiptWaiter;
  chainId: number;
  /** Who signs. Defaults to `"embedded"` — see `MiniAppSigner`. */
  signer?: MiniAppSigner;
  /**
   * Whether our gas sponsorship exists on `chainId` — the chain half of the
   * split (see `PrivyBridge.sponsorshipAvailable`). Meaningful only under
   * `"embedded"`, whose wallet is the same Privy wallet web signs with: on a
   * chain with no paymaster (anvil) that wallet pays its own gas, and asking
   * Privy to sponsor anyway fails the send before anything is signed. Defaults
   * to `true`, the answer on Base.
   */
  sponsorshipAvailable?: boolean;
  receiptTimeoutMs?: number;
}

export class FarcasterHostAdapter implements HostAdapter {
  readonly signMessage?: HostAdapter["signMessage"];
  readonly linkDiscord?: HostAdapter["linkDiscord"];
  readonly kind: HostKind = "farcaster";

  private readonly bridge: FarcasterBridge;
  private readonly receipts: ReceiptWaiter;
  private readonly chainId: number;
  private readonly signer: MiniAppSigner;
  private readonly sponsorshipAvailable: boolean;
  private readonly receiptTimeoutMs: number;

  constructor(options: FarcasterHostAdapterOptions) {
    this.bridge = options.bridge;
    const signMessage = options.bridge.signMessage;
    if (signMessage) {
      this.signMessage = async (message, address) => {
        const active = await this.getActiveWalletAddress();
        if (!active || active.toLowerCase() !== address.toLowerCase()) {
          throw new HostTxError(
            "unavailable",
            "Your wallet changed. Reopen the deposit panel.",
          );
        }
        return signMessage.call(this.bridge, message, address);
      };
    }
    const linkDiscord = options.bridge.linkDiscord;
    if (linkDiscord) {
      this.linkDiscord = () => linkDiscord.call(this.bridge);
    }
    this.receipts = options.receipts;
    this.chainId = options.chainId;
    this.sponsorshipAvailable = options.sponsorshipAvailable ?? true;
    this.signer = options.signer ?? "embedded";
    this.receiptTimeoutMs = options.receiptTimeoutMs ?? 120_000;
  }

  isReady(): Promise<boolean> {
    return this.bridge.isInMiniApp();
  }

  /**
   * Only the client's wallet signs typed data, and only under `"embedded"`:
   * under `"host"` it is the session wallet, with nothing to pay into.
   */
  async signTypedData(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`> {
    const sign = this.bridge.signTypedDataWithClient;
    if (!sign || !(await this.isClientWallet(address))) {
      throw typedDataUnavailable();
    }
    if (Number(typedData.domain.chainId) !== this.chainId) {
      throw new HostTxError(
        "wrong_chain",
        "This signature is for a different network.",
      );
    }
    try {
      return await sign.call(this.bridge, typedData, address);
    } catch (error) {
      throw toHostTxError(error);
    }
  }

  /** True when `address` is the client's wallet under `"embedded"`. */
  private async isClientWallet(address: `0x${string}`): Promise<boolean> {
    if (this.signer !== "embedded" || !this.bridge.getClientWalletAddress) {
      return false;
    }
    const client = await this.bridge.getClientWalletAddress();
    return client !== null && client.toLowerCase() === address.toLowerCase();
  }

  /**
   * Identity first, wallet second. A failed `connect()` — an older client, a
   * dismissed host sheet — must leave the player signed in and able to browse,
   * so it cannot fail the login.
   */
  async login(): Promise<void> {
    await this.bridge.signIn();
    try {
      await this.bridge.connect();
    } catch {
      // Read-only session. `canTransact` reports the truth, and the send path
      // connects on demand.
    }
  }

  logout(): Promise<void> {
    // A mini app cannot log the user out of their Farcaster client. Ending the
    // Privy session is the only meaningful action here.
    return this.bridge.logout?.() ?? Promise.resolve();
  }

  /**
   * The Privy DID — the same identity as on web. An `fid:` identity would fork
   * the player's account away from their XP and leagues (invariant 1).
   */
  getDid(): Promise<string | null> {
    return this.bridge.getDid();
  }

  getAuthToken(): Promise<string | null> {
    return this.bridge.getAuthToken();
  }

  getActiveWalletAddress(): Promise<`0x${string}` | null> {
    return this.bridge.getHostWalletAddress();
  }

  /**
   * Null even when the account has a Solana wallet: the bridge has no Solana
   * signer, so a Solana join must stop before its voucher.
   */
  getSolanaWalletAddress(): Promise<string | null> {
    return Promise.resolve(null);
  }

  async getChainId(): Promise<number | null> {
    // The embedded wallet is ours and lives on the app's chain, so the
    // client's own wallet has nothing to say about it.
    if (this.signer === "embedded") return this.chainId;
    const chains = await this.bridge.getHostChains();
    if (!chains || chains.length === 0) return null;
    return chains.includes(this.chainId) ? this.chainId : (chains[0] ?? null);
  }

  /**
   * Sponsorship follows the wallet, never the surface. Under `"host"` the
   * signer is the player's own Farcaster wallet, used across every mini app
   * they open, and no paymaster of ours can pay for it. Under `"embedded"` the
   * signer is a wallet we created, and the web bargain applies: the difference
   * between needing ETH on Base to enter a free league, and not.
   */
  gasPolicy(): Promise<GasPolicy> {
    return Promise.resolve(
      this.signer === "embedded" && this.sponsorshipAvailable
        ? "sponsored"
        : "self",
    );
  }

  /** Unknown counts as unsupported — never invite a click we can't honor. */
  async canTransact(chainId: number): Promise<boolean> {
    if (!(await this.bridge.isInMiniApp())) return false;
    if (this.signer === "embedded") {
      // No host chain gate: Privy signs on the app's chain whatever the
      // client's own wallet supports. The precondition is that the wallet has
      // hydrated, the same one `WebHostAdapter` applies.
      if (chainId !== this.chainId) return false;
      return (await this.bridge.getHostWalletAddress()) !== null;
    }
    const chains = await this.bridge.getHostChains();
    if (!chains || chains.length === 0) return false;
    return chains.includes(chainId);
  }

  async sendTransaction(
    tx: HostTransactionRequest,
  ): Promise<HostTransactionResult> {
    if (tx.encoding === "solana") {
      throw new HostTxError(
        "unavailable",
        "This wallet cannot sign Solana transactions yet.",
      );
    }
    const hash =
      tx.from !== undefined && (await this.isClientWallet(tx.from))
        ? await this.sendFromClient(tx, tx.from)
        : await this.sendFromSigner(tx);

    try {
      await tx.onBroadcast?.(hash);
      const receipt = await this.receipts.waitForTransactionReceipt({
        hash,
        timeout: this.receiptTimeoutMs,
      });
      if (receipt.status === "reverted") {
        throw new HostTxError("reverted", "Transaction reverted on-chain", {
          hash,
        });
      }
    } catch (error) {
      throw toHostTxError(error, { hash });
    }

    return { encoding: "evm", hash };
  }

  /**
   * The client's wallet under `"embedded"`: a claim of a prize it earned, or
   * a USDC transfer into the League.fun wallet. Never a join, so the caller
   * must ask for it. Its own prompt, its own gas.
   */
  private async sendFromClient(
    tx: EvmTransactionRequest,
    from: `0x${string}`,
  ): Promise<`0x${string}`> {
    const send = this.bridge.sendFromClient;
    if (tx.allowLinkedExternalWallet !== true || !send) {
      throw new HostTxError(
        "unavailable",
        "This wallet is not available on your account. Reload and try again.",
      );
    }
    const chains = await this.bridge.getHostChains();
    if (!chains?.includes(this.chainId)) {
      throw new HostTxError(
        "wrong_chain",
        "This Farcaster client can't sign on the network League.fun uses.",
      );
    }
    try {
      return await send.call(this.bridge, {
        to: tx.to,
        ...(tx.data !== undefined ? { data: tx.data } : {}),
        ...(tx.value !== undefined ? { value: tx.value } : {}),
        account: from,
        chainId: this.chainId,
      });
    } catch (error) {
      throw toHostTxError(error);
    }
  }

  /** The session signer: the League.fun wallet, or the client's under `"host"`. */
  private async sendFromSigner(
    tx: EvmTransactionRequest,
  ): Promise<`0x${string}`> {
    // Gate on the host's live answer, not on cached state: state starts
    // optimistic and can lag detection.
    if (!(await this.canTransact(this.chainId))) {
      throw new HostTxError(
        "wrong_chain",
        this.signer === "embedded"
          ? "Your League.fun wallet isn't ready yet. Try again in a moment."
          : "This Farcaster client can't sign on the network League.fun uses.",
      );
    }

    // Silent signing and the confirmation copy follow the wallet we
    // provisioned. Sponsorship also needs our paymaster on this chain.
    const provisioned = this.signer === "embedded";
    const sponsored = provisioned && this.sponsorshipAvailable;
    // Fail closed: a Farcaster wallet sender seen before its address is known
    // must not reach Privy, which signs only for the League.fun wallet.
    if (provisioned && tx.from !== undefined) {
      const session = await this.bridge.getHostWalletAddress();
      if (session?.toLowerCase() !== tx.from.toLowerCase()) {
        throw new HostTxError(
          "unavailable",
          "This wallet is not connected yet. Try again in a moment.",
        );
      }
    }

    try {
      await this.bridge.connect();
      // Pin the League.fun wallet, as the web adapter does: Privy would
      // otherwise pick a wallet.
      const account =
        tx.from ??
        (provisioned ? await this.bridge.getHostWalletAddress() : null);
      return await this.bridge.sendTransaction({
        to: tx.to,
        ...(tx.data !== undefined ? { data: tx.data } : {}),
        ...(tx.value !== undefined ? { value: tx.value } : {}),
        ...(account ? { account } : {}),
        chainId: this.chainId,
        ...(sponsored ? { sponsor: true } : {}),
        // A Farcaster client's sheet cannot be silenced or told what to say,
        // so both keys are omitted under the host signer.
        ...(provisioned && tx.signing === "auto"
          ? { showWalletUIs: false }
          : {}),
        ...(provisioned && tx.intent
          ? {
              ui: {
                title: tx.intent.title,
                description: tx.intent.description,
                ...(tx.intent.action ? { buttonText: tx.intent.action } : {}),
              },
            }
          : {}),
      });
    } catch (error) {
      // A host failure can arrive after broadcast, so never auto-retry it.
      const failure = toHostTxError(error);
      // A sponsored wallet holds no ETH by design: "top up" is wrong advice.
      if (sponsored && failure.kind === "insufficient_funds") {
        throw new HostTxError(
          "sponsorship_unavailable",
          "Gas sponsorship didn't apply to this transaction. Nothing was sent — please try again in a moment.",
          { nonRetryable: false },
        );
      }
      throw failure;
    }
  }

  openUrl(url: string): Promise<void> {
    return this.bridge.openUrl(url);
  }
}
