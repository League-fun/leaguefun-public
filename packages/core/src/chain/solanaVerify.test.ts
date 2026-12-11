import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../repoRootForTests.ts";
import {
  associatedTokenAccount,
  base64ToBytes,
  type SolanaTransactionWire,
} from "./solana.ts";
import {
  TEST_PROGRAM,
  testBuyProInstruction,
  testClaimInstruction,
  testCreateAccountInstruction,
  testCreateLeagueInstruction,
  testJoinInstruction,
  testTransferInstruction,
} from "./solanaInstructionsForTests.ts";
import {
  SolanaTransactionRefused,
  verifySolanaBuyPro,
  verifySolanaClaim,
  verifySolanaCreate,
  verifySolanaDeposit,
  verifySolanaJoin,
  verifySolanaWithdraw,
} from "./solanaVerify.ts";

const CHAIN = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const TO = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ED25519 = {
  program: "Ed25519SigVerify111111111111111111111111111",
  accounts: [],
  data: "AAAA",
};

function wire(
  instructions: SolanaTransactionWire["instructions"],
): SolanaTransactionWire {
  return {
    encoding: "solana",
    chain: CHAIN,
    deployment_id: "lfd1_solana",
    from: WALLET,
    instructions,
  };
}

const JOIN = {
  chain: CHAIN,
  program: TEST_PROGRAM,
  mint: MINT,
  wallet: WALLET,
  amount: 5_000_000n,
};

async function joinWire(overrides: { amount?: bigint } = {}) {
  return wire([
    await testCreateAccountInstruction({
      payer: WALLET,
      owner: WALLET,
      mint: MINT,
    }),
    ED25519,
    await testJoinInstruction({
      wallet: WALLET,
      mint: MINT,
      amount: overrides.amount ?? 5_000_000n,
    }),
  ]);
}

