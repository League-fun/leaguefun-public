/**
 * chain.ts
 * --------
 * Drives real on-chain transactions against the local anvil testchain
 * (dev/up.sh; standard dev mnemonic, chain 31337).
 *
 * Uses raw JSON-RPC fetch calls and a provider-less ethers.Wallet for signing.
 * This avoids the timer leaks that ethers.JsonRpcProvider introduces by not
 * creating any background polling state.
 */

import { ethers } from "ethers";

import * as env from "./env.ts";

// ─── Config (sourced from env.ts — deployments/local.json + overrides) ───────

const HARDHAT_RPC_URL = env.RPC_URL;
export const GATEWAY_ADDRESS = env.GATEWAY_ADDRESS;
export const TOKEN_ADDRESS = env.TOKEN_ADDRESS;

// ─── Raw JSON-RPC helpers (no timers, no background state) ───────────────────

async function rpc(method: string, params: unknown[]): Promise<unknown> {
	const resp = await fetch(HARDHAT_RPC_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const json = await resp.json() as { result?: unknown; error?: { message: string } };
	if (json.error) throw new Error(`RPC ${method}: ${json.error.message}`);
	return json.result;
}

async function getTransactionCount(address: string): Promise<bigint> {
	return BigInt(await rpc("eth_getTransactionCount", [address, "latest"]) as string);
}

/**
  * Dev-chain-only: guarantee `address` holds at least `minEth` ETH, topping it
  * up via anvil_setBalance when below. anvil only pre-funds accounts #0-#9, and
  * global_leaderboard_test.ts uses #10 as its dedicated ETH-only wallet.
 */
export async function ensureEthBalance(address: string, minEth = 100n): Promise<void> {
	const balance = BigInt(await rpc("eth_getBalance", [address, "latest"]) as string);
	const min = minEth * 10n ** 18n;
	if (balance >= min) return;
		const target = 1000n * 10n ** 18n; // 1000 ETH
	await rpc("anvil_setBalance", [address, "0x" + target.toString(16)]);
}

async function getChainId(): Promise<bigint> {
	return BigInt(await rpc("eth_chainId", []) as string);
}

async function estimateGas(from: string, to: string, data: string): Promise<bigint> {
	return BigInt(await rpc("eth_estimateGas", [{ from, to, data }]) as string);
}

async function sendRawTransaction(signedTx: string): Promise<string> {
	return await rpc("eth_sendRawTransaction", [signedTx]) as string;
}

/**
  * Wait for the tx to be mined and verify it did not revert.
  *
  * anvil's RPC can return before the automined block's state is visible to
  * subsequent calls (an immediate eth_call reads PRE-tx state), and a reverting
  * tx is accepted silently with a status-0 receipt. Polling the receipt is what
  * gives every test the "sendTx returned ⇒ effects visible and successful"
  * contract.
 */
async function waitMined(txHash: string): Promise<void> {
	const deadline = Date.now() + 15_000;
	for (;;) {
		const receipt = await rpc("eth_getTransactionReceipt", [txHash]) as { status?: string } | null;
		if (receipt !== null) {
			if (BigInt(receipt.status ?? "0x1") !== 1n) {
				throw new Error(`tx ${txHash} reverted (receipt status 0)`);
			}
			return;
		}
		if (Date.now() > deadline) throw new Error(`tx ${txHash} not mined within 15s`);
		await new Promise((r) => setTimeout(r, 25));
	}
}

/**
  * Sign and broadcast a transaction using a provider-less Wallet.
  *
  * Retries on nonce-collision errors, which occur when multiple test files share
  * the same wallet under --parallel execution: a concurrent sender may have
  * advanced the nonce between our eth_getTransactionCount call and our
  * eth_sendRawTransaction. Re-fetching the nonce and retrying recovers without
  * failing the test.
  *
  * Only 11 accounts (#0-#10) are ETH-funded, and every one is already allocated
  * across the test files, so some files unavoidably share a wallet (e.g.
  * leagues_test.ts, private_leagues_test.ts and lookup_by_code_test.ts all drive
  * createLeague from #0). With dozens of concurrent createLeague txs on one
  * wallet, a tight 3-attempt loop exhausts its retries because every attempt
  * re-reads the same contended nonce in lockstep; a higher attempt ceiling plus
  * a small randomised backoff desynchronises contending senders so each
  * eventually lands a unique nonce.
 */
const NONCE_COLLISION_FRAGMENTS = [
		"Nonce too low",
	"nonce too low",
	"nonce has already been used",
	"already known",          // tx with this nonce already in the pool
	"replacement transaction underpriced",
];

function isNonceCollision(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const msg = err.message;
	return NONCE_COLLISION_FRAGMENTS.some((f) => msg.includes(f));
}

async function sendTx(wallet: ethers.Wallet, to: string, data: string): Promise<void> {
	const [gasLimit, chainId] = await Promise.all([
		estimateGas(wallet.address, to, data),
		getChainId(),
	]);

	const maxAttempts = 12;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		// Always re-fetch the nonce on each attempt so we use the latest committed
		// value (a concurrent sender may have consumed the nonce we saw last time).
		const nonce = await getTransactionCount(wallet.address);

		const signed = await wallet.signTransaction({
			to,
			data,
			nonce:      Number(nonce),
			chainId,
			gasLimit: gasLimit + 50_000n,
			type: 2,
			maxFeePerGas: ethers.parseUnits("10", "gwei"),
			maxPriorityFeePerGas: ethers.parseUnits("1", "gwei"),
		});

		try {
			const txHash = await sendRawTransaction(signed);
			await waitMined(txHash);
			return; // success — mined, state visible, did not revert
		} catch (err) {
			if (isNonceCollision(err) && attempt < maxAttempts - 1) {
				// Another parallel sender consumed our nonce. Back off a randomised
				// few ms so contending senders desynchronise before re-reading the
				// nonce, then retry with the fresh committed value.
				await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 40)));
				continue;
			}
			throw err;
		}
	}
}

