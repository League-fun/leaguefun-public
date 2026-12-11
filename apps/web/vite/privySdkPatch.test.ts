import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The installed Privy SDK must carry the edit of
 * `patches/@privy-io__react-auth@<version>.patch`: the idempotency key of the
 * app's own wallet creation (docs/DECISIONS.md, 2026-11-12 #7). Without the
 * key, two browsers on one account can each create a wallet.
 *
 * It must also carry Privy's own fixes for the two sign-in bugs that the patch
 * fixed until 3.52 (2026-11-11, 2026-11-30). Without them, an X or Discord
 * sign-in can show a false error or a create screen that never ends. A new
 * SDK that drops a fix fails here, and the patch edit comes back.
 *
 * Read as text, the way `chunkCaching.test.ts` reads the Vite config: both
 * bugs need Privy's modal, its wallet iframe and a slow device, which jsdom
 * cannot run. This test pins that the code is installed, not that it works.
 */
const ESM = join(process.cwd(), "node_modules/@privy-io/react-auth/dist/esm");

function chunk(marker: string): string {
  const sources = readdirSync(ESM)
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => readFileSync(join(ESM, name), "utf8"))
    .filter((source) => source.includes(marker));
  expect(sources, `chunks that contain ${marker}`).toHaveLength(1);
  return sources[0] ?? "";
}

describe("the Privy SDK", () => {
  it("keeps a mounted modal screen when `ready` changes (Privy's fix)", () => {
    const loader = chunk("isShownBeforeReady)&&(");
    // The ref skips the import that remounted OAuthStatusScreen. It is set
    // where the component is set and reset where it is cleared.
    expect(loader).toContain("if(!t)return d.current=null,a(null),void o(!1)");
    expect(loader).toContain(
      "d.current!==t&&(o(!0),oa[t]().then((r=>{(!t||e||r.default.isShownBeforeReady)&&(d.current=t,a((()=>r.default.component)),o(!1))})).catch((()=>{d.current=null,a(null),o(!1)}))",
    );
  });

  it("waits for a late wallet proxy on the create screen (Privy's fix)", () => {
    const screen = readFileSync(
      join(
        ESM,
        readdirSync(ESM).find((name) =>
          /^EmbeddedWalletOnAccountCreateScreen-.*\.mjs$/.test(name),
        ) ?? "",
      ),
      "utf8",
    );
    // The create task waits for the proxy, then ends in an error the player
    // can close, instead of doing nothing at mount.
    expect(screen).toContain(
      't=U??await k(n);if(j&&e){if(!t)return void W("Failed to connect to your wallet. Please try again.")',
    );
  });

  it("sends one idempotency key per account and chain when the app creates a wallet (patch)", () => {
    // Privy's login screen sent this key; the public `createWallet` did not.
    // Without it, two browsers on one account can each create an EVM wallet.
    const create = chunk("User already has an embedded wallet.");
    expect(create).toContain(
      'generateWalletIdempotencyKey as walletIdempotencyKey}from"@privy-io/js-sdk-core"',
    );
    expect(create).toContain(
      "idempotencyKey:g??await walletIdempotencyKey(a.id,h),additionalSigners:m})",
    );
  });
});