describe("the program's instruction layouts", () => {
  // packages/solana's core-instruction-layouts test keeps this file equal to
  // the built IDL.
  const layouts = JSON.parse(
    readFileSync(
      join(
        repoRoot(import.meta.url),
        "fixtures/solana-instruction-layouts.json",
      ),
      "utf8",
    ),
  ) as Record<string, { discriminator: string; accounts: string[] }>;
  const named = (name: string) => layouts[name];
  const discriminatorOf = (data: string) =>
    [...base64ToBytes(data).slice(0, 8)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");

  it("puts join_league's checked accounts where the verifier reads them", async () => {
    const join = named("join_league");
    const names = join?.accounts ?? [];
    expect([names[1], names[4], names[6], names[8]]).toEqual([
      "payment_mint",
      "source",
      "wallet",
      "token_program",
    ]);
    const fixture = await testJoinInstruction({
      wallet: WALLET,
      mint: MINT,
      amount: 1n,
    });
    expect(discriminatorOf(fixture.data)).toBe(join?.discriminator);
  });

  it("puts buy_pro's checked accounts where the verifier reads them", async () => {
    const buy = named("buy_pro");
    const names = buy?.accounts ?? [];
    expect([names[1], names[2], names[4], names[5]]).toEqual([
      "payment_mint",
      "source",
      "buyer",
      "token_program",
    ]);
    const fixture = await testBuyProInstruction({
      wallet: WALLET,
      mint: MINT,
      amount: 1n,
    });
    expect(discriminatorOf(fixture.data)).toBe(buy?.discriminator);
  });

  it("puts create_league's checked accounts where the verifier reads them", () => {
    const create = named("create_league");
    const names = create?.accounts ?? [];
    expect([names[1], names[5], names[8]]).toEqual([
      "payment_mint",
      "creator",
      "token_program",
    ]);
    const fixture = testCreateLeagueInstruction({ wallet: WALLET, mint: MINT });
    expect(discriminatorOf(fixture.data)).toBe(create?.discriminator);
    expect(fixture.accounts).toHaveLength(names.length);
  });

  it("puts claim_settlement's checked accounts where the verifier reads them", async () => {
    const claim = named("claim_settlement");
    const names = claim?.accounts ?? [];
    expect([names[1], names[5], names[6], names[7]]).toEqual([
      "payment_mint",
      "account",
      "destination",
      "token_program",
    ]);
    const fixture = testClaimInstruction({
      wallet: WALLET,
      destination: await associatedTokenAccount(WALLET, MINT),
      mint: MINT,
      index: 0,
      amount: 1n,
    });
    expect(discriminatorOf(fixture.data)).toBe(claim?.discriminator);
    expect(fixture.accounts).toHaveLength(names.length);
  });
});

describe("verifySolanaJoin", () => {
  it("accepts the API's join for the entry fee from the wallet's account", async () => {
    await expect(verifySolanaJoin(await joinWire(), JOIN)).resolves.toBe(
      undefined,
    );
  });

  it("refuses a join that charges another amount", async () => {
    await expect(
      verifySolanaJoin(await joinWire({ amount: 50_000_000n }), JOIN),
    ).rejects.toBeInstanceOf(SolanaTransactionRefused);
  });

  it("refuses a program it does not expect, and a second program step", async () => {
    const base = await joinWire();
    const extra = {
      program: "11111111111111111111111111111111",
      accounts: [],
      data: "AgAAAA==",
    };
    await expect(
      verifySolanaJoin(wire([...base.instructions, extra]), JOIN),
    ).rejects.toThrow(/does not expect/);
    const join = base.instructions[2];
    if (!join) throw new Error("fixture");
    await expect(
      verifySolanaJoin(wire([...base.instructions, join]), JOIN),
    ).rejects.toThrow(/exactly one/);
  });

  it("refuses a join that pays from another account or is signed by another wallet", async () => {
    const base = await joinWire();
    const join = base.instructions[2];
    if (!join) throw new Error("fixture");
    const swapped = (index: number, pubkey: string) => ({
      ...join,
      accounts: join.accounts.map((account, i) =>
        i === index ? { ...account, pubkey } : account,
      ),
    });
    await expect(
      verifySolanaJoin(wire([swapped(4, TO)]), JOIN),
    ).rejects.toThrow(/another token account/);
    await expect(
      verifySolanaJoin(wire([swapped(6, TO)]), JOIN),
    ).rejects.toThrow(/not signed/);
    await expect(verifySolanaJoin({ ...base, from: TO }, JOIN)).rejects.toThrow(
      /another chain or wallet/,
    );
  });

  it("refuses a token account created for another owner", async () => {
    const base = await joinWire();
    const create = await testCreateAccountInstruction({
      payer: WALLET,
      owner: TO,
      mint: MINT,
    });
    await expect(
      verifySolanaJoin(wire([create, ...base.instructions.slice(1)]), JOIN),
    ).rejects.toThrow(/unexpected token account/);
  });

  it("accepts compute budget steps and refuses any other compute budget call", async () => {
    const base = await joinWire();
    const budget = (data: string) => ({
      program: "ComputeBudget111111111111111111111111111111",
      accounts: [],
      data,
    });
    await expect(
      verifySolanaJoin(wire([budget("AsDQAwA="), ...base.instructions]), JOIN),
    ).resolves.toBe(undefined);
    await expect(
      verifySolanaJoin(wire([budget("AQ=="), ...base.instructions]), JOIN),
    ).rejects.toThrow(/compute budget/);
  });
});

describe("verifySolanaBuyPro", () => {
  const BUY = { ...JOIN, amount: 10_000_000n };

  it("accepts buy_pro at the price and refuses another amount", async () => {
    const at = async (amount: bigint) =>
      wire([
        await testBuyProInstruction({ wallet: WALLET, mint: MINT, amount }),
      ]);
    await expect(verifySolanaBuyPro(await at(10_000_000n), BUY)).resolves.toBe(
      undefined,
    );
    await expect(
      verifySolanaBuyPro(await at(20_000_000n), BUY),
    ).rejects.toThrow(/PRO price/);
  });

  it("refuses a join sent as a PRO purchase", async () => {
    await expect(
      verifySolanaBuyPro(
        wire([
          await testJoinInstruction({
            wallet: WALLET,
            mint: MINT,
            amount: 10_000_000n,
          }),
        ]),
        BUY,
      ),
    ).rejects.toThrow(/not a PRO purchase/);
  });
});

describe("verifySolanaWithdraw", () => {
  const WITHDRAW = {
    chain: CHAIN,
    mint: MINT,
    decimals: 6,
    wallet: WALLET,
    to: TO,
    amount: 2_500_000n,
  };

  async function withdrawWire(
    overrides: { to?: string; amount?: bigint; decimals?: number } = {},
  ) {
    return wire([
      await testTransferInstruction({
        wallet: WALLET,
        to: overrides.to ?? TO,
        mint: MINT,
        amount: overrides.amount ?? 2_500_000n,
        ...(overrides.decimals === undefined
          ? {}
          : { decimals: overrides.decimals }),
      }),
    ]);
  }

  it("accepts the transfer to the recipient's account", async () => {
    await expect(
      verifySolanaWithdraw(await withdrawWire(), WITHDRAW),
    ).resolves.toBe(undefined);
  });

  it("refuses another recipient, amount, or decimals", async () => {
    await expect(
      verifySolanaWithdraw(
        await withdrawWire({ to: "11111111111111111111111111111111" }),
        WITHDRAW,
      ),
    ).rejects.toThrow(/another account/);
    await expect(
      verifySolanaWithdraw(await withdrawWire({ amount: 1n }), WITHDRAW),
    ).rejects.toThrow(/another amount/);
    await expect(
      verifySolanaWithdraw(await withdrawWire({ decimals: 9 }), WITHDRAW),
    ).rejects.toThrow(/another amount/);
  });

  it("refuses an account create, whose rent the sponsor would pay", async () => {
    const base = await withdrawWire();
    const create = await testCreateAccountInstruction({
      payer: WALLET,
      owner: TO,
      mint: MINT,
    });
    await expect(
      verifySolanaWithdraw(wire([create, ...base.instructions]), WITHDRAW),
    ).rejects.toThrow(/does not expect/);
  });

  it("refuses a second token instruction and a foreign program", async () => {
    const base = await withdrawWire();
    const transfer = base.instructions[0];
    if (!transfer) throw new Error("fixture");
    await expect(
      verifySolanaWithdraw(wire([...base.instructions, transfer]), WITHDRAW),
    ).rejects.toThrow(/exactly one transfer/);
    await expect(
      verifySolanaWithdraw(
        wire([{ ...transfer, program: TEST_PROGRAM }]),
        WITHDRAW,
      ),
    ).rejects.toThrow(/does not expect/);
  });
});

describe("verifySolanaDeposit", () => {
  // WALLET is the brought wallet that signs and pays; TO is the League.fun wallet.
  const DEPOSIT = {
    chain: CHAIN,
    mint: MINT,
    decimals: 6,
    wallet: WALLET,
    to: TO,
    amount: 2_500_000n,
  };

  async function transfer(overrides: { to?: string; amount?: bigint } = {}) {
    return testTransferInstruction({
      wallet: WALLET,
      to: overrides.to ?? TO,
      mint: MINT,
      amount: overrides.amount ?? 2_500_000n,
    });
  }

  async function create(overrides: { payer?: string; owner?: string } = {}) {
    return testCreateAccountInstruction({
      payer: overrides.payer ?? WALLET,
      owner: overrides.owner ?? TO,
      mint: MINT,
    });
  }

  it("accepts the transfer, with or without the League.fun account's create", async () => {
    await expect(
      verifySolanaDeposit(wire([await transfer()]), DEPOSIT),
    ).resolves.toEqual({ createsAccount: false });
    await expect(
      verifySolanaDeposit(wire([await create(), await transfer()]), DEPOSIT),
    ).resolves.toEqual({ createsAccount: true });
  });

  it("refuses another recipient or amount", async () => {
    await expect(
      verifySolanaDeposit(
        wire([await transfer({ to: "11111111111111111111111111111111" })]),
        DEPOSIT,
      ),
    ).rejects.toThrow(/another account/);
    await expect(
      verifySolanaDeposit(wire([await transfer({ amount: 1n })]), DEPOSIT),
    ).rejects.toThrow(/another amount/);
  });

  it("refuses a create for another owner, paid by another wallet, after the transfer, or twice", async () => {
    await expect(
      verifySolanaDeposit(
        wire([await create({ owner: WALLET }), await transfer()]),
        DEPOSIT,
      ),
    ).rejects.toThrow(/unexpected token account/);
    await expect(
      verifySolanaDeposit(
        wire([await create({ payer: TO }), await transfer()]),
        DEPOSIT,
      ),
    ).rejects.toThrow(/not signed by this wallet/);
    await expect(
      verifySolanaDeposit(wire([await transfer(), await create()]), DEPOSIT),
    ).rejects.toThrow(/unexpected token account/);
    await expect(
      verifySolanaDeposit(
        wire([await create(), await create(), await transfer()]),
        DEPOSIT,
      ),
    ).rejects.toThrow(/unexpected token account/);
  });

  it("refuses the plain create, which fails once the account exists", async () => {
    const plain = await create();
    await expect(
      verifySolanaDeposit(
        wire([{ ...plain, data: "AA==" }, await transfer()]),
        DEPOSIT,
      ),
    ).rejects.toThrow(/unexpected token account/);
    await expect(
      verifySolanaDeposit(
        wire([{ ...plain, data: "" }, await transfer()]),
        DEPOSIT,
      ),
    ).rejects.toThrow(/unexpected token account/);
  });

  it("refuses a compute budget, whose price the brought wallet would pay", async () => {
    // SetComputeUnitPrice (3) at 10^9 micro-lamports per unit.
    const price = new Uint8Array([3, 0, 0x50, 0xca, 0x3b, 0, 0, 0, 0]);
    const budget = {
      program: "ComputeBudget111111111111111111111111111111",
      accounts: [],
      data: btoa(String.fromCharCode(...price)),
    };
    await expect(
      verifySolanaDeposit(wire([budget, await transfer()]), DEPOSIT),
    ).rejects.toThrow(/does not expect/);
  });

  it("refuses a transaction from another wallet, or a foreign program", async () => {
    await expect(
      verifySolanaDeposit({ ...wire([await transfer()]), from: TO }, DEPOSIT),
    ).rejects.toThrow(/another chain or wallet/);
    const t = await transfer();
    await expect(
      verifySolanaDeposit(wire([{ ...t, program: TEST_PROGRAM }]), DEPOSIT),
    ).rejects.toThrow(/does not expect/);
  });
});

describe("verifySolanaCreate", () => {
  const CREATE = {
    chain: CHAIN,
    program: TEST_PROGRAM,
    mint: MINT,
    wallet: WALLET,
  };
  const createWire = () =>
    wire([
      ED25519,
      testCreateLeagueInstruction({ wallet: WALLET, mint: MINT }),
    ]);

  it("accepts the API's create signed by the wallet", async () => {
    await expect(verifySolanaCreate(createWire(), CREATE)).resolves.toBe(
      undefined,
    );
  });

  it("refuses an extra transfer from the wallet and a foreign program", async () => {
    const base = createWire();
    const transfer = await testTransferInstruction({
      wallet: WALLET,
      to: TO,
      mint: MINT,
      amount: 1n,
    });
    await expect(
      verifySolanaCreate(wire([...base.instructions, transfer]), CREATE),
    ).rejects.toThrow(/does not expect/);
    const create = base.instructions[1];
    if (!create) throw new Error("fixture");
    await expect(
      verifySolanaCreate(wire([ED25519, { ...create, program: TO }]), CREATE),
    ).rejects.toBeInstanceOf(SolanaTransactionRefused);
  });

  it("refuses a join sent as a create, and a create that names the wallet's token account", async () => {
    const join = await testJoinInstruction({
      wallet: WALLET,
      mint: MINT,
      amount: 1n,
    });
    await expect(verifySolanaCreate(wire([join]), CREATE)).rejects.toThrow(
      /not a league create/,
    );
    const create = testCreateLeagueInstruction({ wallet: WALLET, mint: MINT });
    const own = (await joinWire()).instructions[2]?.accounts[4]?.pubkey ?? "";
    const touched = {
      ...create,
      accounts: create.accounts.map((account, i) =>
        i === 4 ? { ...account, pubkey: own } : account,
      ),
    };
    await expect(verifySolanaCreate(wire([touched]), CREATE)).rejects.toThrow(
      /token account/,
    );
  });

  it("refuses a create signed by another wallet", async () => {
    const create = testCreateLeagueInstruction({ wallet: TO, mint: MINT });
    await expect(verifySolanaCreate(wire([create]), CREATE)).rejects.toThrow(
      /not signed/,
    );
  });
});

describe("verifySolanaClaim", () => {
  const CLAIM = {
    program: TEST_PROGRAM,
    mint: MINT,
    wallet: WALLET,
    leaves: [{ index: 3, amount: 4_000_000n }],
  };
  const claim = async (wallet = WALLET) =>
    testClaimInstruction({
      wallet,
      destination: await associatedTokenAccount(wallet, MINT),
      mint: MINT,
      index: 3,
      amount: 4_000_000n,
    });

  it("accepts the claim the API builds", async () => {
    // Anchor writes these vectors from the IDL and pkg/solanaprogram must
    // build the same bytes, so this pins the check to what the API sends.
    const vectors = JSON.parse(
      readFileSync(
        join(
          repoRoot(import.meta.url),
          "apps/api/pkg/solanaprogram/testdata/program-vectors.json",
        ),
        "utf8",
      ),
    ) as {
      deployment: { program: string; paymentMint: string };
      keys: { wallet: string };
      instructions: Record<
        string,
        {
          program: string;
          accounts: { key: string; signer: boolean; writable: boolean }[];
          dataHex: string;
        }
      >;
    };
    const vector = vectors.instructions.claimSettlement;
    if (!vector) throw new Error("no claimSettlement vector");
    const apiClaim = {
      program: vector.program,
      accounts: vector.accounts.map((account) => ({
        pubkey: account.key,
        is_signer: account.signer,
        is_writable: account.writable,
      })),
      data: Buffer.from(vector.dataHex, "hex").toString("base64"),
    };
    await expect(
      verifySolanaClaim([apiClaim], {
        program: vectors.deployment.program,
        mint: vectors.deployment.paymentMint,
        wallet: vectors.keys.wallet,
        leaves: [{ index: 8195, amount: 4_000_000n }],
      }),
    ).resolves.toBe(undefined);
  });

  it("accepts a claim that pays the leaf to the wallet's account", async () => {
    await expect(verifySolanaClaim([await claim()], CLAIM)).resolves.toBe(
      undefined,
    );
  });

  it("refuses a transfer, a foreign program, or another amount", async () => {
    const transfer = await testTransferInstruction({
      wallet: WALLET,
      to: TO,
      mint: MINT,
      amount: 4_000_000n,
    });
    await expect(verifySolanaClaim([transfer], CLAIM)).rejects.toThrow(
      /not a prize claim/,
    );
    await expect(
      verifySolanaClaim([{ ...(await claim()), program: TO }], CLAIM),
    ).rejects.toThrow(/not a prize claim/);
    await expect(
      verifySolanaClaim([await claim()], {
        ...CLAIM,
        leaves: [{ index: 3, amount: 1n }],
      }),
    ).rejects.toThrow(/another amount/);
    await expect(
      verifySolanaClaim([await claim(), transfer], CLAIM),
    ).rejects.toThrow(/does not match/);
  });

  it("refuses a claim to another wallet, or one that asks for a signer", async () => {
    await expect(verifySolanaClaim([await claim(TO)], CLAIM)).rejects.toThrow(
      /another account/,
    );
    const signed = await claim();
    signed.accounts[3] = { pubkey: WALLET, is_signer: true, is_writable: true };
    await expect(verifySolanaClaim([signed], CLAIM)).rejects.toThrow(
      /signature/,
    );
  });
});