// ─── Minimal ABIs ────────────────────────────────────────────────────────────

const VOUCHER_V2_COMPONENTS = [
	{ "internalType": "address",  "name": "caller",                  "type": "address" },
	{ "internalType": "uint256",  "name": "leagueId",                "type": "uint256" },
	{ "internalType": "bytes4",   "name": "functionSelector",        "type": "bytes4"  },
	{ "internalType": "uint256",  "name": "nonce",                   "type": "uint256" },
	{ "internalType": "uint256",  "name": "deadline",                "type": "uint256" },
	{ "internalType": "uint256",  "name": "expectedValue",           "type": "uint256" },
	{ "internalType": "uint256",  "name": "initialPrizepool",        "type": "uint256" },
	{ "internalType": "address",  "name": "referrer",                "type": "address" },
	{ "internalType": "uint256",  "name": "referralBps",             "type": "uint256" },
	{ "internalType": "uint64",   "name": "settlementEligibleAt",    "type": "uint64"  },
	{ "internalType": "bytes",    "name": "signature",               "type": "bytes"   },
] as const;

export const GATEWAY_ABI = [
	{
		"inputs": [{ "components": [
			{ "internalType": "address",  "name": "caller",           "type": "address"  },
			{ "internalType": "uint256",  "name": "leagueId",         "type": "uint256"  },
			{ "internalType": "bytes4",   "name": "functionSelector", "type": "bytes4"   },
			{ "internalType": "uint256",  "name": "nonce",            "type": "uint256"  },
			{ "internalType": "uint256",  "name": "deadline",         "type": "uint256"  },
			{ "internalType": "uint256",  "name": "expectedValue",    "type": "uint256"  },
			{ "internalType": "uint256",  "name": "initialPrizepool", "type": "uint256"  },
			{ "internalType": "address",  "name": "referrer",         "type": "address"  },
			{ "internalType": "uint256",  "name": "referralBps",      "type": "uint256"  },
			{ "internalType": "bytes",    "name": "signature",        "type": "bytes"    }
		], "internalType": "struct IGateway.Voucher", "name": "voucher", "type": "tuple" }],
		"name": "createLeague",
		"outputs": [{ "internalType": "uint256", "name": "", "type": "uint256" }],
		"stateMutability": "nonpayable", "type": "function"
	},
	{
		"inputs": [
			{ "internalType": "uint256", "name": "leagueId", "type": "uint256" },
			{ "components": [
				{ "internalType": "address",  "name": "caller",           "type": "address"  },
				{ "internalType": "uint256",  "name": "leagueId",         "type": "uint256"  },
				{ "internalType": "bytes4",   "name": "functionSelector", "type": "bytes4"   },
				{ "internalType": "uint256",  "name": "nonce",            "type": "uint256"  },
				{ "internalType": "uint256",  "name": "deadline",         "type": "uint256"  },
				{ "internalType": "uint256",  "name": "expectedValue",    "type": "uint256"  },
				{ "internalType": "uint256",  "name": "initialPrizepool", "type": "uint256"  },
				{ "internalType": "address",  "name": "referrer",         "type": "address"  },
				{ "internalType": "uint256",  "name": "referralBps",      "type": "uint256"  },
				{ "internalType": "bytes",    "name": "signature",        "type": "bytes"    }
			], "internalType": "struct IGateway.Voucher", "name": "voucher", "type": "tuple" }
		],
		"name": "applyLeague", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	},
	// Merkle leagues, which every new league is: the same calls with the V2 voucher.
	{
		"inputs": [{ "components": VOUCHER_V2_COMPONENTS, "internalType": "struct IGateway.VoucherV2", "name": "voucher", "type": "tuple" }],
		"name": "createLeagueV2",
		"outputs": [{ "internalType": "uint256", "name": "leagueId", "type": "uint256" }],
		"stateMutability": "nonpayable", "type": "function"
	},
	{
		"inputs": [
			{ "internalType": "uint256", "name": "leagueId", "type": "uint256" },
			{ "components": VOUCHER_V2_COMPONENTS, "internalType": "struct IGateway.VoucherV2", "name": "voucher", "type": "tuple" }
		],
		"name": "applyLeagueV2", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	},
		// Paid PRO badge purchase surface.
	{
		"inputs": [{ "internalType": "uint256", "name": "amount", "type": "uint256" }],
		"name": "buyPRO", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	},
	{
		"inputs": [{ "internalType": "uint256", "name": "newPrice", "type": "uint256" }],
		"name": "setProPrice", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	},
		// On-chain referral pool / claim surface.
		// No topUpReferralPool / totalReferralOutstanding: Gateway.sol has neither
		// (the pool is funded atomically out of the owner fee at accrual time). An
		// ABI entry the contract cannot answer lets tests encode calldata that fails
		// as "function selector was not recognized" rather than as an obvious
		// compile-time break.
	{
		"inputs": [],
		"name": "claimReferral", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	},
	// Prize claim. `claim()` takes no arguments on purpose: it drains the whole
	// `_claimables[msg.sender]` accumulator across every league at once, which
	// is why one claim can settle several league_rewards rows.
	{
		"inputs": [],
		"name": "claim", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	},
	{
		"inputs": [{ "internalType": "address", "name": "player", "type": "address" }],
		"name": "getClaimable",
		"outputs": [{ "internalType": "uint256", "name": "", "type": "uint256" }],
		"stateMutability": "view", "type": "function"
	},
	{
		"inputs": [{ "internalType": "address", "name": "referrer", "type": "address" }],
		"name": "referralClaimable",
		"outputs": [{ "internalType": "uint256", "name": "", "type": "uint256" }],
		"stateMutability": "view", "type": "function"
	},
	{
		"inputs": [{ "internalType": "uint256", "name": "leagueId", "type": "uint256" }],
		"name": "cancelLeague", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	},
	{
		"inputs": [],
		"name": "referralPool",
		"outputs": [{ "internalType": "uint256", "name": "", "type": "uint256" }],
		"stateMutability": "view", "type": "function"
	},
] as const;

