/**
 * auth.ts — mints the self-signed ES256 JWTs the backend accepts in dev.
 *
 * dev/up.sh generates a per-machine ES256 keypair (dev/.state/jwt-priv.pem)
 * and injects the public key as BOTH privy_verification_key and
 * test_verification_key in the generated secrets.yaml. env.ts loads (and, for
 * SEC1 PEMs, converts) that private key; signing with it fully exercises the
  * backend's JWT verification + claim validation (aud/iss/exp/sub) and DB user
  * lookups without real Privy.
 */

import * as apilib from "./client.ts";
import * as env from "./env.ts";

async function importPrivateKey(): Promise<CryptoKey> {
	const pemBody = env.JWT_PRIVATE_KEY_PKCS8_PEM
		.replace("-----BEGIN PRIVATE KEY-----", "")
		.replace("-----END PRIVATE KEY-----", "")
		.replace(/\s/g, "");

	const binaryDer = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));

	return await crypto.subtle.importKey(
		"pkcs8",
		binaryDer,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
}

// The key never changes within a run — import it once per worker.
let cachedKey: Promise<CryptoKey> | null = null;
function privateKey(): Promise<CryptoKey> {
	cachedKey ??= importPrivateKey();
	return cachedKey;
}

function base64url(data: Uint8Array): string {
	return btoa(String.fromCharCode(...data))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/**
 * Signs a JWT with ES256 using the dev stack's signing key. Claims mirror
 * Privy's: sub, aud (privy.app_id from the generated config.yaml), iss, exp.
 */
export async function signTestJwt(userId: string): Promise<string> {
	const key = await privateKey();

	const header = { alg: "ES256", typ: "JWT" };
	const payload = {
		sub: userId,
		aud: env.PRIVY_APP_ID,
		iss: "privy.io",
		iat: Math.floor(Date.now() / 1000),
		exp: Math.floor(Date.now() / 1000) + 3600, // 1 hour
	};

	const encoder = new TextEncoder();
	const headerB64 = base64url(encoder.encode(JSON.stringify(header)));
	const payloadB64 = base64url(encoder.encode(JSON.stringify(payload)));
	const signingInput = `${headerB64}.${payloadB64}`;

	const signature = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		encoder.encode(signingInput),
	);

	// Deno's WebCrypto returns ECDSA signatures in IEEE P1363 format (raw r||s),
	// which is exactly what JWTs expect — no conversion needed.
	return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

/**
 * Creates a test user identity for API testing: generates a mock Privy DID and
 * wires the client to sign a dev JWT for it. Fast, offline, and still fully
 * exercises the backend's JWT verification path.
 *
 * `realPrivyUser=true` creates a real user via the Privy REST API instead
 * (needs PRIVY_APP_ID + PRIVY_APP_SECRET env vars; used only for manual
 * payment testing, never by the e2e suite).
 */
export async function createTestUser(api: apilib.Api, realPrivyUser = false): Promise<string> {
	if (!realPrivyUser) {
		const userId = `did:privy:test-${crypto.randomUUID()}`;
		api.setAuthProvider(() => signTestJwt(userId));
		return userId;
	}

	const email = `test-user-${crypto.randomUUID()}@example.com`;

	const appId = env.PRIVY_APP_ID;
	const appSecret = Deno.env.get("PRIVY_APP_SECRET");
	if (!appSecret) {
		throw new Error("PRIVY_APP_SECRET env var must be set to create real Privy test users");
	}

	const credentials = btoa(`${appId}:${appSecret}`);

	const resp = await fetch("https://auth.privy.io/api/v1/users", {
		method: "POST",
		headers: {
			"Authorization": `Basic ${credentials}`,
			"privy-app-id": appId,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			linked_accounts: [{ type: "email", address: email }],
		}),
	});

	if (!resp.ok) {
		const body = await resp.text();
		throw new Error(`Failed to create Privy user: ${resp.status} ${body}`);
	}

	const data = await resp.json();
	const userId: string = data.id; // e.g. "did:privy:xxx"

	api.setAuthProvider(() => signTestJwt(userId));

	return userId;
}
