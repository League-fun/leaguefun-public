import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The tab icon is the file the v1 site serves. A PNG `rel="icon"` beside it
 * would draw a second mark in the tab, which is the mismatch this pins.
 */
const INDEX_HTML = readFileSync("index.html", "utf8");
const ICON_LINKS = [
  ...INDEX_HTML.matchAll(/<link\b[^>]*\brel="icon"[^>]*>/g),
].map((match) => match[0]);

describe("the tab icon", () => {
  it("is the one SVG the v1 site serves", () => {
    expect(ICON_LINKS).toHaveLength(1);
    expect(ICON_LINKS[0]).toContain('type="image/svg+xml"');
    expect(ICON_LINKS[0]).toContain('href="/favicon.svg"');
    expect(existsSync(join(process.cwd(), "public", "favicon.svg"))).toBe(true);
  });
});
