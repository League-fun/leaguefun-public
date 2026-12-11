// Local sign-in with anvil's accounts. Dev builds only. It drives the real
// money path with no Privy account and no wallet extension.
//
// It supplies two things Privy would otherwise provide:
//
//   Identity — the API authenticates a Privy JWT. dev/up.sh generates an ES256
//     keypair and installs the public half as `test_verification_key`, which
//     the API accepts like the real one. The browser signs with the private
//     half.
//   A wallet — a viem account over anvil's RPC. StubHostAdapter cannot fake
//     this: its `sendTransaction` records the request and returns a made-up
//     hash, so a join looks like it worked while nothing reaches the chain.
//
// It cannot reach a production bundle. `import.meta.env.DEV` is replaced by the
// literal `false` in a production build, so Rollup deletes every branch below
// and neither the anvil keys nor the JWT signing key enters the output.
// `bundle.test.ts` greps a real dist/ to prove it.
//
// dev/up.sh writes indices 1-9 and withholds 0. Account 0 is the deployer, the
// backend's voucher signer and the fee recipient: in the same picker as the
// player accounts it is one mis-click away from a developer signing vouchers
// as the backend. The exclusion is enforced where the file is written and
// again here, so neither half can widen it alone.
import { getBase58Decoder } from "@solana/kit";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** One anvil account offered as a local signer. */
export interface DevAccount {
  index: number;
  /** dev/up.sh's own word for the account ("anvil #3"). */
  role: string;
  address: Address;
  privateKey: Hex;
  /** The account's Solana keypair, funded on the local validator at boot. */
  solana?: DevSolanaWallet;
}

interface DevSolanaWallet {
  /** Base58. */
  address: string;
  /** The 64-byte secret: the seed, then the public key. */
  secretKey: Uint8Array;
}

interface DevLoginFile {
  appId: string;
  apiUrl: string;
  jwtPrivateKeyPkcs8: string;
  accounts: DevAccount[];
}

/** Account 0 is the voucher signer — never offered, whatever the file says. */
const WITHHELD_INDEX = 0;

const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The Solana half of an account entry, or undefined. The address is checked
 * against the key's public half, for the same reason as the EVM pair below.
 */
function parseDevSolana(raw: unknown): DevSolanaWallet | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const entry = raw as Record<string, unknown>;
  if (
    typeof entry.address !== "string" ||
    typeof entry.secretKey !== "string"
  ) {
    return undefined;
  }
  let secretKey: Uint8Array;
  try {
    secretKey = Uint8Array.from(atob(entry.secretKey), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
  if (secretKey.length !== 64) return undefined;
  if (getBase58Decoder().decode(secretKey.slice(32)) !== entry.address) {
    return undefined;
  }
  return { address: entry.address, secretKey };
}

/**
 * The generated file's text, or undefined.
 *
 * Read through the bundler as raw text rather than fetched, because a `fetch`
 * leaves the URL in the output and this must be absent from a production build
 * entirely. A glob that matches nothing compiles to an empty object, which is
 * the case where no dev stack has ever booted here.
 */
function readDevLoginFile(): string | undefined {
  if (!import.meta.env.DEV) return undefined;
  try {
    const found = import.meta.glob<string>(
      "../../../../dev/.state/dev-login.json",
      {
        eager: true,
        query: "?raw",
        import: "default",
      },
    );
    return Object.values(found)[0];
  } catch {
    return undefined;
  }
}

/** One account entry, or null when any half of it is missing or wrong. */
function parseDevAccount(raw: unknown): DevAccount | null {
  if (typeof raw !== "object" || raw === null) return null;
  const entry = raw as Record<string, unknown>;
  const index = entry.index;
  const address = entry.address;
  const privateKey = entry.privateKey;
  if (typeof index !== "number" || index === WITHHELD_INDEX) return null;
  if (typeof address !== "string" || !ADDRESS.test(address)) return null;
  if (typeof privateKey !== "string" || !HEX_KEY.test(privateKey)) return null;
  // The address is checked against the key rather than trusted. A file whose
  // two halves disagree signs as somebody else, and every balance and league
  // on screen belongs to an account the developer did not choose, which
  // looks like a bug in the app rather than in a fixture.
  if (
    privateKeyToAccount(privateKey as Hex).address.toLowerCase() !==
    address.toLowerCase()
  ) {
    return null;
  }
  const role =
    typeof entry.role === "string" && entry.role
      ? entry.role
      : `anvil #${index}`;
  const solana = parseDevSolana(entry.solana);
  return {
    index,
    role,
    address: address as Address,
    privateKey: privateKey as Hex,
    ...(solana ? { solana } : {}),
  };
}

/**
 * Parse the file defensively. Another workflow writes it, so it can be absent,
 * half-written or a different shape; each yields null rather than a throw, and
 * never a partially valid result.
 *
 * It takes its input as a parameter rather than reading the glob, so the rules
 * below — above all the key/address agreement check — are testable without a
 * dev stack on disk.
 */
export function parseDevLoginText(
  text: string | undefined,
): DevLoginFile | null {
  if (!text) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const doc = parsed as Record<string, unknown>;

  const appId = doc.appId;
  const apiUrl = doc.apiUrl;
  const pkcs8 = doc.jwtPrivateKeyPkcs8;
  if (typeof appId !== "string" || !appId) return null;
  if (typeof apiUrl !== "string" || !apiUrl) return null;
  if (typeof pkcs8 !== "string" || !pkcs8.includes("BEGIN PRIVATE KEY"))
    return null;

  const rawAccounts = doc.accounts;
  if (!Array.isArray(rawAccounts)) return null;

  const accounts = rawAccounts
    .map(parseDevAccount)
    .filter((account): account is DevAccount => account !== null);
  accounts.sort((a, b) => a.index - b.index);

  return { appId, apiUrl, jwtPrivateKeyPkcs8: pkcs8, accounts };
}

let cached: DevLoginFile | null | undefined;
function devLogin(): DevLoginFile | null {
  if (cached === undefined) cached = parseDevLoginText(readDevLoginFile());
  return cached;
}

/** The accounts this build can offer, or none. */
export function devAccounts(): DevAccount[] {
  return devLogin()?.accounts ?? [];
}

/** True when this build can offer local sign-in at all. */
export function devLoginAvailable(): boolean {
  return devAccounts().length > 0;
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Returns an ArrayBuffer rather than a Uint8Array: WebCrypto's `BufferSource`
 * will not accept `Uint8Array<ArrayBufferLike>`, which is what `Uint8Array.from`
 * infers under this lib target.
 */
function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");
  const binary = atob(body);
  const buffer = new ArrayBuffer(binary.length);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) view[i] = binary.charCodeAt(i);
  return buffer;
}

