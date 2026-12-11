/**
 * The API suite, as `deno task e2e` runs it: reset, then every file in
 * parallel except the SERIAL files, then those files alone — and BOTH test
 * invocations run whatever the first one reported.
 *
 * Why not `a && b && c` in deno.json: a red test in the parallel batch would
 * have skipped the wallet-resolution file entirely, unexecuted and unreported,
 * and nothing in the transcript would have said so.
 * The rule dev/e2e-all.sh states for its two suites holds here for the two
 * batches: one run reports both, and the exit status is the worse of the two.
 *
 * Why wallet_resolution_test.ts runs alone: it registers a user and waits for
 * it to appear unresolved, while referral_test.ts's isolateWalletToUser parks
 * every not-yet-resolved user on purpose. The file's own header says it must
 * sort last; this is that assumption made explicit.
 *
 * Why swap_snapshot_missing_test.ts runs alone: it deletes every polkadot
 * snapshot to force a 503, and snapshot_test.ts writes polkadot snapshots in
 * the parallel batch.
 */
const SERIAL = ["src/wallet_resolution_test.ts", "src/swap_snapshot_missing_test.ts"];

async function run(label: string, args: string[]): Promise<number> {
	console.log(`\n=== ${label}: deno ${args.join(" ")}`);
	const { code } = await new Deno.Command("deno", { args, stdout: "inherit", stderr: "inherit" }).output();
	console.log(`=== ${label}: exit ${code}`);
	return code;
}

const reset = await run("reset", ["run", "-A", "src/reset_chain_state.ts"]);
if (reset !== 0) {
	console.error("reset_chain_state failed — the stack is not fit to test; not running the suite");
	Deno.exit(reset);
}
const parallel = await run("parallel batch", ["test", "-A", "--parallel", `--ignore=${SERIAL.join(",")}`, "src/"]);
const serial = await run("serial files (alone, afterwards)", ["test", "-A", ...SERIAL]);

console.log(`\n=== API suite: parallel batch exit ${parallel}, serial files exit ${serial}`);
Deno.exit(parallel !== 0 ? parallel : serial);
