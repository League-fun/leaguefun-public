import {
  AccountRole,
  type Address,
  address,
  createNoopSigner,
  type Instruction,
  isSome,
  lamports,
  type TransactionSigner,
} from "@solana/kit";
import {
  type Commitment,
  type ConfirmOptions,
  type Connection,
  Keypair,
  PublicKey,
  type Signer,
  SystemProgram,
  sendAndConfirmTransaction,
  Transaction,
  TransactionInstruction,
  type TransactionSignature,
} from "@solana/web3.js";
import {
  AccountState,
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  decodeMint,
  decodeToken,
  getCreateAssociatedTokenIdempotentInstruction,
  getCreateAssociatedTokenInstruction,
  getFreezeAccountInstruction,
  getInitializeAccount3Instruction,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  getThawAccountInstruction,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";

export const TOKEN_PROGRAM_ID = new PublicKey(TOKEN_PROGRAM_ADDRESS);
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
);

export interface Mint {
  address: PublicKey;
  mintAuthority: PublicKey | null;
  supply: bigint;
  decimals: number;
  isInitialized: boolean;
  freezeAuthority: PublicKey | null;
}

export interface Account {
  address: PublicKey;
  mint: PublicKey;
  owner: PublicKey;
  amount: bigint;
  delegate: PublicKey | null;
  delegatedAmount: bigint;
  isInitialized: boolean;
  isFrozen: boolean;
  isNative: boolean;
  rentExemptReserve: bigint | null;
  closeAuthority: PublicKey | null;
}

function requireClassicTokenProgram(programId: PublicKey): void {
  if (!programId.equals(TOKEN_PROGRAM_ID)) {
    throw new Error("only the classic SPL Token program is supported");
  }
}

function requireAssociatedTokenProgram(programId: PublicKey): void {
  if (!programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
    throw new Error("only the canonical associated-token program is supported");
  }
}

function asAddress(publicKey: PublicKey): Address {
  return address(publicKey.toBase58());
}

function asNoopSigner(publicKey: PublicKey): TransactionSigner {
  return createNoopSigner(asAddress(publicKey));
}

function isSigner(value: Signer | PublicKey): value is Signer {
  return "secretKey" in value;
}

function signerPublicKey(value: Signer | PublicKey): PublicKey {
  return value instanceof PublicKey ? value : value.publicKey;
}

function tokenAmount(value: number | bigint): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError("token amount number must be a safe integer");
  }
  return BigInt(value);
}

function uniqueSigners(signers: Signer[]): Signer[] {
  const unique = new Map<string, Signer>();
  for (const signer of signers) {
    unique.set(signer.publicKey.toBase58(), signer);
  }
  return [...unique.values()];
}

function modernAuthority(authority: Signer | PublicKey): TransactionSigner {
  return asNoopSigner(signerPublicKey(authority));
}

function requireNoMultiSigners(
  multiSigners: readonly (Signer | PublicKey)[],
): void {
  if (multiSigners.length > 0) {
    throw new Error(
      "multisig token authorities are unsupported by this adapter",
    );
  }
}

/**
 * Losslessly converts a modern kit instruction into the existing web3.js
 * transaction representation. Address lookup accounts are deliberately
 * rejected: the token builders used by this adapter only emit direct metas.
 */
export function toWeb3Instruction(
  instruction: Instruction,
): TransactionInstruction {
  const keys = (instruction.accounts ?? []).map((accountMeta) => {
    if ("lookupTableAddress" in accountMeta) {
      throw new Error(
        "lookup-table account metas are unsupported by this adapter",
      );
    }
    let isSigner: boolean;
    let isWritable: boolean;
    switch (accountMeta.role) {
      case AccountRole.READONLY:
        isSigner = false;
        isWritable = false;
        break;
      case AccountRole.WRITABLE:
        isSigner = false;
        isWritable = true;
        break;
      case AccountRole.READONLY_SIGNER:
        isSigner = true;
        isWritable = false;
        break;
      case AccountRole.WRITABLE_SIGNER:
        isSigner = true;
        isWritable = true;
        break;
      default:
        throw new Error(
          `unsupported account role: ${String((accountMeta as { role: unknown }).role)}`,
        );
    }
    return {
      pubkey: new PublicKey(accountMeta.address),
      isSigner,
      isWritable,
    };
  });

  return new TransactionInstruction({
    programId: new PublicKey(instruction.programAddress),
    keys,
    data: Buffer.from(instruction.data ?? []),
  });
}

