import {
  HostTxError,
  type SolanaInstruction,
  type SolanaTransactionRequest,
  solanaExplorerAddressUrl,
  solanaSignatureOutcome,
} from "@leaguefun/core";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createKeyPairFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  fetchAddressesForLookupTables,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  type Instruction,
  isSolanaError,
  pipe,
  type Signature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Transaction,
} from "@solana/kit";
import { env } from "../env";

/**
 * The one Solana transaction path (invariant 6): compile the API's
 * instructions into a v0 message, have a wallet sign it, and wait for the
 * cluster to confirm it. The Privy bridge and the local dev wallet differ only
 * in who signs.
 */

const rpc = createSolanaRpc(env.solanaRpcUrl);

function role(account: SolanaInstruction["accounts"][number]): AccountRole {
  if (account.is_signer) {
    return account.is_writable
      ? AccountRole.WRITABLE_SIGNER
      : AccountRole.READONLY_SIGNER;
  }
  return account.is_writable ? AccountRole.WRITABLE : AccountRole.READONLY;
}

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function toKitInstruction(instruction: SolanaInstruction): Instruction {
  return {
    programAddress: address(instruction.program),
    accounts: instruction.accounts.map((account) => ({
      address: address(account.pubkey),
      role: role(account),
    })),
    data: base64Bytes(instruction.data),
  };
}

export interface CompiledSolanaTransaction {
  transaction: Transaction;
  /** The block height after which the blockhash can no longer land. */
  lastValidBlockHeight: bigint;
}

/** The request as an unsigned v0 transaction on a fresh blockhash. */
export async function compileSolanaTransaction(
  request: SolanaTransactionRequest,
): Promise<CompiledSolanaTransaction> {
  const { value: latest } = await rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(request.from), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) =>
      appendTransactionMessageInstructions(
        request.instructions.map(toKitInstruction),
        m,
      ),
  );
  const tables = (request.lookupTables ?? []).map((table) => address(table));
  const compressed =
    tables.length > 0
      ? compressTransactionMessageUsingAddressLookupTables(
          message,
          await fetchAddressesForLookupTables(tables, rpc),
        )
      : message;
  return {
    transaction: compileTransaction(compressed),
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}

/** The wire bytes a wallet signs. */
export function transactionBytes(transaction: Transaction): Uint8Array {
  return new Uint8Array(getTransactionEncoder().encode(transaction));
}

export function signatureText(signature: Uint8Array): string {
  return getBase58Decoder().decode(signature);
}

const POLL_MS = 1_000;

/**
 * Resolves once the cluster confirms the signature without error. A missing
 * post-expiry status is ambiguous across load-balanced RPC nodes.
 */
export async function confirmSolanaSignature(
  signature: string,
  lastValidBlockHeight: bigint,
): Promise<void> {
  for (;;) {
    const height = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
    const { value } = await rpc
      .getSignatureStatuses([signature as Signature], {
        searchTransactionHistory: true,
      })
      .send();
    const status = value[0];
    switch (solanaSignatureOutcome(status, height, lastValidBlockHeight)) {
      case "confirmed":
        return;
      case "failed":
        throw new HostTxError(
          "reverted",
          `Transaction failed: ${JSON.stringify(status?.err, (_key, field) =>
            typeof field === "bigint" ? field.toString() : field,
          )}`,
          { nonRetryable: false },
        );
      case "unknown":
        throw new HostTxError(
          "timeout",
          "The signature is not visible after its blockhash expired. Check transaction history before sending again.",
          { nonRetryable: true },
        );
      case "pending":
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
}

/** Once an RPC returned a signature, only a proven on-chain failure is safe
 * to retry. A stale load-balanced status response must not trigger a second
 * money-moving transaction. */
export function afterSolanaBroadcastFailure(error: unknown): HostTxError {
  if (error instanceof HostTxError && error.kind === "reverted") return error;
  if (error instanceof HostTxError) {
    return new HostTxError(error.kind, error.message, { nonRetryable: true });
  }
  return new HostTxError(
    "unknown",
    error instanceof Error ? error.message : "Solana confirmation failed.",
    { nonRetryable: true },
  );
}

/** Sign with a local keypair, send, and confirm. Dev builds only. */
export async function sendWithSecretKey(
  request: SolanaTransactionRequest,
  secretKey: Uint8Array,
): Promise<string> {
  const compiled = await compileSolanaTransaction(request);
  const keyPair = await createKeyPairFromBytes(secretKey);
  const signed = await signTransaction([keyPair], compiled.transaction);
  const signature = getSignatureFromTransaction(signed);
  try {
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(signed), {
        encoding: "base64",
        preflightCommitment: "confirmed",
      })
      .send();
    await confirmSolanaSignature(signature, compiled.lastValidBlockHeight);
  } catch (error) {
    throw afterSolanaBroadcastFailure(error);
  }
  return signature;
}

/**
 * Send a transaction a wallet already signed, and confirm it.
 *
 * `unsentOnPreflightRefusal` is for bytes that only this app holds, such as a
 * brought wallet's signature. The RPC does not forward a transaction whose
 * simulation fails, so that refusal proves nothing left. Bytes a wallet may
 * also have sent stay may-have-sent.
 */
export async function sendSignedBytes(
  signed: Uint8Array,
  lastValidBlockHeight: bigint,
  options: { unsentOnPreflightRefusal?: boolean } = {},
): Promise<string> {
  const signature = getSignatureFromTransaction(
    getTransactionDecoder().decode(signed),
  );
  let binary = "";
  for (const byte of signed) binary += String.fromCharCode(byte);
  try {
    const returned = await rpc
      .sendTransaction(
        btoa(binary) as ReturnType<typeof getBase64EncodedWireTransaction>,
        {
          encoding: "base64",
          preflightCommitment: "confirmed",
        },
      )
      .send();
    if (returned !== signature) {
      throw new Error("Solana RPC returned a signature for different bytes.");
    }
    await confirmSolanaSignature(signature, lastValidBlockHeight);
  } catch (error) {
    throw afterSignedSendFailure(error, options);
  }
  return signature;
}

/**
 * Only the RPC's structured preflight error counts as unsent. Its text proves
 * nothing.
 */
export function afterSignedSendFailure(
  error: unknown,
  options: { unsentOnPreflightRefusal?: boolean },
): HostTxError {
  if (
    options.unsentOnPreflightRefusal &&
    isSolanaError(
      error,
      SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
    )
  ) {
    return new HostTxError(
      "reverted",
      "The network refused the transfer before sending it. Nothing was sent. Check the wallet's balance and try again.",
      { nonRetryable: false },
    );
  }
  return afterSolanaBroadcastFailure(error);
}

/**
 * Privy's name for the clusters it can send on and sponsor fees on. Any other
 * cluster, such as a local validator, is signed by Privy and sent by the app.
 */
const PRIVY_CLUSTERS: Record<string, "solana:mainnet" | "solana:devnet"> = {
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana:mainnet",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "solana:devnet",
};

export function privyCluster(
  chain: string,
): "solana:mainnet" | "solana:devnet" | null {
  return PRIVY_CLUSTERS[chain] ?? null;
}

/** This build's Solana cluster, for explorer links. Null on the local chain. */
const cluster = env.chain.solanaCluster;

/** The explorer page of a Solana address, on this build's cluster. */
export function solanaExplorerUrl(address: string): string | null {
  return cluster ? solanaExplorerAddressUrl(address, cluster) : null;
}