const ERC20_ABI = [
	{
		"inputs": [
			{ "internalType": "address", "name": "spender", "type": "address" },
			{ "internalType": "uint256", "name": "amount",  "type": "uint256" }
		],
		"name": "approve",
		"outputs": [{ "internalType": "bool", "name": "", "type": "bool" }],
		"stateMutability": "nonpayable", "type": "function"
	},
	// MockFiatToken only (script/DeployLocal.s.sol). Unrestricted on purpose in the
	// local mock — it is what lets a test fund a wallet OUTSIDE the ten anvil
	// accounts the deploy seeds, and therefore claim a dedicated one instead of
	// contending for a shared wallet's Gateway nonce.
	{
		"inputs": [
			{ "internalType": "address", "name": "to",     "type": "address" },
			{ "internalType": "uint256", "name": "amount", "type": "uint256" }
		],
		"name": "mint", "outputs": [],
		"stateMutability": "nonpayable", "type": "function"
	}
] as const;

// ─── Voucher type ─────────────────────────────────────────────────────────────

export interface RawVoucher {
	caller:           string;
	leagueId:         string;
	functionSelector: string;
	nonce:            string;
	deadline:         number | string;
	expectedValue:    string;
	initialPrizepool: string;
	referrer:         string;
	referralBps:      string;
	digest:           string;
	signature:        string;
	/** Set on the V2 voucher of a Merkle league. */
	settlementEligibleAt?: string;
}