/**
 * Mint an ES256 JWT the API accepts, with the claims Privy's own tokens carry.
 *
 * `aud` must be the configured app id. The API's verifier uses statically
 * configured keys and never fetches Privy's JWKS, so an audience mismatch
 * leaves the app believing it signed in while every request 401s.
 */
export async function mintDevJwt(did: string): Promise<string | null> {
  if (!import.meta.env.DEV) return null;
  const cfg = devLogin();
  if (!cfg) return null;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(cfg.jwtPrivateKeyPkcs8),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "ES256", typ: "JWT" };
  const payload = {
    sub: did,
    aud: cfg.appId,
    iss: "privy.io",
    iat: now,
    exp: now + 60 * 60,
  };
  const encoder = new TextEncoder();
  const signingInput = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(
    encoder.encode(JSON.stringify(payload)),
  )}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(signingInput),
  );
  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

/**
 * The DID for an anvil account, derived from the index and stable across
 * reloads, so picking account 3 twice returns the same player with the same
 * leagues. It is shaped like a Privy DID, because identity is the DID
 * (invariant 1) and nothing downstream may tell this apart by format.
 */
export function devDid(account: DevAccount): string {
  return `did:privy:anvil-${account.index}`;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** The local anvil chain, the only chain a stand-in address may appear on. */
const LOCAL_CHAIN_ID = 31337;

/**
 * A stand-in League.fun Solana address for an anvil account, so the local
 * stack shows both wallets. It is the EVM address's 20 bytes padded to 32
 * with 0x01, in base58. No key exists for it, so off the local chain there
 * is none: a player must never see an address nobody controls.
 */
export function devSolanaAddress(
  account: DevAccount,
  chainId: number,
): string | null {
  if (chainId !== LOCAL_CHAIN_ID) return null;
  const hex = account.address.slice(2).toLowerCase().padEnd(64, "01");
  let value = BigInt(`0x${hex}`);
  let out = "";
  while (value > 0n) {
    out = BASE58[Number(value % 58n)] + out;
    value /= 58n;
  }
  const leadingZeroBytes = (/^(?:00)*/.exec(hex)?.[0].length ?? 0) / 2;
  return "1".repeat(leadingZeroBytes) + out;
}
