import {
  type GasPolicy,
  type HostAdapter,
  type HostKind,
  type HostTransactionRequest,
  type HostTransactionResult,
  HostTxError,
} from "@leaguefun/core";
import { whenHostAdapter } from "./authRuntime";

/**
 * The `HostAdapter` the app holds while the Privy chunk is not loaded. Every
 * method either answers the honest signed-out answer or waits for the real
 * `WebHostAdapter` and forwards to it, so `useHost()` keeps one contract
 * across the handoff.
 *
 * The policy is which methods may pull 630KB. Only `login` and
 * `sendTransaction` wake the SDK: both are explicit user intent and neither
 * can be answered without it. Nothing else does, above all `getAuthToken`,
 * which the API client calls on every request that may carry a token —
 * waking on that would download the wallet SDK for the public leagues list.
 * It waits for the real token while a restore is in flight, and answers null
 * for an anonymous visitor.
 *
 * It has no `signMessage`. Callers read the method's presence as the
 * capability, and this adapter cannot know it before the SDK loads.
 */

export interface DeferredHostAdapterOptions {
  /** Mount the Privy runtime. Must be idempotent — several paths call it. */
  wake: () => void;
  /** True while a real adapter is still expected to arrive. */
  pending: () => boolean;
  /** The chain this build targets, from `env`. */
  chainId: number;
}

export class DeferredHostAdapter implements HostAdapter {
  readonly kind: HostKind = "web";

  private readonly options: DeferredHostAdapterOptions;

  constructor(options: DeferredHostAdapterOptions) {
    this.options = options;
  }

  /** Wait for the real adapter, WITHOUT triggering a load. */
  private settle(): Promise<HostAdapter | null> {
    if (!this.options.pending()) return Promise.resolve(null);
    return whenHostAdapter();
  }

  /** Trigger the load, then wait for the real adapter. */
  private wake(): Promise<HostAdapter | null> {
    this.options.wake();
    return whenHostAdapter();
  }

  /** With no session pending the answer is already known. */
  async isReady(): Promise<boolean> {
    if (!this.options.pending()) return true;
    return (await this.settle()) !== null;
  }

  async login(): Promise<void> {
    const host = await this.wake();
    if (!host) {
      throw new Error("Sign-in is unavailable: the wallet SDK failed to load.");
    }
    await host.login();
  }

  async logout(): Promise<void> {
    // Signed out already unless a session is being restored, in which case
    // the real adapter has to do it so Privy clears its own storage.
    await (await this.settle())?.logout();
  }

  async linkDiscord(): Promise<void> {
    const host = await this.wake();
    if (!host?.linkDiscord) {
      throw new Error("Discord linking is unavailable.");
    }
    await host.linkDiscord();
  }

  async getDid(): Promise<string | null> {
    return (await this.settle())?.getDid() ?? null;
  }

  async getAuthToken(): Promise<string | null> {
    return (await this.settle())?.getAuthToken() ?? null;
  }

  async getActiveWalletAddress(): Promise<`0x${string}` | null> {
    return (await this.settle())?.getActiveWalletAddress() ?? null;
  }

  async getSolanaWalletAddress(): Promise<string | null> {
    return (await this.settle())?.getSolanaWalletAddress() ?? null;
  }

  async getChainId(): Promise<number | null> {
    const host = await this.settle();
    return host ? host.getChainId() : null;
  }

  /**
   * Answered from the build's configured chain, not from a wallet: this host
   * can sign for it once loaded, and the load happens inside
   * `sendTransaction`. Answering no would hide the join button behind a
   * capability one dynamic import away.
   */
  canTransact(chainId: number): Promise<boolean> {
    return Promise.resolve(chainId === this.options.chainId);
  }

  /**
   * Answered without waking the SDK, and "self" is the pessimistic side. The
   * truth depends on which wallet Privy hydrates, and UI reads this long
   * before any signing intent, so loading 585KB for a reassurance defeats the
   * layer and promising unconfirmed sponsorship is worse than silence.
   */
  async gasPolicy(): Promise<GasPolicy> {
    return (await this.settle())?.gasPolicy() ?? "self";
  }

  async sendTransaction(
    tx: HostTransactionRequest,
  ): Promise<HostTransactionResult> {
    const host = await this.wake();
    if (!host) {
      // Nothing was broadcast, because the SDK never loaded, so this is safe
      // to retry — unlike a timeout after a wallet may already have sent.
      throw new HostTxError(
        "unavailable",
        "The wallet could not be loaded. Check your connection and try again.",
        { nonRetryable: false },
      );
    }
    return host.sendTransaction(tx);
  }

  openUrl(url: string): Promise<void> {
    window.open(url, "_blank", "noopener,noreferrer");
    return Promise.resolve();
  }
}