/** A Merkle league's voucher carries its settlement eligibility time. */
function isVoucherV2(v: RawVoucher): boolean {
	return v.settlementEligibleAt !== undefined;
}

function toVoucherStruct(v: RawVoucher) {
	return {
		caller:           v.caller,
		leagueId:         BigInt(v.leagueId),
		functionSelector: v.functionSelector as `0x${string}`,
		nonce:            BigInt(v.nonce),
		deadline:         BigInt(v.deadline),
		expectedValue:    BigInt(v.expectedValue),
		initialPrizepool: BigInt(v.initialPrizepool),
		referrer:         v.referrer,
		referralBps:      BigInt(v.referralBps),
		signature:        v.signature,
	};
}

function toVoucherV2Struct(v: RawVoucher) {
	return {
		...toVoucherStruct(v),
		settlementEligibleAt: BigInt(v.settlementEligibleAt ?? "0"),
	};
}

// ─── On-chain transaction helpers ────────────────────────────────────────────

/**
 * Submit the create a voucher authorizes: `createLeagueV2` for a Merkle league,
 * `createLeague` for a legacy one. Uses a provider-less Wallet + raw JSON-RPC —
 * no background timers created.
 */
export async function execCreateLeague(
	voucher: RawVoucher,
	privateKey: string,
): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(GATEWAY_ABI);
	const data   = isVoucherV2(voucher)
		? iface.encodeFunctionData("createLeagueV2", [toVoucherV2Struct(voucher)])
		: iface.encodeFunctionData("createLeague", [toVoucherStruct(voucher)]);
	await sendTx(wallet, GATEWAY_ADDRESS, data);
}

/**
 * Submit an ERC-20 `approve` + the join the voucher authorizes:
 * `applyLeagueV2` for a Merkle league, `applyLeague` for a legacy one.
 * Uses a provider-less Wallet + raw JSON-RPC — no background timers created.
 */
export async function execApplyLeague(
	voucher: RawVoucher,
	contractLeagueId: bigint | string | number,
	privateKey: string,
): Promise<void> {
	const wallet       = new ethers.Wallet(privateKey);
	const gatewayIface = new ethers.Interface(GATEWAY_ABI);
	const erc20Iface   = new ethers.Interface(ERC20_ABI);

	const amount = BigInt(voucher.expectedValue);
	if (amount > 0n) {
		const approveData = erc20Iface.encodeFunctionData("approve", [GATEWAY_ADDRESS, amount]);
		await sendTx(wallet, TOKEN_ADDRESS, approveData);
	}

	const applyData = isVoucherV2(voucher)
		? gatewayIface.encodeFunctionData("applyLeagueV2", [BigInt(contractLeagueId), toVoucherV2Struct(voucher)])
		: gatewayIface.encodeFunctionData("applyLeague", [BigInt(contractLeagueId), toVoucherStruct(voucher)]);
	await sendTx(wallet, GATEWAY_ADDRESS, applyData);
}

// ─── Paid PRO helpers ───────────────────────────────────────────────────────

/** Cancel a league with the local deployer or a maintainer wallet. */
export async function execCancelLeague(
	contractLeagueId: bigint | string | number,
	privateKey: string,
): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface = new ethers.Interface(GATEWAY_ABI);
	const data = iface.encodeFunctionData("cancelLeague", [BigInt(contractLeagueId)]);
	await sendTx(wallet, GATEWAY_ADDRESS, data);
}