async function sendInstructions(
  connection: Connection,
  payer: Signer,
  instructions: TransactionInstruction[],
  signers: Signer[],
  confirmOptions?: ConfirmOptions,
): Promise<TransactionSignature> {
  const transaction = new Transaction().add(...instructions);
  return sendAndConfirmTransaction(
    connection,
    transaction,
    uniqueSigners([payer, ...signers]),
    confirmOptions,
  );
}

export async function createMint(
  connection: Connection,
  payer: Signer,
  mintAuthority: PublicKey,
  freezeAuthority: PublicKey | null,
  decimals: number,
  keypair = Keypair.generate(),
  confirmOptions?: ConfirmOptions,
  programId = TOKEN_PROGRAM_ID,
): Promise<PublicKey> {
  requireClassicTokenProgram(programId);
  const space = getMintSize();
  const rent = await connection.getMinimumBalanceForRentExemption(space);
  const initialize = getInitializeMint2Instruction(
    {
      mint: asAddress(keypair.publicKey),
      decimals,
      mintAuthority: asAddress(mintAuthority),
      freezeAuthority:
        freezeAuthority === null ? null : asAddress(freezeAuthority),
    },
    { programAddress: asAddress(programId) },
  );
  await sendInstructions(
    connection,
    payer,
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: keypair.publicKey,
        lamports: rent,
        space,
        programId,
      }),
      toWeb3Instruction(initialize),
    ],
    [keypair],
    confirmOptions,
  );
  return keypair.publicKey;
}

export async function createAccount(
  connection: Connection,
  payer: Signer,
  mint: PublicKey,
  owner: PublicKey,
  keypair = Keypair.generate(),
  confirmOptions?: ConfirmOptions,
  programId = TOKEN_PROGRAM_ID,
): Promise<PublicKey> {
  requireClassicTokenProgram(programId);
  const space = getTokenSize();
  const rent = await connection.getMinimumBalanceForRentExemption(space);
  const initialize = getInitializeAccount3Instruction(
    {
      account: asAddress(keypair.publicKey),
      mint: asAddress(mint),
      owner: asAddress(owner),
    },
    { programAddress: asAddress(programId) },
  );
  await sendInstructions(
    connection,
    payer,
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: keypair.publicKey,
        lamports: rent,
        space,
        programId,
      }),
      toWeb3Instruction(initialize),
    ],
    [keypair],
    confirmOptions,
  );
  return keypair.publicKey;
}

export function getAssociatedTokenAddressSync(
  mint: PublicKey,
  owner: PublicKey,
  allowOwnerOffCurve = false,
  programId = TOKEN_PROGRAM_ID,
  associatedTokenProgramId = ASSOCIATED_TOKEN_PROGRAM_ID,
): PublicKey {
  requireClassicTokenProgram(programId);
  requireAssociatedTokenProgram(associatedTokenProgramId);
  if (!allowOwnerOffCurve && !PublicKey.isOnCurve(owner.toBytes())) {
    throw new Error("associated token owner is off curve");
  }
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), programId.toBuffer(), mint.toBuffer()],
    associatedTokenProgramId,
  )[0];
}

function associatedTokenInstruction(
  payer: Signer,
  mint: PublicKey,
  owner: PublicKey,
  ata: PublicKey,
  programId: PublicKey,
  associatedTokenProgramId: PublicKey,
  idempotent: boolean,
): TransactionInstruction {
  const input = {
    payer: asNoopSigner(payer.publicKey),
    ata: asAddress(ata),
    owner: asAddress(owner),
    mint: asAddress(mint),
    tokenProgram: asAddress(programId),
  };
  const config = { programAddress: asAddress(associatedTokenProgramId) };
  return toWeb3Instruction(
    idempotent
      ? getCreateAssociatedTokenIdempotentInstruction(input, config)
      : getCreateAssociatedTokenInstruction(input, config),
  );
}

