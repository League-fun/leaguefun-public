import { isAddress } from "viem";
import type { ApiClient } from "./api/client.ts";
import { type ChainInfo, chainEncoding, findChain } from "./chain/chains.ts";
import { encodeApprove, encodeBuyPro, toUint256 } from "./chain/encode.ts";
import {
  type ChainReader,
  readGatewayPaused,
  readPaymentToken,
  readProPrice,
  readUsdcAllowance,
  readUsdcBalance,
} from "./chain/reads.ts";
import {
  readSolanaTokenBalance,
  type SolanaRpc,
  type SolanaTransactionWire,
  solanaRequestFromWire,
} from "./chain/solana.ts";
import {
  SolanaTransactionRefused,
  verifySolanaBuyPro,
} from "./chain/solanaVerify.ts";
import type { HostAdapter, HostTxErrorKind } from "./host/HostAdapter.ts";
import { evmTransactionHash, HostTxError } from "./host/HostAdapter.ts";
import {
  approveIntent,
  buyProIntent,
  chainBuyProIntent,
} from "./host/intents.ts";
import { unlessProvablyUnsent } from "./host/txErrors.ts";

/**
 * The on-chain PRO badge purchase:
 *
 *   1. init      — POST /pro/purchase/init with the sending wallet. This binds
 *                  the authenticated user to that wallet (the indexer resolves
 *                  the eventual ProBought event through the row) and returns
 *                  `{ amount, gateway_address, token_address }`. The client
 *                  never configures addresses or price; the backend reads them
 *                  from the deployed contract, so the two always agree.
 *   2. preflight — chain reads before any signature: pause switch, live
 *                  proPrice against the init amount, paymentToken against the
 *                  init token, balance, allowance.
 *   3. approve   — USDC.approve(gateway, amount), skipped when the allowance
 *                  already covers the price.
 *   4. buyPRO    — Gateway.buyPRO(amount). Reverts unless amount == proPrice.
 *
 * There is no backend confirm call after the buy: `/dev/user/become_pro` is a
 * dev-only seam and 404s in production. The confirmation is the indexer seeing
 * ProBought and flipping the badge, so callers refresh /users/self (at once,
 * then again after a few seconds) and show "activating" until it lands.
 *
 * buyPRO is not idempotent — a resend is a second full-price purchase — so
 * after a possibly-broadcast buy failure the flow verifies through the
 * allowance, which the approve left at a known value and buyPRO consumes
 * exactly `amount` of:
 *
 *   allowance == before - amount → the buy landed. Success, never a resend.
 *   allowance == before          → not landed (may still be in the mempool).
 *                                  Non-retryable "check back", no resend.
 *   anything else                → unknown. Same cautious verdict.
 */

export type BuyProStep =
  | "idle"
  | "init"
  | "preflight"
  | "approve"
  | "buy"
  | "verify"
  | "done";

export type BuyProErrorKind =
  | HostTxErrorKind
  /** The init call failed (auth, conflict, malformed payload…). */
  | "init_failed"
  /** Another account holds an open purchase for this wallet (HTTP 409). */
  | "wallet_in_use"
  /** The server refused init: the wallet is not linked to this account. */
  | "wallet_not_owned"
  /** proPrice() is 0 on-chain / backend said 503 — purchase not set up. */
  | "not_configured"
  /** The on-chain price no longer matches what init returned. */
  | "price_changed"
  /** init's token is not the Gateway's payment token — a config fault. */
  | "token_mismatch"
  /** The wallet cannot cover the PRO price. */
  | "insufficient_usdc"
  /** The Gateway is paused — every money path reverts until it lifts. */
  | "paused";

export class BuyProError extends Error {
  readonly kind: BuyProErrorKind;
  readonly step: BuyProStep;
  /**
   * False whenever re-running could buy PRO twice. The UI must not offer a
   * retry action then.
   */
  readonly retryable: boolean;

  constructor(
    kind: BuyProErrorKind,
    step: BuyProStep,
    message: string,
    retryable: boolean,
  ) {
    super(message);
    this.name = "BuyProError";
    this.kind = kind;
    this.step = step;
    this.retryable = retryable;
  }
}

