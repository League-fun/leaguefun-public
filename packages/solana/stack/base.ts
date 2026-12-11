import { readFileSync } from "node:fs";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  type Hex,
  http,
  parseAbi,
} from "viem";
import {
  generatePrivateKey,
  type PrivateKeyAccount,
  privateKeyToAccount,
} from "viem/accounts";
import { foundry } from "viem/chains";
import { env, paths } from "./harness.ts";

// The local EVM chain (anvil, 31337) and the Gateway dev/entrypoints/deploy.sh
// deployed. Anvil account #0 is the deployer, the backend signer and the
// Gateway admin; its key is anvil's public test key.

const deployment = JSON.parse(readFileSync(paths.evmDeployment, "utf8")) as {
  gateway: Address;
  usdc: Address;
};
const gateway = deployment.gateway;
const usdc = deployment.usdc;
export const admin = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);

const transport = http(env.evmRpc, { timeout: 15_000, retryCount: 0 });
export const reader = createPublicClient({ chain: foundry, transport });

const tokenAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function mint(address to, uint256 amount)",
]);

const voucherV2 =
  "(address caller, uint256 leagueId, bytes4 functionSelector, uint256 nonce, uint256 deadline, uint256 expectedValue, uint256 initialPrizepool, address referrer, uint256 referralBps, uint64 settlementEligibleAt, bytes signature)";

const gatewayAbi = parseAbi([
  `function applyLeagueV2(uint256 leagueId, ${voucherV2} voucher)`,
  "function claimSettlements((uint256 leagueId, uint256 index, address account, uint256 amount, bytes32[] proof)[] claims)",
  "function claimReferral()",
  "function referralClaimable(address referrer) view returns (uint256)",
  "function buyPRO(uint256 amount)",
  "function cancelLeague(uint256 leagueId)",
]);

/** The JSON shape of gateway.SignedVoucherV2 in an API response. */
export type VoucherV2 = {
  caller: string;
  leagueId: string;
  functionSelector: string;
  nonce: string;
  deadline: number;
  expectedValue: string;
  initialPrizepool: string;
  referrer: string;
  referralBps: string;
  settlementEligibleAt: string;
  signature: string;
};

export function newWallet(): PrivateKeyAccount {
  return privateKeyToAccount(generatePrivateKey());
}

async function send(
  account: PrivateKeyAccount,
  to: Address,
  abi: typeof tokenAbi | typeof gatewayAbi,
  functionName: string,
  args: readonly unknown[],
): Promise<Hex> {
  const wallet = createWalletClient({ account, chain: foundry, transport });
  const { request } = await reader.simulateContract({
    account,
    address: to,
    abi,
    functionName,
    args,
  } as never);
  let hash: Hex | undefined;
  // Account #0 is also the backend signer, so its nonce can move between the
  // read and the send.
  for (let attempt = 0; hash === undefined; attempt += 1) {
    try {
      hash = await wallet.writeContract(request as never);
    } catch (error) {
      if (attempt >= 4 || !/nonce/i.test(String(error))) throw error;
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  const receipt = await reader.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`${functionName} reverted in ${hash}`);
  }
  return hash;
}

// The mock token mints to anyone, so a wallet funds itself and never races the
// backend signer for account #0's nonce.
export async function fund(
  account: PrivateKeyAccount,
  atomicUsdc: bigint,
): Promise<void> {
  await reader.request({
    method: "anvil_setBalance" as never,
    params: [account.address, "0x3635c9adc5dea00000"] as never,
  });
  await send(account, usdc, tokenAbi, "mint", [account.address, atomicUsdc]);
}

export async function balance(wallet: Address): Promise<bigint> {
  return reader.readContract({
    address: usdc,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: [wallet],
  });
}

async function approve(
  account: PrivateKeyAccount,
  amount: bigint,
): Promise<void> {
  await send(account, usdc, tokenAbi, "approve", [gateway, amount]);
}

export async function applyLeagueV2(
  account: PrivateKeyAccount,
  voucher: VoucherV2,
): Promise<void> {
  const amount = BigInt(voucher.expectedValue);
  if (amount > 0n) await approve(account, amount);
  await send(account, gateway, gatewayAbi, "applyLeagueV2", [
    BigInt(voucher.leagueId),
    {
      caller: voucher.caller as Address,
      leagueId: BigInt(voucher.leagueId),
      functionSelector: voucher.functionSelector as Hex,
      nonce: BigInt(voucher.nonce),
      deadline: BigInt(voucher.deadline),
      expectedValue: amount,
      initialPrizepool: BigInt(voucher.initialPrizepool),
      referrer: voucher.referrer as Address,
      referralBps: BigInt(voucher.referralBps),
      settlementEligibleAt: BigInt(voucher.settlementEligibleAt),
      signature: voucher.signature as Hex,
    },
  ]);
}

/** One leaf of a published list, as GET /users/self/claims lists it. */
export type ClaimLeaf = {
  contract_league_id?: string;
  index: number;
  amount: string;
  proof: string[];
};

/** Pays every leaf to the wallet in one Gateway.claimSettlements. */
export async function claimSettlements(
  account: PrivateKeyAccount,
  leaves: ClaimLeaf[],
): Promise<void> {
  await send(account, gateway, gatewayAbi, "claimSettlements", [
    leaves.map((leaf) => ({
      leagueId: BigInt(leaf.contract_league_id ?? "0"),
      index: BigInt(leaf.index),
      account: account.address,
      amount: BigInt(leaf.amount),
      proof: leaf.proof as Hex[],
    })),
  ]);
}

export async function referralClaimable(wallet: Address): Promise<bigint> {
  return reader.readContract({
    address: gateway,
    abi: gatewayAbi,
    functionName: "referralClaimable",
    args: [wallet],
  });
}

export async function claimReferral(account: PrivateKeyAccount): Promise<void> {
  await send(account, gateway, gatewayAbi, "claimReferral", []);
}

export async function buyPro(
  account: PrivateKeyAccount,
  price: bigint,
): Promise<void> {
  await approve(account, price);
  await send(account, gateway, gatewayAbi, "buyPRO", [price]);
}

/** The Gateway admin cancels, as the Safe does in production (issue #263). */
export async function cancelLeague(leagueId: bigint): Promise<void> {
  await send(admin, gateway, gatewayAbi, "cancelLeague", [leagueId]);
}
