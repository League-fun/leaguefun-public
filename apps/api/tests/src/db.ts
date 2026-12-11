/**
 * db.ts — the suite's one psql transport.
 *
  * The dev stack (dev/up.sh) runs postgres in a plain container named
  * `leaguefun-dev-db`, so every direct-SQL peek goes through this helper
  * (docker exec, not compose). Structured multi-row reads use the
  * deno-postgres Client with env.DB_URL — this helper is for scalar/tuple
  * peeks (`psql -t`).
 */

import { assert } from "@std/assert";
import * as env from "./env.ts";

/**
 * Run one SQL statement via psql inside the dev postgres container and return
  * trimmed stdout. `tuplesOnly` maps to psql -t;
 * `aligned:false` additionally passes -A (unaligned, for -tA call sites).
 */
export async function psql(
	query: string,
	opts: { tuplesOnly?: boolean; aligned?: boolean } = {},
): Promise<string> {
	const flags: string[] = [];
	if (opts.tuplesOnly !== false) flags.push("-t"); // default: tuples only
	if (opts.aligned === false) flags.push("-A");

	const cmd = new Deno.Command("docker", {
		args: ["exec", "-i", env.DB_CONTAINER, "psql", "-U", "root", "-d", "root", ...flags, "-c", query],
	});
	const { code, stdout, stderr } = await cmd.output();
	const out = new TextDecoder().decode(stdout).trim();
	const err = new TextDecoder().decode(stderr).trim();
	assert(code === 0, `psql failed: ${err}`);
	return out;
}
