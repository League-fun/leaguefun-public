/**
 * env.ts — single source of truth for how the e2e suite finds the local stack.
 *
 * The monorepo dev stack (dev/up.sh) is the reality this suite runs against:
 *   - api             on http://127.0.0.1:8080  (go run ./api)
 *   - scheduler dev   on http://127.0.0.1:8081  (go run ./scheduler, DEV_API)
 *   - anvil           on http://127.0.0.1:8545  (chain 31337, standard mnemonic)
 *   - postgres        in docker container `leaguefun-dev-db` (root@root, trust)
 *   - contracts       addresses in packages/contracts/deployments/local.json
 *   - generated state in dev/.state/{config,secrets}.yaml, jwt-priv.pem,
 *                     admin-bearer.txt
 *
 * Everything is read from those generated files at module init; every value can
  * be overridden with an LF_E2E_* env var so CI (or a non-standard local setup)
  * can point elsewhere without touching code.
 */

// tests/src/env.ts → apps/api/tests/src → repo root is four levels up.
const HERE = new URL(".", import.meta.url).pathname;
const REPO_ROOT = new URL("../../../../", import.meta.url).pathname.replace(/\/$/, "");
const STATE_DIR = `${REPO_ROOT}/dev/.state`;

function readTextIfExists(path: string): string | null {
	try {
		return Deno.readTextFileSync(path);
	} catch {
		return null;
	}
}

/**
 * Targeted single-key extraction from the generated YAML. The dev stack writes
 * flat, quoted scalars (see dev/up.sh), so a regex is sufficient and saves a
 * YAML dependency. Returns null when the key (or file) is absent.
 */
function yamlScalar(yaml: string | null, key: string): string | null {
	if (yaml === null) return null;
	const m = yaml.match(new RegExp(`^\\s*${key}:\\s*"?([^"\\n]*)"?\\s*$`, "m"));
	return m === null ? null : m[1].trim();
}

const configYaml = readTextIfExists(`${STATE_DIR}/config.yaml`);
const secretsYaml = readTextIfExists(`${STATE_DIR}/secrets.yaml`);

// ─── Service URLs ─────────────────────────────────────────────────────────────

export const API_BASE_URL = Deno.env.get("LF_E2E_API_URL") ?? "http://127.0.0.1:8080";
/** Scheduler dev API (mock snapshots / matchmake / leaderboard / sync inject). */
export const SCHED_DEV_API_URL = Deno.env.get("LF_E2E_SCHED_URL") ?? "http://127.0.0.1:8081";
/** Fake Discord control API. */
export const FAKE_DISCORD_URL = Deno.env.get("LF_E2E_FAKE_DISCORD_URL") ?? "http://127.0.0.1:8090";
export const RPC_URL = Deno.env.get("LF_E2E_RPC_URL") ?? "http://127.0.0.1:8545";

// ─── Database ────────────────────────────────────────────────────────────────

/** Direct connection string for the deno-postgres client. */
export const DB_URL = Deno.env.get("LF_E2E_DB_URL") ?? "postgres://root@127.0.0.1:5432/root";
/** Container name for `docker exec … psql` (dev/up.sh's postgres container). */
export const DB_CONTAINER = Deno.env.get("LF_E2E_DB_CONTAINER") ?? "leaguefun-dev-db";

// ─── Contract addresses (forge DeployLocal writes deployments/local.json) ───

interface LocalDeployment {
	gateway: string;
	usdc: string;
	chainId: number;
}

function readLocalDeployment(): LocalDeployment | null {
	const raw = readTextIfExists(`${REPO_ROOT}/packages/contracts/deployments/local.json`);
	if (raw === null) return null;
	return JSON.parse(raw) as LocalDeployment;
}

const deployment = readLocalDeployment();

export const GATEWAY_ADDRESS = Deno.env.get("GATEWAY_ADDRESS") ??
	deployment?.gateway ??
	(() => {
		throw new Error(
			`GATEWAY_ADDRESS: no env var and no ${REPO_ROOT}/packages/contracts/deployments/local.json — is the dev stack up? (dev/up.sh)`,
		);
	})();

/**
 * The chain the stack is booted against (31337 for the local anvil). Read from
 * the same deployments/local.json as the addresses above so the two cannot
 * drift; GET /gateway/config must report exactly this.
 */
export const CHAIN_ID = Number(
	Deno.env.get("LF_E2E_CHAIN_ID") ?? deployment?.chainId ?? 31337,
);

export const TOKEN_ADDRESS = Deno.env.get("TOKEN_ADDRESS") ??
	deployment?.usdc ??
	(() => {
		throw new Error(
			"TOKEN_ADDRESS: no env var and no deployments/local.json — is the dev stack up? (dev/up.sh)",
		);
	})();

// ─── Auth ────────────────────────────────────────────────────────────────────

/**
 * The `aud` claim the API's JWT verifier expects (privy.app_id in the
 * generated config.yaml — "dev-placeholder" unless LF_PRIVY_APP_ID was set
 * when the stack booted).
 */
export const PRIVY_APP_ID = Deno.env.get("PRIVY_APP_ID") ??
	yamlScalar(configYaml, "app_id") ??
	"dev-placeholder";

/**
 * Admin bearer key for /admin routes. dev/up.sh writes `name:key` to
 * admin-bearer.txt; the API's parseAdminKeys maps the part AFTER the first
 * colon to the admin name, so the bearer the middleware accepts is that part.
 */
