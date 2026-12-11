// The HostAdapter for local anvil sign-in. Dev builds only.
//
// Same shape as StubHostAdapter except for signing, which is the difference
// that matters: StubHostAdapter's `sendTransaction` records the request and
// returns a made-up hash, so a join or a claim looks like it worked while
// nothing reaches the chain, the indexer or the database. This one signs and
// waits for the receipt, so the money path behaves as it does under Privy.
//
// It stays in apps/web rather than packages/core: it reads a file written by
// dev/up.sh through a Vite-specific glob and is deleted from production builds
// by a Vite-specific substitution, and core must stay platform-agnostic to run
// under Expo.
import type {
  GasPolicy,
  HostAdapter,
  HostKind,
  HostTransactionRequest,
  HostTransactionResult,
  HostTypedData,
} from "@leaguefun/core";
import { HostTxError, toHostTxError } from "@leaguefun/core";
import {
  createWalletClient,
  http,
  publicActions,
  type TypedDataDefinition,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { env } from "../env";
import { activeChain } from "../lib/chain";
import { type DevAccount, devDid, mintDevJwt } from "./devLogin";
import { clearDevAccount, devBroughtAccount } from "./devSession";

export class LocalHostAdapter implements HostAdapter {
  readonly kind: HostKind = "web";
  private readonly account: DevAccount;
  private token: string | null = null;

  constructor(account: DevAccount) {
    this.account = account;
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }

  /**
   * Logging in is minting the token. There is no consent screen and nothing to
   * redirect to: the developer already chose the account by clicking it.
   */
  async login(): Promise<void> {
    this.token = await mintDevJwt(devDid(this.account));
  }

  /**
   * Clears the selection, not just the token. With the account still in the
   * store, HostProvider rebuilds the same adapter and sign-out puts the
   * developer back where they were with a fresh token.
   */
  logout(): Promise<void> {
    this.token = null;
    clearDevAccount();
    return Promise.resolve();
  }

  getDid(): Promise<string | null> {
    return Promise.resolve(devDid(this.account));
  }

  /**
   * Minted on demand and cached until logout. The token carries a one-hour
   * exp, and a session that outlives it re-mints on the next miss rather than
   * 401ing every request.
   */
  async getAuthToken(): Promise<string | null> {
    if (!this.token) this.token = await mintDevJwt(devDid(this.account));
    return this.token;
  }

  getActiveWalletAddress(): Promise<`0x${string}` | null> {
    return Promise.resolve(this.account.address);
  }

  getSolanaWalletAddress(): Promise<string | null> {
    return Promise.resolve(this.account.solana?.address ?? null);
  }

  getChainId(): Promise<number | null> {
    return Promise.resolve(activeChain.id);
  }

  canTransact(chainId: number): Promise<boolean> {
    return Promise.resolve(chainId === activeChain.id);
  }

  /**
   * Always `self`. Gas sponsorship is a property of a Privy embedded wallet,
   * which an anvil account is not, so claiming it would make the UI promise a
   * sponsorship that does not exist. Anvil accounts are ETH-funded anyway.
   */
  gasPolicy(): Promise<GasPolicy> {
    return Promise.resolve("self");
  }

  /**
   * Sign, broadcast, and wait for the receipt. That is the interface's
   * contract: a resolved promise means it happened, not that it was sent.
   *
   * A reverted receipt is a failure here. viem resolves rather than throws for
   * `status: "reverted"`, so returning it as success shows a failed join a
   * green checkmark.
   */
  async sendTransaction(
    tx: HostTransactionRequest,
  ): Promise<HostTransactionResult> {
    if (tx.encoding === "solana") {
      const solana = this.account.solana;
      if (!solana || tx.from !== solana.address) {
        throw new HostTxError(
          "unavailable",
          `This action was prepared for ${tx.from}, which is not the selected local account's Solana wallet.`,
        );
      }
      try {
        // Loaded on the first Solana send, so the SDK stays off first paint.
        const { sendWithSecretKey } = await import("../lib/solana");
        const signature = await sendWithSecretKey(tx, solana.secretKey);
        return { encoding: "solana", signature };
      } catch (error) {
        throw toHostTxError(error);
      }
    }
    // Vouchers are bound to a specific caller, so signing from another account
    // produces a transaction the contract rejects. Refuse it here, where the
    // message can name the account that was expected.
    if (
      tx.from &&
      tx.from.toLowerCase() !== this.account.address.toLowerCase()
    ) {
      // `unavailable` rather than a new kind: this host genuinely cannot
      // perform the action, and a new kind would widen a union every surface
      // switches on, for a dev-only path.
      throw new HostTxError(
        "unavailable",
        `This action was prepared for ${tx.from} but the selected local account is ${this.account.address}. Pick that account in the dev switcher.`,
      );
    }

    const wallet = createWalletClient({
      account: privateKeyToAccount(this.account.privateKey),
      chain: activeChain,
      transport: http(env.rpcUrl),
    }).extend(publicActions);

    let hash: `0x${string}`;
    try {
      hash = await wallet.sendTransaction({
        to: tx.to,
        data: tx.data,
        value: tx.value,
      });
    } catch (error) {
      throw toHostTxError(error);
    }

    try {
      await tx.onBroadcast?.(hash);
      const receipt = await wallet.waitForTransactionReceipt({ hash });
      if (receipt.status === "reverted") {
        throw new HostTxError(
          "reverted",
          "The transaction reverted on chain.",
          { hash },
        );
      }
    } catch (error) {
      throw toHostTxError(error, { hash });
    }

    return { encoding: "evm", hash };
  }

  async signMessage(
    message: string,
    address: `0x${string}`,
  ): Promise<`0x${string}`> {
    if (address.toLowerCase() !== this.account.address.toLowerCase()) {
      throw new HostTxError(
        "unavailable",
        "The active wallet changed. Select the original wallet.",
      );
    }
    return privateKeyToAccount(this.account.privateKey).signMessage({
      message,
    });
  }

  /** Signs as the dev brought wallet (`devBroughtAccount`), never the session. */
  async signTypedData(
    typedData: HostTypedData,
    address: `0x${string}`,
  ): Promise<`0x${string}`> {
    const brought = devBroughtAccount();
    if (brought?.address.toLowerCase() !== address.toLowerCase()) {
      throw new HostTxError(
        "unavailable",
        "Connect the wallet you want to pay from and try again.",
      );
    }
    if (typedData.domain.chainId !== activeChain.id) {
      throw new HostTxError(
        "wrong_chain",
        "This signature is for a different network.",
      );
    }
    return privateKeyToAccount(brought.privateKey).signTypedData(
      typedData as TypedDataDefinition,
    );
  }

  openUrl(url: string): Promise<void> {
    window.open(url, "_blank", "noopener,noreferrer");
    return Promise.resolve();
  }
}
