import type { ApiClient, ApiErrorCode } from "./api/client.ts";
import { type ChainInfo, findChain } from "./chain/chains.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  readSolanaTokenBalance,
  type SolanaRpc,
  type SolanaTransactionWire,
  solanaRequestFromWire,
} from "./chain/solana.ts";
import {
  SolanaTransactionRefused,
  verifySolanaDeposit,
} from "./chain/solanaVerify.ts";
import type { HostAdapter } from "./host/HostAdapter.ts";
import { solanaPayFromWalletIntent } from "./host/intents.ts";
import { unlessProvablyUnsent } from "./host/txErrors.ts";
import { PayFromWalletError } from "./payFromWallet.ts";

/**
 * "Pay from your wallet" on Solana: a wallet the player brought (Seeker,
 * Phantom, Solflare) sends USDC to the League.fun Solana wallet. The API
 * builds the transfer (the D4 rule) and core checks it. The brought wallet
 * signs and pays the fee in SOL. It also pays the rent when the League.fun
 * wallet has no USDC account yet.
 *
 * The work is in two parts. `prepareSolanaDeposit` runs before the player
 * taps Confirm. `sendSolanaDeposit` runs on the tap. A mobile wallet opens
 * only from a user gesture, so the tap must reach the wallet without a
 * network round trip to the API first.
 *
 * A send that may have left is never offered again: a transfer resent is
 * money sent twice.
 */

/** The fee of one signature, in lamports. */
const SOLANA_SIGNATURE_FEE = 5_000n;
/** An SPL token account's size, in bytes. Rent depends on it. */
const TOKEN_ACCOUNT_BYTES = 165;

export interface PreparedSolanaDeposit {
  chain: ChainInfo;
  /** The brought wallet. It signs and pays the fee. */
  from: string;
  /** The League.fun Solana wallet. */
  to: string;
  amount: bigint;
  wire: SolanaTransactionWire;
  /** The transfer also creates the League.fun wallet's USDC account. */
  createsAccount: boolean;
  /**
   * Lamports the brought wallet pays for that account: its rent less what the
   * address already holds. Zero without the create.
   */
  accountRent: bigint;
}

export interface SolanaDepositDeps {
  host: HostAdapter;
  api: Pick<ApiClient, "depositSolana">;
  rpc: SolanaRpc;
  chains?: readonly ChainInfo[];
}

/**
 * Lamports the brought wallet needs: the fee, the rent of a new token
 * account, and its own rent-exempt minimum. Solana refuses a transaction
 * that leaves the fee payer above zero but below that minimum.
 *
 * The associated token program charges only the rent the new account's
 * address does not hold yet. Anyone can send SOL to that address first.
 */
export async function solanaDepositLamportsNeeded(
  rpc: SolanaRpc,
  newAccount: string | null,
): Promise<{ needed: bigint; accountRent: bigint }> {
  const payerMinimum = await rentExemptMinimum(rpc, 0);
  let accountRent = 0n;
  if (newAccount !== null) {
    const [rent, held] = await Promise.all([
      rentExemptMinimum(rpc, TOKEN_ACCOUNT_BYTES),
      readLamports(rpc, newAccount),
    ]);
    accountRent = rent > held ? rent - held : 0n;
  }
  return {
    needed: SOLANA_SIGNATURE_FEE + accountRent + payerMinimum,
    accountRent,
  };
}

export async function prepareSolanaDeposit(
  deps: SolanaDepositDeps,
  input: { chainKey: string; from: string; amount: bigint },
): Promise<PreparedSolanaDeposit> {
  const chain = findChain(deps.chains, input.chainKey);
  const to = await deps.host.getSolanaWalletAddress();
  if (!to || !chain) {
    throw new PayFromWalletError(
      "unavailable",
      "balance",
      "No League.fun Solana wallet is available. Sign in and try again.",
    );
  }
  if (input.from === to) {
    throw new PayFromWalletError(
      "invalid_wallets",
      "balance",
      "Pick a wallet you brought, not your League.fun wallet.",
      { retryable: false },
    );
  }
  if (input.amount <= 0n) {
    throw new PayFromWalletError(
      "invalid_wallets",
      "balance",
      "Enter an amount above zero.",
      { retryable: false },
    );
  }
  await checkUsdc(deps.rpc, chain, input);

  const built = await deps.api.depositSolana({
    deployment_id: chain.deployment_id,
    from: input.from,
    to,
    amount: input.amount.toString(),
  });
  if (!built.ok) throw buildRefused(built);
  const { createsAccount } = await verifyDeposit(built.data, chain, {
    from: input.from,
    to,
    amount: input.amount,
  });
  const accountRent = await checkSol(
    deps.rpc,
    input.from,
    createsAccount ? createdAccount(built.data) : null,
  );
  return {
    chain,
    from: input.from,
    to,
    amount: input.amount,
    wire: built.data,
    createsAccount,
    accountRent,
  };
}