export interface BuyProDeps {
  api: ApiClient;
  host: HostAdapter;
  chain: ChainReader;
  /** Named in both signing confirmations. */
  chainId: number;
  /**
   * The chain to pay on. PRO is one entitlement per account, so a purchase
   * on any chain grants it on every chain (DECISIONS 2026-09-23 #3). Absent
   * means this box's Base chain.
   */
  payOn?: string;
  chains?: readonly ChainInfo[];
  solanaRpc?: SolanaRpc;
}

export interface BuyProResult {
  /**
   * "purchased": the buy mined. "confirmed_after_timeout": the wallet timed
   * out and the allowance re-read proved the earlier send landed.
   */
  outcome: "purchased" | "confirmed_after_timeout";
  /** Atomic USDC paid — the contract's price, via init. */
  amount: bigint;
  approveHash: `0x${string}` | null;
  /** The purchase's hash, or its signature on Solana. */
  hash: string | null;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: EARNED — the third money path (approve -> buyPRO -> confirm), same shape and same reasons as the two flow machines. Worth a look if it grows: unlike those, it has no resume story, so a future split has fewer invariants to preserve.
export async function runBuyPro(
  deps: BuyProDeps,
  /**
   * `expectedAmount` is the price the player saw. Our wallet signs with no
   * Privy prompt, so this check is the only one between that price and the
   * charge.
   */
  input: { expectedAmount: bigint },
  onStep?: (step: BuyProStep) => void,
): Promise<BuyProResult> {
  if (deps.payOn && chainEncoding(deps.payOn) === "solana") {
    return runBuyProSolana(deps, deps.payOn, input, onStep);
  }
  const step = (next: BuyProStep) => onStep?.(next);

  step("init");
  const wallet = await deps.host.getActiveWalletAddress();
  if (!wallet) {
    throw new BuyProError(
      "unavailable",
      "init",
      "No wallet is available to buy PRO with. Sign in and try again.",
      true,
    );
  }

  const init = await deps.api.initProPurchase(wallet);
  if (!init.ok) {
    // The sending wallet is not linked to the signed-in account, so the same
    // wallet can only 403 again. The fix is a different wallet, not a retry.
    if (init.code === "wallet_not_owned") {
      throw new BuyProError(
        "wallet_not_owned",
        "init",
        "A PRO purchase can only start from a wallet linked to your account. Sign in with the wallet you want to pay with and try again.",
        false,
      );
    }
    if (init.status === 503) {
      throw new BuyProError(
        "not_configured",
        "init",
        "PRO purchase isn't switched on for this deployment yet.",
        false,
      );
    }
    if (init.status === 409) {
      // The wallet's open purchase row belongs to another user, so retrying as
      // this one can only 409 again.
      throw new BuyProError(
        "wallet_in_use",
        "init",
        "This wallet already has a PRO purchase in progress under another account.",
        false,
      );
    }
    throw new BuyProError("init_failed", "init", init.error, true);
  }

  let amount: bigint;
  try {
    amount = toUint256(init.data.amount, "amount");
  } catch (cause) {
    throw new BuyProError(
      "init_failed",
      "init",
      cause instanceof Error ? cause.message : "init returned a bad amount",
      true,
    );
  }
  if (
    !isAddress(init.data.gateway_address) ||
    !isAddress(init.data.token_address)
  ) {
    throw new BuyProError(
      "init_failed",
      "init",
      "init returned malformed contract addresses.",
      true,
    );
  }
  const gateway = init.data.gateway_address as `0x${string}`;
  const token = init.data.token_address as `0x${string}`;
  if (amount !== input.expectedAmount) {
    throw new BuyProError(
      "price_changed",
      "init",
      "The PRO price changed since you opened this screen. Nothing was charged. Check the new price and try again.",
      true,
    );
  }

  step("preflight");
  let livePrice: bigint;
  let paymentToken: `0x${string}`;
  let paused: boolean;
  let balance: bigint;
  let allowance: bigint;
  try {
    [livePrice, paymentToken, paused, balance, allowance] = await Promise.all([
      readProPrice(deps.chain, { gatewayAddress: gateway }),
      readPaymentToken(deps.chain, { gatewayAddress: gateway }),
      readGatewayPaused(deps.chain, { gatewayAddress: gateway }),
      readUsdcBalance(deps.chain, { usdcAddress: token, owner: wallet }),
      readUsdcAllowance(deps.chain, {
        usdcAddress: token,
        owner: wallet,
        spender: gateway,
      }),
    ]);
  } catch (cause) {
    throw new BuyProError(
      "unknown",
      "preflight",
      cause instanceof Error ? cause.message : "Could not read the contract.",
      true,
    );
  }

  if (paused) {
    throw new BuyProError(
      "paused",
      "preflight",
      "The contract is paused for maintenance. Nothing was charged — try again once the pause lifts.",
      true,
    );
  }
  // buyPRO reverts with InvalidProAmount unless amount == proPrice(), so a
  // price move between init and now costs two doomed signatures. A retry
  // re-runs init and picks up the new price.
  if (livePrice !== amount) {
    throw new BuyProError(
      "price_changed",
      "preflight",
      "The PRO price changed while you were buying. Try again to get the current price.",
      true,
    );
  }
  // Approving a token the Gateway will not pull succeeds silently, then the
  // buy reverts with nothing to point at.
  if (paymentToken.toLowerCase() !== token.toLowerCase()) {
    throw new BuyProError(
      "token_mismatch",
      "preflight",
      "The backend and the contract disagree about the payment token. Nothing was charged — please contact support.",
      false,
    );
  }
  if (balance < amount) {
    throw new BuyProError(
      "insufficient_usdc",
      "preflight",
      "Your wallet does not hold enough USDC for the PRO price. Deposit first, then try again.",
      true,
    );
  }

  let approveHash: `0x${string}` | null = null;
  // The allowance at buy time — the baseline the verify step compares against.
  let allowanceAtBuy = allowance;
  if (allowance < amount) {
    step("approve");
    try {
      const approved = await deps.host.sendTransaction({
        ...encodeApprove({
          usdcAddress: token,
          spender: gateway,
          value: amount,
        }),
        from: wallet,
        // Silent only for a wallet we provisioned; the adapter decides.
        signing: "auto",
        intent: approveIntent({
          amount,
          spender: gateway,
          chainId: deps.chainId,
        }),
      });
      approveHash = evmTransactionHash(approved);
      allowanceAtBuy = amount;
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : "The approval failed.";
      const kind = cause instanceof HostTxError ? cause.kind : "unknown";
      // An approve failure is always retryable: no money moved, and a re-run
      // re-reads the allowance, so the worst case is a duplicate approve of
      // the same amount.
      throw new BuyProError(kind, "approve", message, true);
    }
  }

  step("buy");
  try {
    const bought = await deps.host.sendTransaction({
      ...encodeBuyPro({ gatewayAddress: gateway, amount }),
      from: wallet,
      signing: "auto",
      intent: buyProIntent({
        amount,
        gatewayAddress: gateway,
        chainId: deps.chainId,
      }),
    });
    step("done");
    return {
      outcome: "purchased",
      amount,
      approveHash,
      hash: evmTransactionHash(bought),
    };
  } catch (cause) {
    if (!(cause instanceof HostTxError)) {
      throw new BuyProError(
        "unknown",
        "buy",
        cause instanceof Error ? cause.message : "The purchase failed.",
        false,
      );
    }

    // A timeout may be post-broadcast, so the witness runs before any retry
    // verdict: a warm-up failure that proves nothing costs one read, while a
    // retry past a landed purchase charges twice.
    if (cause.kind === "timeout") {
      // The buy may be on-chain; the allowance is the witness.
      step("verify");
      let after: bigint | null = null;
      try {
        after = await readUsdcAllowance(deps.chain, {
          usdcAddress: token,
          owner: wallet,
          spender: gateway,
        });
      } catch {
        after = null; // Read failed too — fall through to the cautious error.
      }
      if (after !== null && after === allowanceAtBuy - amount) {
        // buyPRO consumed exactly `amount` of the allowance, so the earlier send
        // landed. Report success rather than resend.
        step("done");
        return {
          outcome: "confirmed_after_timeout",
          amount,
          approveHash,
          hash: cause.hash,
        };
      }
    }

    // Provably-not-broadcast failures may retry: the flow re-runs from init
    // and re-checks everything before sending again.
    if (!cause.nonRetryable) {
      throw new BuyProError(cause.kind, "buy", cause.message, true);
    }
    throw new BuyProError(
      cause.kind,
      "verify",
      "The purchase may still be confirming. Check back shortly — do not buy again.",
      false,
    );
  }
}

/**
 * PRO bought on a Solana chain. The API builds `buy_pro` at the program's
 * price and records the pending purchase; the event reader grants PRO once
 * the payment is final.
 *
 * `buy_pro` is not idempotent, so only a send that provably never left may be
 * retried.
 */
async function runBuyProSolana(
  deps: BuyProDeps,
  chainKey: string,
  input: { expectedAmount: bigint },
  onStep?: (step: BuyProStep) => void,
): Promise<BuyProResult> {
  const step = (next: BuyProStep) => onStep?.(next);
  step("init");
  const chain = findChain(deps.chains, chainKey);
  const wallet = await deps.host.getSolanaWalletAddress();
  if (!wallet || !chain) {
    throw new BuyProError(
      "unavailable",
      "init",
      "No wallet is available to buy PRO with on this chain. Sign in and try again.",
      true,
    );
  }
  const init = await deps.api.initSolanaProPurchase(
    chain.deployment_id,
    wallet,
  );
  if (!init.ok) {
    if (init.code === "wallet_not_owned") {
      throw new BuyProError(
        "wallet_not_owned",
        "init",
        "A PRO purchase can only start from a wallet linked to your account.",
        false,
      );
    }
    if (init.status === 503) {
      throw new BuyProError(
        "not_configured",
        "init",
        "PRO purchase isn't switched on for this chain yet.",
        false,
      );
    }
    if (init.status === 409) {
      throw new BuyProError(
        "wallet_in_use",
        "init",
        "This wallet already has a PRO purchase in progress under another account.",
        false,
      );
    }
    throw new BuyProError("init_failed", "init", init.error, true);
  }
  const amount = toUint256(init.data.amount, "amount");
  if (amount !== input.expectedAmount) {
    throw new BuyProError(
      "price_changed",
      "init",
      "The PRO price changed since you opened this screen. Nothing was charged. Check the new price and try again.",
      true,
    );
  }

  step("preflight");
  const wire: SolanaTransactionWire = {
    encoding: "solana",
    chain: chain.key,
    deployment_id: chain.deployment_id,
    from: wallet,
    instructions: [init.data.instruction],
    lookup_tables: chain.lookup_tables ?? [],
  };
  await verifyBuyPro(wire, chain, amount);
  if (deps.solanaRpc) {
    let balance: bigint | null = null;
    try {
      balance = await readSolanaTokenBalance(deps.solanaRpc, {
        owner: wallet,
        mint: chain.payment_token,
      });
    } catch {
      balance = null;
    }
    if (balance !== null && balance < amount) {
      throw new BuyProError(
        "insufficient_usdc",
        "preflight",
        "Your wallet does not hold enough USDC for the PRO price. Deposit first, then try again.",
        true,
      );
    }
  }

  step("buy");
  try {
    const sent = await deps.host.sendTransaction(
      solanaRequestFromWire(wire, {
        // The PRO screen showed the price, and the instruction matches it.
        signing: "auto",
        intent: chainBuyProIntent({ amount, chainName: chain.name }),
      }),
    );
    step("done");
    return {
      outcome: "purchased",
      amount,
      approveHash: null,
      hash: sent.encoding === "solana" ? sent.signature : null,
    };
  } catch (cause) {
    const failure = unlessProvablyUnsent(cause);
    if (!failure.nonRetryable) {
      throw new BuyProError(failure.kind, "buy", failure.message, true);
    }
    throw new BuyProError(
      failure.kind,
      "verify",
      "The purchase may still be confirming. Check back shortly — do not buy again.",
      false,
    );
  }
}

async function verifyBuyPro(
  wire: SolanaTransactionWire,
  chain: ChainInfo,
  amount: bigint,
): Promise<void> {
  if (!chain.program) {
    throw new BuyProError(
      "unavailable",
      "preflight",
      "This app could not check the PRO purchase yet. Nothing was charged. Try again.",
      true,
    );
  }
  try {
    await verifySolanaBuyPro(wire, {
      chain: chain.key,
      program: chain.program,
      mint: chain.payment_token,
      wallet: wire.from,
      amount,
    });
  } catch (error) {
    if (!(error instanceof SolanaTransactionRefused)) throw error;
    throw new BuyProError(
      "init_failed",
      "preflight",
      `${error.message} Nothing was charged. Contact support.`,
      false,
    );
  }
}