/**
  * Standalone ERC-20 approve. Used by execBuyPRO and any test that needs to
  * authorize a non-applyLeague spender (e.g., the Gateway for buyPRO).
 */
export async function execApprove(
	spender: string,
	amount: bigint | string | number,
	privateKey: string,
): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(ERC20_ABI);
	const data   = iface.encodeFunctionData("approve", [spender, BigInt(amount)]);
	await sendTx(wallet, TOKEN_ADDRESS, data);
}

/**
  * Admin-only: setProPrice(newPrice). Must be called from the deployer wallet
  * (anvil #0) on the local stack — the local Gateway's _proPrice starts at 0
  * and the test seeds it via this helper.
 */
export async function execSetProPrice(
	newPrice: bigint | string | number,
	privateKey: string,
): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(GATEWAY_ABI);
	const data   = iface.encodeFunctionData("setProPrice", [BigInt(newPrice)]);
	await sendTx(wallet, GATEWAY_ADDRESS, data);
}

/**
 * User-side: buyPRO(amount). The buyer wallet MUST have already approved the
 * Gateway for at least `amount` of the payment token (see execApprove).
  * Reverts on-chain with InvalidProAmount if amount != _proPrice.
 */
export async function execBuyPRO(
	amount: bigint | string | number,
	privateKey: string,
): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(GATEWAY_ABI);
	const data   = iface.encodeFunctionData("buyPRO", [BigInt(amount)]);
	await sendTx(wallet, GATEWAY_ADDRESS, data);
}

// ─── Referral pool / claim helpers────────────────────── ──────────────────────

// No top-up helper: Gateway.sol exposes no governance top-up, because the pool
// is funded atomically from the owner fee as each accrual happens
// ("_referralPool += referralOwed" in the apply path). A claim therefore cannot
// be insolvent and needs no pre-funding step.

/**
 * Claim ALL accrued referral rewards for the calling wallet (all-or-nothing).
 * Reverts on-chain with NothingToClaim (zero owed) or InsufficientReferralPool
  * (pool underfunded). The referrer wallet must be ETH-funded for gas. Mirrors
  * execApplyLeague's submit shape.
 */
export async function claimReferral(privateKey: string): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(GATEWAY_ABI);
	const data   = iface.encodeFunctionData("claimReferral", []);
	await sendTx(wallet, GATEWAY_ADDRESS, data);
}

// ─── Prize claim (Gateway.claim) ─────────────────────────────────────────────

/**
 * Claim ALL prize money owed to the calling wallet. There is no per-league
 * claim on-chain: `claim()` drains `_claimables[msg.sender]` in one tx, which
 * is exactly why the indexer's `Claimed` handler settles every unclaimed row
 * for the wallet rather than one.
 *
 * Reverts with NothingToClaim on a zero balance. The wallet must be ETH-funded
 * for gas.
 */
export async function claim(privateKey: string): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(GATEWAY_ABI);
	const data   = iface.encodeFunctionData("claim", []);
	await sendTx(wallet, GATEWAY_ADDRESS, data);
}

/**
 * Mint payment-token units to the CALLER's own address. Local-stack only — the
 * deployed token is `MockFiatToken` with an unrestricted `mint`, so a test can fund
 * a wallet the DeployLocal script never seeded (it seeds anvil accounts #0-#9
 * only). That is what lets a money test own a dedicated wallet instead of
 * contending for a shared one's Gateway nonce.
 *
 * Self-minting rather than minting from a funding account on purpose: the tx
 * then rides the SAME wallet's nonce sequence as every other tx in the test,
 * so it cannot interleave with another worker's. Call `ensureEthBalance` first
 * — this needs gas like any other tx.
 */
export async function mintPaymentToken(privateKey: string, amount: bigint): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(ERC20_ABI);
	const data   = iface.encodeFunctionData("mint", [wallet.address, amount]);
	await sendTx(wallet, TOKEN_ADDRESS, data);
}

// ─── Pay from your wallet (FiatToken 2.2 receiveWithAuthorization) ───────────

