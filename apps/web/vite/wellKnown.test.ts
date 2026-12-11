import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `public/.well-known/security.txt` (RFC 9116) and the two `llms.txt` files.
 *
 * Cloudflare Security Center reads security.txt (issue #585). The files outside
 * apps/web that these tests read are in `turbo.json` `globalDependencies`, so
 * a change to one of them alone does not replay a cached PASS.
 */
const ROOT = join(process.cwd(), "../..");
const SECURITY_TXT_URL = "https://league.fun/.well-known/security.txt";
const POLICY_URL = "https://docs.league.fun/security";
/** Renew `Expires` before this margin, so a scanner never reads a stale file. */
const RENEW_DAYS = 30;

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const json = (path: string) => JSON.parse(read(path));

/** RFC 9116 field name → its values, in file order. */
function securityFields(): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  for (const line of read("apps/web/public/.well-known/security.txt").split(
    "\n",
  )) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    expect(colon, `not a "Field: value" line: ${line}`).toBeGreaterThan(0);
    const name = line.slice(0, colon).toLowerCase();
    fields.set(name, [
      ...(fields.get(name) ?? []),
      line.slice(colon + 1).trim(),
    ]);
  }
  return fields;
}

describe("security.txt (RFC 9116)", () => {
  it("names the contact, one expiry and the policy page", () => {
    const fields = securityFields();
    expect(fields.get("contact")).toEqual(["mailto:devs@league.fun"]);
    expect(fields.get("expires")).toHaveLength(1);
    expect(fields.get("expires")?.[0]).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
    );
    expect(fields.get("policy")).toEqual([POLICY_URL]);
  });

  it(`expires more than ${RENEW_DAYS} days from now`, () => {
    const expires = Date.parse(securityFields().get("expires")?.[0] ?? "");
    const days = (expires - Date.now()) / 86_400_000;
    expect(
      days,
      "Renew `Expires` in public/.well-known/security.txt to about a year from today",
    ).toBeGreaterThan(RENEW_DAYS);
  });

  it.each([
    ["the docs policy page", "apps/docs/security.md", ["proxy"]],
    ["SECURITY.md", "SECURITY.md", ["proxy", "implementation"]],
  ])("agrees with %s on the contact and the live addresses", (_, path, evm) => {
    const text = read(path);
    const contact = securityFields().get("contact")?.[0] ?? "";
    const gateway = json("packages/contracts/deployments/base-mainnet.json");
    const solana = json("packages/solana/deployments/mainnet-cluster.json");
    expect(text).toContain(contact.replace(/^mailto:/, ""));
    for (const field of evm) expect(text).toContain(gateway[field]);
    expect(text).toContain(solana.program);
  });
});

describe("llms.txt", () => {
  it("is the same file on the web and the docs site", () => {
    expect(read("apps/docs/public/llms.txt")).toBe(
      read("apps/web/public/llms.txt"),
    );
  });

  it("links the security contact and the policy", () => {
    const text = read("apps/web/public/llms.txt");
    expect(text).toContain(SECURITY_TXT_URL);
    expect(text).toContain(POLICY_URL);
  });
});

describe("the service worker", () => {
  it.each(["/.well-known/security.txt", "/llms.txt"])(
    "does not answer a navigation to %s with the app shell",
    (path) => {
      const config = read("apps/web/vite.config.ts");
      const start = config.indexOf("navigateFallbackDenylist: [");
      const denylist = config.slice(start, config.indexOf("]", start));
      const literal = `/^${path.replaceAll("/", "\\/").replaceAll(".", "\\.")}$/`;
      expect(denylist).toContain(literal);
    },
  );
});
