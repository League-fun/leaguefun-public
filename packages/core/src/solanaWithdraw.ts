import type { ApiClient } from "./api/client.ts";
import { type ChainInfo, findChain } from "./chain/chains.ts";
import {
  isSolanaAddress,
  type SolanaTransactionWire,
  solanaRequestFromWire,
} from "./chain/solana.ts";
import {
  SolanaTransactionRefused,
  verifySolanaWithdraw,
} from "./chain/solanaVerify.ts";
import { parseTokenAmount } from "./format.ts";
import type { HostAdapter } from "./host/HostAdapter.ts";
import { solanaWithdrawIntent } from "./host/intents.ts";
import { unlessProvablyUnsent } from "./host/txErrors.ts";
import {
  WithdrawError,
  type WithdrawIssue,
  type WithdrawStep,
} from "./wallet.ts";

/**
 * USDC out of the player's Solana wallet. The API builds the transfer (the
 * D4 rule: core builds no Solana instruction data). It refuses an amount
 * above the balance and a recipient with no USDC account it owns.
 * Core checks the built transfer against the form before it signs. A send
 * that may have left is never offered again, because a transfer resent is
 * money sent twice.
 */

export type SolanaWithdrawValidation =
  | { ok: true; to: string; amount: bigint }
  | { ok: false; issue: WithdrawIssue };

/** The withdraw form's check, for a Solana destination. */
export function validateSolanaWithdraw(input: {
  to: string;
  amountText: string;
  balance?: bigint | null;
  /** The chain's `token_decimals`; undefined until `GET /chains` answers. */
  decimals: number | undefined;
}): SolanaWithdrawValidation {
  const to = input.to.trim();
  if (!isSolanaAddress(to))
    return { ok: false, issue: "invalid_solana_address" };
  if (input.decimals === undefined)
    return { ok: false, issue: "token_unknown" };
  let amount: bigint;
  try {
    amount = parseTokenAmount(input.amountText, input.decimals);
  } catch {
    return { ok: false, issue: "invalid_amount" };
  }
  if (amount <= 0n) return { ok: false, issue: "not_positive" };
  if (
    input.balance !== undefined &&
    input.balance !== null &&
    amount > input.balance
  ) {
    return { ok: false, issue: "exceeds_balance" };
  }
  return { ok: true, to, amount };
}

export interface SolanaWithdrawDeps {
  host: HostAdapter;
  api: Pick<ApiClient, "withdrawSolana">;
  chains?: readonly ChainInfo[];
}

export interface SolanaWithdrawResult {
  amount: bigint;
  to: string;
  /** The transaction signature. */
  hash: string;
}

export async function runSolanaWithdraw(
  deps: SolanaWithdrawDeps,
  /** `from` is the wallet the player reviewed. */
  input: { chainKey: string; from: string; to: string; amount: bigint },
  onStep?: (step: WithdrawStep) => void,
): Promise<SolanaWithdrawResult> {
  const step = (next: WithdrawStep) => onStep?.(next);
  step("preflight");
  const chain = findChain(deps.chains, input.chainKey);
  const wallet = await deps.host.getSolanaWalletAddress();
  if (!wallet || !chain) {
    throw new WithdrawError(
      "unavailable",
      "preflight",
      "No Solana wallet is available to withdraw from. Sign in and try again.",
      true,
    );
  }
  if (wallet !== input.from) {
    throw new WithdrawError(
      "wallet_changed",
      "preflight",
      "Your active wallet changed since you checked this withdrawal. Nothing was sent. Go back and check it again.",
      true,
    );
  }
  const built = await deps.api.withdrawSolana({
    deployment_id: chain.deployment_id,
    from: wallet,
    to: input.to,
    amount: input.amount.toString(),
  });
  if (!built.ok && built.code === "recipient_token_account_missing") {
    throw new WithdrawError(
      "recipient_account_missing",
      "preflight",
      "That address has no USDC account on Solana yet. Nothing was sent.",
      true,
    );
  }
  if (!built.ok) {
    throw new WithdrawError("unknown", "preflight", built.error, true);
  }
  await verifyTransfer(built.data, chain, wallet, input);

  step("send");
  try {
    const sent = await deps.host.sendTransaction(
      solanaRequestFromWire(built.data, {
        // The withdraw form showed the amount and the recipient.
        signing: "auto",
        intent: solanaWithdrawIntent({
          amount: input.amount,
          to: input.to,
          chainName: chain.name,
        }),
      }),
    );
    step("done");
    return {
      amount: input.amount,
      to: input.to,
      hash: sent.encoding === "solana" ? sent.signature : "",
    };
  } catch (cause) {
    const failure = unlessProvablyUnsent(cause);
    throw new WithdrawError(
      failure.kind,
      "send",
      failure.message,
      !failure.nonRetryable,
    );
  }
}

async function verifyTransfer(
  wire: SolanaTransactionWire,
  chain: ChainInfo,
  wallet: string,
  input: { to: string; amount: bigint },
): Promise<void> {
  try {
    await verifySolanaWithdraw(wire, {
      chain: chain.key,
      mint: chain.payment_token,
      decimals: chain.token_decimals,
      wallet,
      to: input.to,
      amount: input.amount,
    });
  } catch (error) {
    if (!(error instanceof SolanaTransactionRefused)) throw error;
    throw new WithdrawError(
      "unknown",
      "preflight",
      `${error.message} Nothing was sent. Contact support.`,
      false,
    );
  }
}