const FIAT_TOKEN_ABI = [
	"function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
	"function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
	"function balanceOf(address owner) view returns (uint256)",
	"function name() view returns (string)",
] as const;

export interface ReceiveAuthorization {
	from: string;
	to: string;
	value: bigint;
	validAfter: bigint;
	validBefore: bigint;
	nonce: string;
}

/** The domain name is the token's `name()`, as in packages/core/src/payFromWallet.ts. */
async function tokenName(): Promise<string> {
	const iface = new ethers.Interface(FIAT_TOKEN_ABI);
	const raw   = await rpc("eth_call", [{ to: TOKEN_ADDRESS, data: iface.encodeFunctionData("name", []) }, "latest"]) as string;
	return iface.decodeFunctionResult("name", raw)[0] as string;
}

/** The brought wallet's EIP-712 signature over FiatToken 2.2's types. */
export async function signReceiveWithAuthorization(
	auth: ReceiveAuthorization,
	privateKey: string,
): Promise<string> {
	const wallet = new ethers.Wallet(privateKey);
	return await wallet.signTypedData(
		{ name: await tokenName(), version: "2", chainId: env.CHAIN_ID, verifyingContract: TOKEN_ADDRESS },
		{
			ReceiveWithAuthorization: [
				{ name: "from", type: "address" },
				{ name: "to", type: "address" },
				{ name: "value", type: "uint256" },
				{ name: "validAfter", type: "uint256" },
				{ name: "validBefore", type: "uint256" },
				{ name: "nonce", type: "bytes32" },
			],
		},
		auth,
	);
}

/** Submit a signed authorization. FiatToken requires the sender to be `to`. */
export async function execReceiveWithAuthorization(
	auth: ReceiveAuthorization,
	signature: string,
	privateKey: string,
): Promise<void> {
	const wallet = new ethers.Wallet(privateKey);
	const iface  = new ethers.Interface(FIAT_TOKEN_ABI);
	const data   = iface.encodeFunctionData("receiveWithAuthorization", [
		auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, signature,
	]);
	await sendTx(wallet, TOKEN_ADDRESS, data);
}

async function tokenCall(fn: "authorizationState" | "balanceOf", args: unknown[]): Promise<string> {
	const iface = new ethers.Interface(FIAT_TOKEN_ABI);
	const data  = iface.encodeFunctionData(fn, args);
	return await rpc("eth_call", [{ to: TOKEN_ADDRESS, data }, "latest"]) as string;
}

export async function authorizationUsed(authorizer: string, nonce: string): Promise<boolean> {
	return BigInt(await tokenCall("authorizationState", [authorizer, nonce])) !== 0n;
}

export async function paymentTokenBalance(owner: string): Promise<bigint> {
	return BigInt(await tokenCall("balanceOf", [owner]));
}

// ─── Read-only Gateway view calls (no timers, no background state) ────────────

async function ethCall(data: string): Promise<bigint> {
	const result = await rpc("eth_call", [{ to: GATEWAY_ADDRESS, data }, "latest"]) as string;
	// All four referral views return a single uint256 — decode directly.
	return BigInt(result);
}

/** getClaimable(player) — currently-owed (unclaimed) PRIZE money on-chain. */
export async function getClaimable(playerAddress: string): Promise<bigint> {
	const iface = new ethers.Interface(GATEWAY_ABI);
	const data  = iface.encodeFunctionData("getClaimable", [playerAddress]);
	return await ethCall(data);
}

/** referralClaimable(referrer) — currently-owed (unclaimed) referral amount on-chain. */
export async function referralClaimable(referrerAddress: string): Promise<bigint> {
	const iface = new ethers.Interface(GATEWAY_ABI);
	const data  = iface.encodeFunctionData("referralClaimable", [referrerAddress]);
	return await ethCall(data);
}

/** referralPool() — liquidity currently available for referral payouts. */
export async function referralPool(): Promise<bigint> {
	const iface = new ethers.Interface(GATEWAY_ABI);
	const data  = iface.encodeFunctionData("referralPool", []);
	return await ethCall(data);
}

// referralPool() is the aggregate liability (it tracks accruals 1:1);
// referralClaimable(addr) is a single referrer's owed amount. There is no
// shortfall view: the atomic model cannot develop a liquidity gap.