export async function createAssociatedTokenAccount(
  connection: Connection,
  payer: Signer,
  mint: PublicKey,
  owner: PublicKey,
  confirmOptions?: ConfirmOptions,
  programId = TOKEN_PROGRAM_ID,
  associatedTokenProgramId = ASSOCIATED_TOKEN_PROGRAM_ID,
  allowOwnerOffCurve = false,
): Promise<PublicKey> {
  requireClassicTokenProgram(programId);
  requireAssociatedTokenProgram(associatedTokenProgramId);
  const ata = getAssociatedTokenAddressSync(
    mint,
    owner,
    allowOwnerOffCurve,
    programId,
    associatedTokenProgramId,
  );
  await sendInstructions(
    connection,
    payer,
    [
      associatedTokenInstruction(
        payer,
        mint,
        owner,
        ata,
        programId,
        associatedTokenProgramId,
        false,
      ),
    ],
    [],
    confirmOptions,
  );
  return ata;
}

export async function getOrCreateAssociatedTokenAccount(
  connection: Connection,
  payer: Signer,
  mint: PublicKey,
  owner: PublicKey,
  allowOwnerOffCurve = false,
  commitment?: Commitment,
  confirmOptions?: ConfirmOptions,
  programId = TOKEN_PROGRAM_ID,
  associatedTokenProgramId = ASSOCIATED_TOKEN_PROGRAM_ID,
): Promise<Account> {
  requireClassicTokenProgram(programId);
  requireAssociatedTokenProgram(associatedTokenProgramId);
  const ata = getAssociatedTokenAddressSync(
    mint,
    owner,
    allowOwnerOffCurve,
    programId,
    associatedTokenProgramId,
  );
  if ((await connection.getAccountInfo(ata, commitment)) === null) {
    await sendInstructions(
      connection,
      payer,
      [
        associatedTokenInstruction(
          payer,
          mint,
          owner,
          ata,
          programId,
          associatedTokenProgramId,
          true,
        ),
      ],
      [],
      confirmOptions,
    );
  }
  const account = await getAccount(connection, ata, commitment, programId);
  if (!account.mint.equals(mint) || !account.owner.equals(owner)) {
    throw new Error("associated token account does not match mint and owner");
  }
  return account;
}

function encodedAccount(
  accountAddress: PublicKey,
  info: Awaited<ReturnType<Connection["getAccountInfo"]>>,
) {
  if (info === null) {
    throw new Error(`account ${accountAddress.toBase58()} does not exist`);
  }
  if (!info.owner.equals(TOKEN_PROGRAM_ID)) {
    throw new Error(
      `account ${accountAddress.toBase58()} is not owned by SPL Token`,
    );
  }
  if (info.executable) {
    throw new Error(
      `SPL Token account ${accountAddress.toBase58()} is executable`,
    );
  }
  return {
    address: asAddress(accountAddress),
    data: new Uint8Array(info.data),
    executable: info.executable,
    lamports: lamports(BigInt(info.lamports)),
    programAddress: asAddress(info.owner),
    space: BigInt(info.data.length),
  };
}

export async function getMint(
  connection: Connection,
  mintAddress: PublicKey,
  commitment?: Commitment,
  programId = TOKEN_PROGRAM_ID,
): Promise<Mint> {
  requireClassicTokenProgram(programId);
  const info = await connection.getAccountInfo(mintAddress, commitment);
  if (info !== null && info.data.length !== getMintSize()) {
    throw new Error("invalid classic SPL Token mint account size");
  }
  const decoded = decodeMint(encodedAccount(mintAddress, info));
  if (!decoded.data.isInitialized) {
    throw new Error("SPL Token mint is uninitialized");
  }
  return {
    address: mintAddress,
    mintAuthority: isSome(decoded.data.mintAuthority)
      ? new PublicKey(decoded.data.mintAuthority.value)
      : null,
    supply: decoded.data.supply,
    decimals: decoded.data.decimals,
    isInitialized: true,
    freezeAuthority: isSome(decoded.data.freezeAuthority)
      ? new PublicKey(decoded.data.freezeAuthority.value)
      : null,
  };
}

