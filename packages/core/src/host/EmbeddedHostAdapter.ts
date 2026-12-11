import { stringToHex } from "viem";
import {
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
 * League.fun running inside a third-party wallet's dapp browser. PRODUCT.md §7
 * lists this as target state; the interface is satisfied so the surface can be
 * added without a refactor, and the TODOs below are integration work.
 *
 * The constraint versus web: there is no embedded wallet and no sponsored gas.
 * The injected EIP-1193 provider is the wallet, the user pays their own gas,
 * and the provider can switch chains or accounts at any moment. Hence:
 *
 *  - `getChainId` asks the provider every time. The user can switch networks
 *    while the page is open, and a voucher signed for the wrong chain reverts.
 *  - `sendTransaction` refuses when the provider's selected account differs
 *    from the address the calldata was built for. Vouchers are caller-bound,
 *    so signing from the wallet's current account reverts on-chain after the
 *    user approved.
 */

/** The slice of EIP-1193 this adapter needs. */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface EmbeddedHostAdapterOptions {
  /** Injected by the host page; null when running outside a dapp browser. */
  provider: Eip1193Provider | null;
  receipts: ReceiptWaiter;
  chainId: number;
  /**
   * An embedded surface has no Privy session of its own, so the
   * signed-message-to-DID exchange with the backend goes here.
   * TODO(embedded): implement once the backend exposes SIWE-style login.
   */
  exchangeSession?: (address: `0x${string}`) => Promise<{
    did: string;
    token: string;
  } | null>;
  receiptTimeoutMs?: number;
}

export class EmbeddedHostAdapter implements HostAdapter {
  readonly kind: HostKind = "embedded";

  private readonly provider: Eip1193Provider | null;
  private readonly receipts: ReceiptWaiter;
  private readonly chainId: number;
  private readonly exchangeSession: EmbeddedHostAdapterOptions["exchangeSession"];
  private readonly receiptTimeoutMs: number;
  private session: { did: string; token: string } | null = null;

  constructor(options: EmbeddedHostAdapterOptions) {
    this.provider = options.provider;
    this.receipts = options.receipts;
    this.chainId = options.chainId;
    this.exchangeSession = options.exchangeSession;
    this.receiptTimeoutMs = options.receiptTimeoutMs ?? 120_000;
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(this.provider !== null);
  }

  async login(): Promise<void> {
    const address = await this.requestAccount();
    if (!address) {
      throw new HostTxError("unavailable", "No wallet account was shared.");
    }
    // TODO(embedded): without exchangeSession the app is wallet-connected but
    // has no DID, so authenticated API calls 401. A wallet-keyed
    // pseudo-identity would violate invariant 1 (identity is the DID).
    this.session = (await this.exchangeSession?.(address)) ?? null;
  }

  logout(): Promise<void> {
    // EIP-1193 has no disconnect, so dropping our session is all we control.
    this.session = null;
    return Promise.resolve();
  }

  getDid(): Promise<string | null> {
    return Promise.resolve(this.session?.did ?? null);
  }

  getAuthToken(): Promise<string | null> {
    return Promise.resolve(this.session?.token ?? null);
  }

  async getActiveWalletAddress(): Promise<`0x${string}` | null> {
    if (!this.provider) return null;
    try {
      const accounts = await this.provider.request({ method: "eth_accounts" });
      if (!Array.isArray(accounts) || accounts.length === 0) return null;
      const first = accounts[0];
      return typeof first === "string" ? (first as `0x${string}`) : null;
    } catch {
      return null;
    }
  }

  /** Read live: the user can switch networks while the page is open. */
  /** This surface has no Solana wallet; its host wallet signs EVM only. */
  getSolanaWalletAddress(): Promise<string | null> {
    return Promise.resolve(null);
  }

  async getChainId(): Promise<number | null> {
    if (!this.provider) return null;
    try {
      const raw = await this.provider.request({ method: "eth_chainId" });
      if (typeof raw === "string") return Number.parseInt(raw, 16);
      if (typeof raw === "number") return raw;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Never sponsored. The injected provider is the user's own wallet, so no
   * paymaster of ours stands behind it.
   */
  gasPolicy(): Promise<GasPolicy> {
    return Promise.resolve("self");
  }

  async canTransact(chainId: number): Promise<boolean> {
    if (!this.provider) return false;
    const [current, address] = await Promise.all([
      this.getChainId(),
      this.getActiveWalletAddress(),
    ]);
    return current === chainId && address !== null;
  }

  /** Pay from a brought wallet is a web flow for now. */
  async signTypedData(
    _typedData: HostTypedData,
    _address: `0x${string}`,
  ): Promise<`0x${string}`> {
    throw typedDataUnavailable();
  }

  async signMessage(
    message: string,
    address: `0x${string}`,
  ): Promise<`0x${string}`> {
    const active = await this.getActiveWalletAddress();
    if (
      !this.provider ||
      !active ||
      active.toLowerCase() !== address.toLowerCase()
    ) {
      throw new HostTxError(
        "unavailable",
        "Your wallet changed. Reopen the deposit panel.",
      );
    }
    const signature = await this.provider.request({
      method: "personal_sign",
      params: [stringToHex(message), address],
    });
    if (
      typeof signature !== "string" ||
      !/^0x[0-9a-f]{130}$/i.test(signature)
    ) {
      throw new HostTxError(
        "unavailable",
        "The wallet did not return an EIP-191 signature.",
      );
    }
    return signature as `0x${string}`;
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
    if (!this.provider) {
      throw new HostTxError("unavailable", "No injected wallet was found.");
    }
    const current = await this.getChainId();
    if (current !== this.chainId) {
      throw new HostTxError(
        "wrong_chain",
        "Your wallet is on the wrong network.",
      );
    }
    const account = await this.getActiveWalletAddress();
    if (!account) {
      throw new HostTxError("unavailable", "No wallet account is selected.");
    }
    if (tx.from && tx.from.toLowerCase() !== account.toLowerCase()) {
      throw new HostTxError(
        "unavailable",
        "Your wallet switched accounts. Reload and start again.",
      );
    }

    let hash: `0x${string}`;
    try {
      const result = await this.provider.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: account,
            to: tx.to,
            ...(tx.data !== undefined ? { data: tx.data } : {}),
            ...(tx.value !== undefined
              ? { value: `0x${tx.value.toString(16)}` }
              : {}),
          },
        ],
      });
      if (typeof result !== "string") {
        throw new HostTxError("unknown", "Wallet returned no transaction hash");
      }
      hash = result as `0x${string}`;
    } catch (error) {
      throw toHostTxError(error);
    }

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

  async openUrl(url: string): Promise<void> {
    // TODO(embedded): some dapp browsers expose a host-specific open API.
    // Until then the app layer falls back to an anchor click.
    await Promise.resolve();
    throw new HostTxError(
      "unavailable",
      `Cannot open ${url} from this embedded host`,
    );
  }

  private async requestAccount(): Promise<`0x${string}` | null> {
    if (!this.provider) return null;
    const accounts = await this.provider.request({
      method: "eth_requestAccounts",
    });
    if (!Array.isArray(accounts) || accounts.length === 0) return null;
    const first = accounts[0];
    return typeof first === "string" ? (first as `0x${string}`) : null;
  }
}