function readAdminKey(): string | null {
	const raw = readTextIfExists(`${STATE_DIR}/admin-bearer.txt`);
	if (raw === null) return null;
	const trimmed = raw.trim();
	const colon = trimmed.indexOf(":");
	return colon >= 0 ? trimmed.slice(colon + 1) : trimmed;
}

export const ADMIN_KEY = Deno.env.get("LF_E2E_ADMIN_KEY") ?? readAdminKey() ??
	(() => {
		throw new Error(`ADMIN_KEY: no LF_E2E_ADMIN_KEY env var and no ${STATE_DIR}/admin-bearer.txt`);
	})();

/**
 * PKCS#8 PEM of the dev ES256 JWT signing key. dev/up.sh generates a SEC1
 * ("BEGIN EC PRIVATE KEY") PEM via `openssl ecparam -genkey`; WebCrypto only
 * imports PKCS#8, so a SEC1 key is converted once via openssl (present on any
 * machine that can run the dev stack — up.sh itself requires it).
 */
function loadJwtPrivateKeyPem(): string {
	const path = Deno.env.get("LF_E2E_JWT_KEY") ?? `${STATE_DIR}/jwt-priv.pem`;
	const pem = readTextIfExists(path);
	if (pem === null) {
		throw new Error(`JWT signing key not found at ${path} — is the dev stack up? (dev/up.sh)`);
	}
	if (pem.includes("BEGIN PRIVATE KEY")) return pem; // already PKCS#8
	if (!pem.includes("BEGIN EC PRIVATE KEY")) {
		throw new Error(`${path}: unrecognized PEM type (want PKCS#8 or SEC1 EC private key)`);
	}
	const out = new Deno.Command("openssl", {
		args: ["pkcs8", "-topk8", "-nocrypt", "-in", path],
	}).outputSync();
	if (out.code !== 0) {
		throw new Error(`openssl pkcs8 conversion of ${path} failed: ${new TextDecoder().decode(out.stderr)}`);
	}
	return new TextDecoder().decode(out.stdout);
}

export const JWT_PRIVATE_KEY_PKCS8_PEM = loadJwtPrivateKeyPem();

/**
 * Whether the running stack has a real CoinGecko key (LF_COINGECKO_KEY was set
 * when dev/up.sh generated secrets.yaml). Keyless, the demo tier rate-limits
 * (429) within a few calls, so tests that drive the LIVE price-fetch path skip
 * rather than fail. Only the PRESENCE of the key is exported — never its value.
 */
export const COINGECKO_KEY_CONFIGURED =
	(Deno.env.get("LF_E2E_COINGECKO_KEY_SET") ?? "") !== ""
		? Deno.env.get("LF_E2E_COINGECKO_KEY_SET") === "true"
		: (yamlScalar(secretsYaml, "coingecko_api_key") ?? "") !== "";

/**
 * The CoinGecko host the running stack was booted against, when it is NOT the
 * real one. dev/up.sh sets config.yaml's `dev.coingecko_base_url` to the canned
 * /coins/markets the scheduler dev API serves (apps/api/scheduler/dev-coingecko.go),
  * which is what makes this suite hermetic: e2e.sh purges and reboots per run
  * and the API's top-coins cache is in-memory, so every run re-fetches, and
  * back-to-back runs against the real host exhaust the keyless demo tier.
 *
 * null means the stack talks to the real CoinGecko and the suite inherits its
 * rate limit; reset_chain_state.ts says so out loud at startup.
 */
export const COINGECKO_BASE_URL = Deno.env.get("LF_E2E_COINGECKO_BASE_URL") ??
	yamlScalar(configYaml, "coingecko_base_url");

/** Whether price/coin lookups are served by the local fixture rather than CoinGecko. */
export const COINGECKO_STUBBED = (COINGECKO_BASE_URL ?? "") !== "";

/**
 * The ten coin ids the suite drafts, swaps and scores with. They are seeded
 * into coin_snapshots by reset_chain_state.ts and pinned to the front of the
 * stub's catalog, so an auto-mode (top-200) league always supports all ten.
 */
export const TEST_COINS = [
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

// ─── Scheduler tuning the tests must mirror ──────────────────────────────────

/** Parse a Go duration string ("10m", "12h", "90s", "1h30m") into hours. */
function goDurationToHours(s: string): number {
	let total = 0; // ms
	const re = /(\d+(?:\.\d+)?)(h|m|s|ms)/g;
	let m: RegExpExecArray | null;
	let matched = false;
	while ((m = re.exec(s)) !== null) {
		matched = true;
		const v = parseFloat(m[1]);
		total += m[2] === "h" ? v * 3_600_000 : m[2] === "m" ? v * 60_000 : m[2] === "s" ? v * 1000 : v;
	}
	if (!matched) throw new Error(`unparseable Go duration: ${s}`);
	return total / 3_600_000;
}

/**
 * MUST mirror `leagues.matchmaking_interval` in the running
 * scheduler's config (bound into scheduler/constants.go MatchmakingInterval at
 * boot). Round R's match_time = start_time + R * interval, so every time-shift
 * in next_match_test.ts is expressed relative to this. Read straight from the
 * generated config.yaml so the two can't drift.
 */
export const MATCHMAKING_INTERVAL_HOURS = (() => {
	const raw = Deno.env.get("LF_E2E_MATCHMAKING_INTERVAL") ??
		yamlScalar(configYaml, "matchmaking_interval");
	return raw === null ? 12 : goDurationToHours(raw); // 12h = scheduler's compiled fallback
})();

// Suppress "HERE is unused" while keeping the derivation visible above.
void HERE;
