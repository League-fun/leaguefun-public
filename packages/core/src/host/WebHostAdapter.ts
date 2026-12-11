import type { EmbeddedWalletRef } from "./embeddedWallet.ts";
import {
  type EvmTransactionRequest,
  type GasPolicy,
  type HostAdapter,
  type HostKind,
  type HostTransactionRequest,
  type HostTransactionResult,
  HostTxError,
  type HostTypedData,
  type SolanaTransactionRequest,
} from "./HostAdapter.ts";
import type {
  LinkedExternalWalletRef,
  LinkedSolanaWalletRef,
} from "./linkedExternalWallet.ts";
import { toHostTxError } from "./txErrors.ts";

/**
 * The browser surface, signing with the Privy embedded wallet.
 *
 * Privy's React SDK is DOM-bound and this package must stay DOM-free to run
 * under Expo, so the adapter never imports it. It takes a `PrivyBridge` of
 * plain functions that `apps/web` builds from Privy's hooks
 * (`src/host/usePrivyHost.ts`). The policy — readiness, the canonical wallet,
 * chain support, failure classification — lives here and is unit-testable
 * without a browser.
 */
export interface PrivyBridge {
  signMessage?(message: string, address: `0x${string}`): Promise<`0x${string}`>;
  linkDiscord?(): Promise<void>;
  /** Privy's `ready` — false during SDK hydration. */
  ready: boolean;
  authenticated: boolean;
  /** Privy `user.id` — the DID, and the identity. */
  did: string | null;
  /** The embedded EVM wallet address, if Privy has hydrated one. */
  walletAddress: `0x${string}` | null;
  /**
   * Whether the signing wallet is a Privy embedded wallet, and so one whose
   * gas we pay. A bridge field rather than a derived one because only the app
   * can see Privy's `walletClientType`.
   */
  canSponsor: boolean;
  /**
   * Whether our gas sponsorship exists on the chain this app talks to — a fact
   * about the deployment, where `canSponsor` is a fact about the wallet. Kept
   * separate because an embedded wallet on a chain with no paymaster (anvil)
   * can still sign silently, and asking Privy to sponsor there fails the whole
   * send before anything is signed — which is how the split was learned; the
   * anvil case is in this package's CLAUDE.md.
   *
   * Optional, defaulting to `true`: a bridge that omits it keeps sponsoring.
   */
  sponsorshipAvailable?: boolean;
  /**
   * Every embedded EVM wallet on the logged-in DID (`listEmbeddedWallets` over
   * Privy's `linkedAccounts` plus connectors), in canonical order.
   *
   * Optional because only multi-wallet flows need it. When present it is the
   * adapter's authority for "may this address sign?": Privy resolves a
   * `sendTransaction` address option against `linkedAccounts`, so membership
   * here is exactly the set Privy signs for.
   */
  embeddedWallets?: readonly EmbeddedWalletRef[];
  /** A linked address needs a live connector before it can claim. */
  linkedExternalWallets?: readonly LinkedExternalWalletRef[];
  /** Switch the exact external connector to the transaction chain. */
  ensureExternalChain?(address: `0x${string}`, chainId: number): Promise<void>;
  /** `eth_signTypedData_v4` on the exact external connector. */
  signTypedData?(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`>;
  /** The Solana embedded wallet Privy created next to the EVM one. */
  solanaWalletAddress?: string | null;
  /** Solana wallets the player brought. One pays only a deposit. */
  linkedSolanaWallets?: readonly LinkedSolanaWalletRef[];
  /**
   * Whether Privy sponsors fees on this Solana chain (DECISIONS 2026-09-23
   * #8). A chain fact, like `sponsorshipAvailable`: a local validator has no
   * sponsor, and asking there fails the send.
   */
  solanaSponsorship?(chain: string): boolean;
  /**
   * Compile, sign, send and confirm a Solana transaction. Resolves once the
   * cluster confirms it without error.
   */
  sendSolanaTransaction?(
    tx: SolanaTransactionRequest,
    options: { sponsor: boolean; silent: boolean },
  ): Promise<{ signature: string }>;
  login(): Promise<void>;
  logout(): Promise<void>;
  getAccessToken(): Promise<string | null>;
  /** Privy `sendTransaction`; resolves at broadcast, not at mine. */
  sendTransaction(tx: {
    to: `0x${string}`;
    data?: `0x${string}`;
    value?: bigint;
    chainId: number;
    address?: `0x${string}`;
    /** Ask Privy's paymaster to pay. Only ever true for embedded wallets. */
    sponsor?: boolean;
    /** What Privy's confirmation modal should say. */
    ui?: { title: string; description: string; buttonText?: string };
    /**
     * Privy's per-action `uiOptions.showWalletUIs`. `false` means "sign
     * without showing your modal", which Privy honors only for an embedded
     * wallet. Omitted rather than set to `true` when we do not ask for
     * silence, so the app's Privy config default keeps deciding.
     */
    showWalletUIs?: boolean;
  }): Promise<{ hash: `0x${string}` }>;
  openUrl?(url: string): void;
}

/** The receipt read this adapter needs — a viem PublicClient satisfies it. */
export interface ReceiptWaiter {
  waitForTransactionReceipt(args: {
    hash: `0x${string}`;
    timeout?: number;
  }): Promise<{ status: "success" | "reverted" }>;
}

export interface WebHostAdapterOptions {
  bridge: PrivyBridge;
  /** Used to turn "broadcast" into "mined and not reverted". */
  receipts: ReceiptWaiter;
  /** The chain the app transacts on. A mismatch is a hard stop. */
  chainId: number;
  /** Milliseconds to wait for a receipt before giving up. */
  receiptTimeoutMs?: number;
}

const DEFAULT_RECEIPT_TIMEOUT_MS = 120_000;

export class WebHostAdapter implements HostAdapter {
  readonly signMessage?: HostAdapter["signMessage"];
  readonly linkDiscord?: HostAdapter["linkDiscord"];
  readonly kind: HostKind = "web";

  private readonly bridge: PrivyBridge;
  private readonly receipts: ReceiptWaiter;
  private readonly chainId: number;
  private readonly receiptTimeoutMs: number;

  constructor(options: WebHostAdapterOptions) {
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
    this.receiptTimeoutMs =
      options.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS;
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(this.bridge.ready);
  }

  login(): Promise<void> {
    return this.bridge.login();
  }

  logout(): Promise<void> {
    return this.bridge.logout();
  }

  getDid(): Promise<string | null> {
    return Promise.resolve(this.bridge.authenticated ? this.bridge.did : null);
  }

  async getAuthToken(): Promise<string | null> {
    if (!this.bridge.authenticated) return null;
    try {
      return await this.bridge.getAccessToken();
    } catch {
      // A token refresh failure must read as "logged out" to the API layer,
      // not as an exception that blanks every public card on the page.
      return null;
    }
  }

  getActiveWalletAddress(): Promise<`0x${string}` | null> {
    return Promise.resolve(
      this.bridge.authenticated ? this.bridge.walletAddress : null,
    );
  }

  getSolanaWalletAddress(): Promise<string | null> {
    return Promise.resolve(
      this.bridge.authenticated
        ? (this.bridge.solanaWalletAddress ?? null)
        : null,
    );
  }

  /**
   * The embedded wallet is created on the app's chain, so the configured chain
   * is the wallet's chain. The other adapters must ask their host instead.
   */
  getChainId(): Promise<number | null> {
    return Promise.resolve(this.chainId);
  }

  canTransact(chainId: number): Promise<boolean> {
    return Promise.resolve(
      this.bridge.authenticated &&
        this.bridge.walletAddress !== null &&
        chainId === this.chainId,
    );
  }

  /** Gas policy for the managed session wallet, not a legacy claim signer. */
  gasPolicy(): Promise<GasPolicy> {
    return Promise.resolve(
      this.bridge.canSponsor && this.sponsorshipAvailable()
        ? "sponsored"
        : "self",
    );
  }

  /** Chain-level: does our paymaster exist here? Absent means yes (see bridge). */
  private sponsorshipAvailable(): boolean {
    return this.bridge.sponsorshipAvailable ?? true;
  }

  private resolveSender(tx: EvmTransactionRequest): {
    from: `0x${string}`;
    provisioned: boolean;
    externalClaim: boolean;
  } {
    const from = tx.from ?? this.bridge.walletAddress;
    if (!from) {
      throw new HostTxError(
        "unavailable",
        "No embedded wallet is available for this session.",
      );
    }
    // A claim may use another wallet on this DID. Other sends stay on managed
    // wallets; a connected external wallet cannot join or transfer through it.
    const fromIsSecondaryEmbedded =
      tx.from !== undefined &&
      this.bridge.walletAddress !== null &&
      tx.from.toLowerCase() !== this.bridge.walletAddress.toLowerCase() &&
      (this.bridge.embeddedWallets ?? []).some(
        (wallet) => wallet.address.toLowerCase() === tx.from?.toLowerCase(),
      );
    const external = (this.bridge.linkedExternalWallets ?? []).find(
      (wallet) => wallet.address.toLowerCase() === from.toLowerCase(),
    );
    const externalClaim =
      tx.allowLinkedExternalWallet === true && external?.connected === true;
    const active =
      this.bridge.walletAddress !== null &&
      from.toLowerCase() === this.bridge.walletAddress.toLowerCase();
    if (!active && !fromIsSecondaryEmbedded && !externalClaim) {
      throw new HostTxError(
        "unavailable",
        external && tx.allowLinkedExternalWallet === true
          ? "Connect the linked wallet that holds this claim and try again."
          : "This wallet is not available on your account. Reload and try again.",
      );
    }

    return {
      from,
      provisioned:
        !externalClaim && (fromIsSecondaryEmbedded || this.bridge.canSponsor),
      externalClaim,
    };
  }

  async sendTransaction(
    tx: HostTransactionRequest,
  ): Promise<HostTransactionResult> {
    if (tx.encoding === "solana") return this.sendSolana(tx);
    const { from, provisioned, externalClaim } = this.resolveSender(tx);
    if (externalClaim) {
      if (!this.bridge.ensureExternalChain) {
        throw new HostTxError(
          "unavailable",
          "External wallet signing is unavailable.",
        );
      }
      try {
        await this.bridge.ensureExternalChain(from, this.chainId);
      } catch (error) {
        throw toHostTxError(error);
      }
    }
    // Sponsorship needs both halves: our wallet, on a chain where our
    // paymaster exists. On a chain with no paymaster the wallet pays its own
    // gas, and asking Privy anyway fails the send before anything is signed.
    const sponsored = provisioned && this.sponsorshipAvailable();

    // Silent signing is gated on `provisioned`, not on `sponsored`: who pays
    // the gas says nothing about who may sign without a modal. An external
    // wallet prompts in its own UI whatever we ask, so the key is omitted
    // there rather than sent, leaving Privy's configured default in charge.
    // The caller's half is `signing: "auto"`, which asserts the app already
    // showed the amount and the recipient.
    const silent = tx.signing === "auto" && provisioned;

    let hash: `0x${string}`;
    try {
      const result = await this.bridge.sendTransaction({
        to: tx.to,
        chainId: this.chainId,
        ...(tx.data !== undefined ? { data: tx.data } : {}),
        ...(tx.value !== undefined ? { value: tx.value } : {}),
        address: from,
        sponsor: sponsored,
        ...(silent ? { showWalletUIs: false } : {}),
        // Without this Privy shows raw calldata and the user cannot check the
        // amount or the recipient. Passed under `silent` too: an external
        // wallet's own prompt, or a Privy config that overrides us, falls back
        // to this copy.
        ...(tx.intent
          ? {
              ui: {
                title: tx.intent.title,
                description: tx.intent.description,
                ...(tx.intent.action ? { buttonText: tx.intent.action } : {}),
              },
            }
          : {}),
      });
      hash = result.hash;
    } catch (error) {
      const failure = toHostTxError(error);
      // We promised to pay the gas and the chain says the sender could not. A
      // sponsored embedded wallet holds no ETH by design, so the rename
      // changes the advice from "buy ETH on Base" to "this is on us".
      if (sponsored && failure.kind === "insufficient_funds") {
        throw new HostTxError(
          "sponsorship_unavailable",
          "Gas sponsorship didn't apply to this transaction. Nothing was sent — please try again in a moment.",
          { nonRetryable: false },
        );
      }
      throw failure;
    }

    // Privy resolves at broadcast. Without this wait the next step estimates
    // against pre-approve state (allowance still 0), and a revert reads as
    // success.
    try {
      await tx.onBroadcast?.(hash);
      const receipt = await this.receipts.waitForTransactionReceipt({
        hash,
        timeout: this.receiptTimeoutMs,
      });
      if (receipt.status === "reverted") {
        throw new HostTxError("reverted", `Transaction reverted on-chain`, {
          hash,
        });
      }
    } catch (error) {
      throw toHostTxError(error, { hash });
    }

    return { encoding: "evm", hash };
  }

  /**
   * The League.fun Solana wallet is one we provisioned, so `signing: "auto"`
   * signs without a modal wherever the bridge can sign at all. Vouchers are
   * wallet-bound, so a request built for another address is refused. The one
   * exception is a deposit from a connected brought wallet: it prompts, and
   * it pays its own fee, because a sponsor would pay for a wallet it does not
   * own.
   */
  private async sendSolana(
    tx: SolanaTransactionRequest,
  ): Promise<HostTransactionResult> {
    const wallet = this.bridge.authenticated
      ? (this.bridge.solanaWalletAddress ?? null)
      : null;
    const send = this.bridge.sendSolanaTransaction;
    if (!wallet || !send) {
      throw new HostTxError(
        "unavailable",
        "No Solana wallet is available for this session.",
      );
    }
    const brought =
      tx.allowLinkedExternalWallet === true && tx.from !== wallet
        ? (this.bridge.linkedSolanaWallets ?? []).find(
            (linked) => linked.address === tx.from,
          )
        : undefined;
    if (tx.from !== wallet && brought?.connected !== true) {
      throw new HostTxError(
        "unavailable",
        brought
          ? "Connect the wallet you pay from and try again. Nothing was sent."
          : "The active wallet changed mid-flow. Reload and start again.",
      );
    }
    const sponsor = brought
      ? false
      : (this.bridge.solanaSponsorship?.(tx.chain) ?? false);
    try {
      const { signature } = await send(tx, {
        sponsor,
        silent: !brought && tx.signing === "auto",
      });
      return { encoding: "solana", signature };
    } catch (error) {
      const failure = toHostTxError(error);
      if (sponsor && failure.kind === "insufficient_funds") {
        throw new HostTxError(
          "sponsorship_unavailable",
          "Fee sponsorship didn't apply to this transaction. Nothing was sent — please try again in a moment.",
          { nonRetryable: false },
        );
      }
      throw failure;
    }
  }

  /**
   * Only a connected linked external wallet signs here. A wallet we
   * provisioned never signs typed data for a player: it sends instead.
   */
  async signTypedData(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`> {
    const { signTypedData, ensureExternalChain } = this.bridge;
    const linked = (this.bridge.linkedExternalWallets ?? []).find(
      (wallet) => wallet.address.toLowerCase() === address.toLowerCase(),
    );
    if (!signTypedData || !ensureExternalChain || linked?.connected !== true) {
      throw new HostTxError(
        "unavailable",
        "Connect the wallet you want to pay from and try again.",
      );
    }
    // The wallet rejects a domain chain that differs from its own chain.
    if (typedData.domain.chainId !== this.chainId) {
      throw new HostTxError(
        "wrong_chain",
        "This signature is for a different network.",
      );
    }
    try {
      await ensureExternalChain.call(this.bridge, address, this.chainId);
      return await signTypedData.call(this.bridge, typedData, address);
    } catch (error) {
      throw toHostTxError(error);
    }
  }

  openUrl(url: string): Promise<void> {
    this.bridge.openUrl?.(url);
    return Promise.resolve();
  }
}
