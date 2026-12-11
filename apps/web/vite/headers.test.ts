import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `public/_headers` as Cloudflare Pages applies it: one block per path.
 *
 * Pages keeps only the last block of a repeated path, so a second `/*` block
 * drops every security header in the first and nothing else fails.
 */
const FILE = readFileSync(join(process.cwd(), "public/_headers"), "utf8");

/** Path → header lines, in file order. Comments and blank lines are skipped. */
function blocks(): Array<{ path: string; headers: string[] }> {
  const out: Array<{ path: string; headers: string[] }> = [];
  for (const line of FILE.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (/^\s/.test(line)) {
      const last = out.at(-1);
      expect(last, `header line before any path: ${line}`).toBeDefined();
      last?.headers.push(line.trim());
    } else {
      out.push({ path: line.trim(), headers: [] });
    }
  }
  return out;
}

describe("public/_headers", () => {
  it("names each path once, because Pages keeps only the last block", () => {
    const paths = blocks().map((block) => block.path);
    expect(paths).toEqual([...new Set(paths)]);
  });

  it("sends the security headers on every path", () => {
    const all = blocks().find((block) => block.path === "/*");
    const names = (all?.headers ?? []).map((line) =>
      line.slice(0, line.indexOf(":")).toLowerCase(),
    );
    expect(names).toEqual(
      expect.arrayContaining([
        "strict-transport-security",
        "cross-origin-opener-policy",
        "permissions-policy",
        "document-policy",
        // Pages adds these two by default, so only this test sees them go.
        "x-content-type-options",
        "referrer-policy",
      ]),
    );
  });
});