export async function getAccount(
  connection: Connection,
  accountAddress: PublicKey,
  commitment?: Commitment,
  programId = TOKEN_PROGRAM_ID,
): Promise<Account> {
  requireClassicTokenProgram(programId);
  const info = await connection.getAccountInfo(accountAddress, commitment);
  if (info !== null && info.data.length !== getTokenSize()) {
    throw new Error("invalid classic SPL Token account size");
  }
  const decoded = decodeToken(encodedAccount(accountAddress, info));
  if (decoded.data.state === AccountState.Uninitialized) {
    throw new Error("SPL Token account is uninitialized");
  }
  if (
    decoded.data.state !== AccountState.Initialized &&
    decoded.data.state !== AccountState.Frozen
  ) {
    throw new Error("SPL Token account has an invalid state");
  }
  const nativeReserve = isSome(decoded.data.isNative)
    ? decoded.data.isNative.value
    : null;
  return {
    address: accountAddress,
    mint: new PublicKey(decoded.data.mint),
    owner: new PublicKey(decoded.data.owner),
    amount: decoded.data.amount,
    delegate: isSome(decoded.data.delegate)
      ? new PublicKey(decoded.data.delegate.value)
      : null,
    delegatedAmount: decoded.data.delegatedAmount,
    isInitialized: true,
    isFrozen: decoded.data.state === AccountState.Frozen,
    isNative: nativeReserve !== null,
    rentExemptReserve: nativeReserve,
    closeAuthority: isSome(decoded.data.closeAuthority)
      ? new PublicKey(decoded.data.closeAuthority.value)
      : null,
  };
}

export function createMintToInstruction(
  mint: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: number | bigint,
  multiSigners: (Signer | PublicKey)[] = [],
  programId = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  requireClassicTokenProgram(programId);
  requireNoMultiSigners(multiSigners);
  return toWeb3Instruction(
    getMintToInstruction(
      {
        mint: asAddress(mint),
        token: asAddress(destination),
        mintAuthority: modernAuthority(authority),
        amount: tokenAmount(amount),
      },
      { programAddress: asAddress(programId) },
    ),
  );
}

export function createFreezeAccountInstruction(
  account: PublicKey,
  mint: PublicKey,
  authority: PublicKey,
  multiSigners: (Signer | PublicKey)[] = [],
  programId = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  requireClassicTokenProgram(programId);
  requireNoMultiSigners(multiSigners);
  return toWeb3Instruction(
    getFreezeAccountInstruction(
      {
        account: asAddress(account),
        mint: asAddress(mint),
        owner: modernAuthority(authority),
      },
      { programAddress: asAddress(programId) },
    ),
  );
}

export function createThawAccountInstruction(
  account: PublicKey,
  mint: PublicKey,
  authority: PublicKey,
  multiSigners: (Signer | PublicKey)[] = [],
  programId = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  requireClassicTokenProgram(programId);
  requireNoMultiSigners(multiSigners);
  return toWeb3Instruction(
    getThawAccountInstruction(
      {
        account: asAddress(account),
        mint: asAddress(mint),
        owner: modernAuthority(authority),
      },
      { programAddress: asAddress(programId) },
    ),
  );
}

export async function mintTo(
  connection: Connection,
  payer: Signer,
  mint: PublicKey,
  destination: PublicKey,
  authority: Signer | PublicKey,
  amount: number | bigint,
  multiSigners: Signer[] = [],
  confirmOptions?: ConfirmOptions,
  programId = TOKEN_PROGRAM_ID,
): Promise<TransactionSignature> {
  requireClassicTokenProgram(programId);
  requireNoMultiSigners(multiSigners);
  const instruction = toWeb3Instruction(
    getMintToInstruction(
      {
        mint: asAddress(mint),
        token: asAddress(destination),
        mintAuthority: modernAuthority(authority),
        amount: tokenAmount(amount),
      },
      { programAddress: asAddress(programId) },
    ),
  );
  return sendInstructions(
    connection,
    payer,
    [instruction],
    [...(isSigner(authority) ? [authority] : []), ...multiSigners],
    confirmOptions,
  );
}