/** Run this from the Confirm tap. It opens the brought wallet. */
export async function sendSolanaDeposit(
  deps: Pick<SolanaDepositDeps, "host">,
  prepared: PreparedSolanaDeposit,
): Promise<{ signature: string }> {
  try {
    const sent = await deps.host.sendTransaction(
      solanaRequestFromWire(prepared.wire, {
        // A brought wallet always shows its own prompt.
        signing: "prompt",
        allowLinkedExternalWallet: true,
        intent: solanaPayFromWalletIntent({
          amount: prepared.amount,
          from: prepared.from,
          to: prepared.to,
          chainName: prepared.chain.name,
        }),
      }),
    );
    return { signature: sent.encoding === "solana" ? sent.signature : "" };
  } catch (cause) {
    const failure = unlessProvablyUnsent(cause);
    const retryable = !failure.nonRetryable;
    if (failure.kind === "wrong_chain") {
      throw new PayFromWalletError(
        "wrong_solana_network",
        "submit",
        `Switch the wallet you pay from to ${prepared.chain.name}, then try again. Nothing was sent.`,
        { retryable },
      );
    }
    throw new PayFromWalletError(
      depositFailureKind(failure),
      "submit",
      failure.message,
      { retryable },
    );
  }
}

/**
 * The checks before the tap passed, so a shortfall at the send is SOL only
 * when the wallet names lamports or rent. A token shortfall stays USDC.
 */
function depositFailureKind(failure: {
  kind: PayFromWalletError["kind"];
  message: string;
}): PayFromWalletError["kind"] {
  if (failure.kind !== "insufficient_funds") return failure.kind;
  return /lamports|for rent|no record of a prior credit/i.test(failure.message)
    ? "insufficient_sol"
    : "insufficient_funds";
}

function buildRefused(built: {
  error: string;
  code: ApiErrorCode | null;
}): PayFromWalletError {
  switch (built.code) {
    case "privy_unavailable":
      return new PayFromWalletError(
        "unknown",
        "balance",
        "Could not check your linked wallets right now. Nothing was sent. Try again.",
      );
    case "solana_token_account_unusable":
      return new PayFromWalletError(
        "unknown",
        "balance",
        "Your League.fun wallet's USDC account cannot receive this transfer. Nothing was sent. Contact support.",
        { retryable: false },
      );
    default:
      return new PayFromWalletError("unknown", "balance", built.error);
  }
}

async function checkUsdc(
  rpc: SolanaRpc,
  chain: ChainInfo,
  input: { from: string; amount: bigint },
): Promise<void> {
  const balance = await readOrThrow(() =>
    readSolanaTokenBalance(rpc, {
      owner: input.from,
      mint: chain.payment_token,
    }),
  );
  if (balance < input.amount) {
    throw new PayFromWalletError(
      "insufficient_funds",
      "balance",
      "That wallet holds less USDC than this amount. Nothing was sent.",
    );
  }
}

async function checkSol(
  rpc: SolanaRpc,
  from: string,
  newAccount: string | null,
): Promise<bigint> {
  const [lamports, { needed, accountRent }] = await readOrThrow(() =>
    Promise.all([
      readLamports(rpc, from),
      solanaDepositLamportsNeeded(rpc, newAccount),
    ]),
  );
  if (lamports < needed) {
    throw new PayFromWalletError(
      "insufficient_sol",
      "balance",
      "That wallet needs a little SOL to pay the network fee. Add SOL to it and try again. Nothing was sent.",
    );
  }
  return accountRent;
}

async function verifyDeposit(
  wire: SolanaTransactionWire,
  chain: ChainInfo,
  input: { from: string; to: string; amount: bigint },
): Promise<{ createsAccount: boolean }> {
  try {
    return await verifySolanaDeposit(wire, {
      chain: chain.key,
      mint: chain.payment_token,
      decimals: chain.token_decimals,
      wallet: input.from,
      to: input.to,
      amount: input.amount,
    });
  } catch (error) {
    if (!(error instanceof SolanaTransactionRefused)) throw error;
    throw new PayFromWalletError(
      "unknown",
      "balance",
      `${error.message} Nothing was sent. Contact support.`,
      { retryable: false },
    );
  }
}

/** The token account the verified create makes: its account 1. */
function createdAccount(wire: SolanaTransactionWire): string | null {
  const create = wire.instructions.find(
    (instruction) => instruction.program === ASSOCIATED_TOKEN_PROGRAM,
  );
  return create?.accounts[1]?.pubkey ?? null;
}

async function readLamports(rpc: SolanaRpc, owner: string): Promise<bigint> {
  const result = (await rpc.call("getBalance", [
    owner,
    { commitment: "confirmed" },
  ])) as { value?: unknown } | null;
  return toLamports(result?.value, "getBalance");
}

async function rentExemptMinimum(
  rpc: SolanaRpc,
  bytes: number,
): Promise<bigint> {
  const result = await rpc.call("getMinimumBalanceForRentExemption", [bytes]);
  return toLamports(result, "getMinimumBalanceForRentExemption");
}

function toLamports(value: unknown, method: string): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${method}: malformed lamports`);
  }
  return BigInt(value);
}

/** A failed read sends nothing, so a retry is safe. */
async function readOrThrow<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    throw new PayFromWalletError(
      "unknown",
      "balance",
      "Could not read the network. Nothing was sent. Try again.",
    );
  }
}
