import { execFile } from "node:child_process";
import { createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

// How the dual-chain suite reaches a booted local stack. Every address has an
// LF_E2E_* override; the defaults are the published ports of dev/up.sh.

const run = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const STATE = resolve(REPO_ROOT, "dev/.state");

export const env = {
  api: process.env.LF_E2E_API_URL ?? "http://127.0.0.1:8080",
  scheduler: process.env.LF_E2E_SCHED_URL ?? "http://127.0.0.1:8081",
  evmRpc: process.env.LF_E2E_RPC_URL ?? "http://127.0.0.1:8545",
  solanaRpc: process.env.LF_E2E_SOLANA_RPC_URL ?? "http://127.0.0.1:8899",
  project: process.env.LF_STACK_PROJECT || "leaguefun",
  dbContainer:
    process.env.LF_E2E_DB_CONTAINER ??
    `${process.env.LF_STACK_PROJECT || "leaguefun"}-dev-db`,
};

export const paths = {
  config: resolve(STATE, "config.yaml"),
  prizeFiles: resolve(STATE, "prize-files"),
  evmDeployment: resolve(
    REPO_ROOT,
    "packages/contracts/deployments/local.json",
  ),
  solanaStack: resolve(
    REPO_ROOT,
    "packages/solana/deployments/local-stack.json",
  ),
  solanaIdl: resolve(REPO_ROOT, "packages/solana/deployments/local-idl.json"),
  solanaFixtures: resolve(REPO_ROOT, "packages/solana/tests/fixtures"),
};

export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));

/** Polls until check returns a value other than undefined. */
export async function until<T>(
  what: string,
  check: () => Promise<T | undefined>,
  timeoutMs = 180_000,
  intervalMs = 1_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${String(last)}` : ""}`,
  );
}

const jwtKey = createPrivateKey(readFileSync(resolve(STATE, "jwt-priv.pem")));
const privyAppId =
  /^\s*app_id:\s*"([^"]*)"/m.exec(readFileSync(paths.config, "utf8"))?.[1] ??
  "dev-placeholder";
// admin-bearer.txt holds `name:key`; the API accepts the key.
const adminBearer = readFileSync(resolve(STATE, "admin-bearer.txt"), "utf8")
  .trim()
  .replace(/^[^:]*:/, "");

function base64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

/** A Privy-shaped ES256 token the dev stack's test verification key accepts. */
function devJwt(did: string): string {
  const now = Math.floor(Date.now() / 1000);
  const input = `${base64url(JSON.stringify({ alg: "ES256", typ: "JWT" }))}.${base64url(
    JSON.stringify({
      sub: did,
      aud: privyAppId,
      iss: "privy.io",
      iat: now,
      exp: now + 3600,
    }),
  )}`;
  const signature = sign("sha256", Buffer.from(input), {
    key: jwtKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${base64url(signature)}`;
}

export type Reply<T> = { status: number; body: T };

async function call<T>(
  base: string,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    token?: string;
    admin?: boolean;
  } = {},
): Promise<Reply<T>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (init.token !== undefined) headers.Authorization = `Bearer ${init.token}`;
  if (init.admin) headers.Authorization = `Bearer ${adminBearer}`;
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    // Non-JSON bodies stay text for the error message.
  }
  return { status: response.status, body: body as T };
}

export const api = <T>(
  path: string,
  init?: { method?: string; body?: unknown; token?: string; admin?: boolean },
) => call<T>(env.api, path, init);

export const scheduler = <T>(path: string, body?: unknown) =>
  call<T>(env.scheduler, path, { method: "POST", body: body ?? {} });

export function ok<T>(reply: Reply<T>, what: string, status = 200): T {
  if (reply.status !== status) {
    throw new Error(
      `${what}: HTTP ${reply.status} ${typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)}`,
    );
  }
  return reply.body;
}

/** A registered player with a dev token. */
export type Player = { did: string; name: string; token: () => string };

export async function registerPlayer(
  name: string,
  referrerCode?: string,
): Promise<Player> {
  const did = `did:privy:dual-${name}-${randomUUID()}`;
  const player = { did, name, token: () => devJwt(did) };
  ok(
    await api("/auth/register", {
      token: player.token(),
      body: {
        username: `${name}-${randomUUID().slice(0, 8)}`,
        pfp_index: 0,
        ...(referrerCode === undefined ? {} : { referrer_code: referrerCode }),
      },
    }),
    `register ${name}`,
    201,
  );
  return player;
}

export const container = (service: string) => `${env.project}-${service}-1`;

export async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run("docker", args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

/** One SQL statement through psql in the stack's database container. */
export async function sql(query: string): Promise<string> {
  return docker(
    "exec",
    "-i",
    env.dbContainer,
    "psql",
    "-U",
    "root",
    "-d",
    "root",
    "-tA",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    query,
  );
}

export async function healthy(base: string): Promise<boolean> {
  try {
    const response = await fetch(`${base}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    });
    await response.text();
    return response.ok;
  } catch {
    return false;
  }
}
