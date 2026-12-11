import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { ethers } from "ethers";

import * as apilib from "./client.ts";

import * as chain from "./chain.ts";
import * as config from "./config.ts";
import * as utils from "./utils.ts";

/**
 * Pay from your wallet, end to end on the local USDC (MockFiatToken): the
 * brought wallet signs one ReceiveWithAuthorization, the League.fun wallet
 * submits it and then joins with the USDC it received. The brought wallet
 * sends nothing and the League.fun wallet holds no USDC before the transfer.
 *
 * Both wallets are fresh random keys, so no other file shares their nonces.
 * `ensureEthBalance` gives them gas; the brought wallet mints its own USDC.
 */

const TEST_COINS = [
	"bitcoin",
	"ethereum",
	"solana",
	"cardano",
	"ripple",
	"polkadot",
	"dogecoin",
	"litecoin",
	"tron",
	"stellar",
];

/** $5.00, in cents as the API takes it, and in atomic USDC. */
const ENTRY_FEE_CENTS = 500;
const ENTRY_FEE = 5_000_000n;

const brought = ethers.Wallet.createRandom();
const leagueWallet = ethers.Wallet.createRandom();

await chain.ensureEthBalance(brought.address);
await chain.ensureEthBalance(leagueWallet.address);
await chain.mintPaymentToken(brought.privateKey, ENTRY_FEE);

function authorization(): chain.ReceiveAuthorization {
	return {
		from: brought.address,
		to: leagueWallet.address,
		value: ENTRY_FEE,
		validAfter: 0n,
		validBefore: BigInt(Math.floor(Date.now() / 1000) + 300),
		nonce: ethers.hexlify(ethers.randomBytes(32)),
	};
}

Deno.test("API - pay from your wallet: a signed transfer funds the League.fun wallet, which joins", async () => {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const created = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		entry_fee: ENTRY_FEE_CENTS,
	});
	utils.assertResponse(created, STATUS_CODE.Created);
	const leagueId = created.data!.league_id!;

	// 1. The brought wallet signs. Only the League.fun wallet may submit.
	const auth = authorization();
	const signature = await chain.signReceiveWithAuthorization(auth, brought.privateKey);
	await assertRejects(
		() => chain.execReceiveWithAuthorization(auth, signature, brought.privateKey),
		Error,
		undefined,
		"a sender other than `to` must be refused",
	);

	// 2. The League.fun wallet submits it.
	assertEquals(await chain.paymentTokenBalance(leagueWallet.address), 0n);
	await chain.execReceiveWithAuthorization(auth, signature, leagueWallet.privateKey);
	assert(await chain.authorizationUsed(brought.address, auth.nonce));
	assertEquals(await chain.paymentTokenBalance(leagueWallet.address), ENTRY_FEE);
	assertEquals(await chain.paymentTokenBalance(brought.address), 0n);

	// A second submit of the same authorization cannot move USDC twice.
	await assertRejects(() =>
		chain.execReceiveWithAuthorization(auth, signature, leagueWallet.privateKey)
	);

	// 3. The League.fun wallet joins with the USDC it received.
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);
	await utils.devAddWallets(api, [leagueWallet.address]);
	const join = await api.joinLeague(leagueId, {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: leagueWallet.address,
		entry_code: utils.entryCodeFor(leagueId),
	});
	utils.assertResponse(join, STATUS_CODE.OK);
	const voucher = join.data!.voucher;
	assertEquals(BigInt(voucher.expectedValue), ENTRY_FEE);
	await chain.execApplyLeague(voucher, BigInt(voucher.leagueId), leagueWallet.privateKey);

	const confirm = await api.confirmParticipation(leagueId);
	assert(confirm.error === null, `participation not confirmed: ${confirm.error}`);
	assertEquals(await chain.paymentTokenBalance(leagueWallet.address), 0n);
});
