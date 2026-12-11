import * as apilib from "./client.ts";
import * as utils from "./utils.ts";
import * as config from "./config.ts";
import * as env from "./env.ts";
import { assert, assertEquals } from "@std/assert";
import { STATUS_CODE } from "@std/http/status";
import { Client } from "@db/postgres";

const TEST_COINS = ["bitcoin", "ethereum", "solana", "cardano", "ripple", "polkadot", "dogecoin", "litecoin", "tron", "stellar"];
const DB_URL = env.DB_URL;

// Well-known anvil wallet addresses (deterministic dev-node accounts), one
// per simulated user. This standalone script isn't part of the `deno task
// api`/`api-parallel` filter (no Deno.test calls; run via `deno task
// matchmaking`), so reusing #0-#4 here doesn't collide with the parallel suite.
const HARDHAT_WALLETS = [
    "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", // #0
    "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", // #1
    "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", // #2
    "0x90F79bf6EB2c4f870365E785982E1f101E93b906", // #3
    "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", // #4
];

// Helper to wait
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
    console.log("=========================================");
    console.log("   LEAGUEFUN MATCHMAKING SIMULATOR   ");
    console.log("=========================================\n");

    const api = new apilib.Api(config.BASE_URL);
    const db = new Client(DB_URL);
    await db.connect();

    try {
        // 1. Register Users
        console.log("[1/5] Registering 5 Users...");
        const users: { username: string, api: apilib.Api }[] = [];
        for (let i = 0; i < 5; i++) {
            const userApi = new apilib.Api(config.BASE_URL);
            const user = await utils.randUser(userApi);
            users.push({ username: user.username, api: userApi });
        }
        console.log(`      Registered: ${users.map(u => u.username).join(', ')}`);

        // 2. Create League
        console.log("\n[2/5] Creating League...");
        const creatorApi = users[0].api;
        
        const now = new Date();
        const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        
        // We create it normally first
        const createResp = await utils.createLeague(creatorApi, {
            mode: "manual",
            coins: TEST_COINS
        });
        assert(createResp.error === null, `createLeague failed: ${createResp.error}`);
        const leagueId = createResp.data!.league_id!;
        console.log(`      Created League: ${leagueId}`);

        // 3. Join Users to League
        console.log("\n[3/5] Joining Users to League...");
        for (let i = 0; i < users.length; i++) {
            // Pick some distinct coins for each user to make scoring interesting
            const captain = TEST_COINS[i % TEST_COINS.length];
            const players = TEST_COINS.slice(i+1, i+5).concat(TEST_COINS.slice(0, 4)).slice(0, 4);
            const walletAddress = HARDHAT_WALLETS[i % HARDHAT_WALLETS.length];

                        // Declare ownership of this join's wallet via the
                        // dev seam — without this, requireWalletOwnership 403s the join.
            await utils.devAddWallets(users[i].api, [walletAddress]);

            const resp = await users[i].api.joinLeague(leagueId, {
                captain,
                players,
                                // Manual simulator only — the raw join issues a voucher but this
                                // script never submits it on-chain.
                wallet_address: walletAddress,
            });
            assertEquals(resp.status, STATUS_CODE.OK, `User ${users[i].username} failed to join: ${resp.error}`);
        }
        console.log("      All users joined successfully!");

        // 4. Shift Time & Inject Baseline Snapshots
        console.log("\n[4/5] Hacking Time... Shifting League Start to 4.5 Hours Ago...");

        const firstRoundAgo = new Date(now.getTime() - 4.5 * 60 * 60 * 1000); // 4h 30m ago — MatchmakingInterval (4h) + 30m slack so round 1 triggers
        const twentyFourHoursFromNow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

        // Update League to be In Progress (start_time was 4.5h ago, past one MatchmakingInterval)
        await db.queryArray`
            UPDATE leagues 
            SET enrollment_start = ${new Date(firstRoundAgo.getTime() - 3600*1000)}, 
                enrollment_end = ${firstRoundAgo},
                start_time = ${firstRoundAgo},
                end_time = ${twentyFourHoursFromNow}
            WHERE id = ${leagueId}
        `;

        // Inject Baseline Snapshots exactly at firstRoundAgo
        console.log("      Injecting Baseline Snapshots...");
        for (let i = 0; i < TEST_COINS.length; i++) {
            // Baseline fake price: $1000 for everything
            await db.queryArray`
                INSERT INTO coin_snapshots (time, coin_id, coin_value)
                VALUES (${firstRoundAgo}, ${TEST_COINS[i]}, 1000.0)
            `;
        }

                // 5. Trigger Matchmaking (Round 1) via the scheduler dev API.
        console.log("\n[5/5] Triggering Round 1 Matchmaking...");
        const mm = await fetch(`${config.MOCK_BASE_URL}/matchmake/${leagueId}`, { method: "POST" });
        await mm.body?.cancel();
        assert(mm.ok, `dev-api matchmake failed: ${mm.status}`);

        console.log("      Waiting for scheduler to compute matches... (this may take up to 10 seconds due to CoinGecko APIs)");
        
        // Poll for matches
        let matches: any[] = [];
        for (let i = 0; i < 30; i++) {
            await sleep(2000);
            const result = await db.queryObject`
                SELECT id, round_number, is_automatic_win 
                FROM matches 
                WHERE league_id = ${leagueId}
            `;
            if (result.rows.length >= 3) {
				console.log(`      Found ${result.rows.length} matches!`);
                matches = result.rows;
                break;
            } else {
                console.log(`      Still waiting for matches... (Found ${result.rows.length})`);
            }
        }

        assert(matches.length > 0, "No matches were created!");

        console.log("\n=========================================");
        console.log("             ROUND 1 RESULTS             ");
        console.log("=========================================\n");

        for (const match of matches) {
            const m = match as any;
            
            // Get participants
            const partsResult = await db.queryObject`
                SELECT u.username, mp.score, mp.points, mp.captain, mp.players
                FROM match_participants mp
                JOIN users u ON u.privy_user_id = mp.user_id
                WHERE mp.match_id = ${m.id}
            `;
            
            const parts = partsResult.rows as any[];
            
            if (m.is_automatic_win) {
                const p = parts[0];
                console.log(`🎉 [AUTOMATIC WIN] ${p.username}`);
                console.log(`   Points: +${p.points} | Score: ${Number(p.score).toFixed(4)}`);
                console.log(`   Team: 👑 ${p.captain}, 🏃 ${p.players.join(', ')}\n`);
            } else {
                const p1 = parts[0];
                const p2 = parts[1];
                console.log(`⚔️  [HEAD-TO-HEAD]`);
                console.log(`   ${p1.username}  vs  ${p2.username}`);
                console.log(`   Score: ${Number(p1.score).toFixed(4)}  --  ${Number(p2.score).toFixed(4)}`);
                console.log(`   Points: +${p1.points}  --  +${p2.points}`);
                console.log(`   ${p1.username} Team: 👑 ${p1.captain}, 🏃 ${p1.players.join(', ')}`);
                console.log(`   ${p2.username} Team: 👑 ${p2.captain}, 🏃 ${p2.players.join(', ')}\n`);
            }
        }

        console.log("LEAGUE STANDINGS (Total Points):");
        const standingsResult = await db.queryObject`
            SELECT u.username, SUM(mp.points) as total_points
            FROM match_participants mp
            JOIN matches m ON m.id = mp.match_id
            JOIN users u ON u.privy_user_id = mp.user_id
            WHERE m.league_id = ${leagueId}
            GROUP BY u.username
            ORDER BY total_points DESC
        `;
        const standings = standingsResult.rows as any[];
        standings.forEach((s, idx) => {
            console.log(`  ${idx + 1}. ${s.username}: ${s.total_points} pts`);
        });
        
        console.log("\nSimulation Complete! ✅");

    } catch (err) {
        console.error("Simulation failed:", err);
    } finally {
        await db.end();
    }
}

main();
