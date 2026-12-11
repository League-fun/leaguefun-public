// @vitest-environment node

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type League, summarizeLeague } from "@leaguefun/core";
import { describe, expect, it } from "vitest";
import {
  IMAGE_FONT_FILES,
  type ImageRenderer,
  leagueStats,
  renderLeagueImage,
} from "./leagueImage";

/**
 * The renderer, rendered — real fonts, real wasm, real PNG bytes.
 *
 * Node, not jsdom: this is the one file in the app that instantiates a
 * WebAssembly module, and jsdom brings nothing to it but a slower global
 * object. It is also the only test in the repo that can fail on the thing that
 * actually breaks here — satori and resvg are two binaries and a font parser,
 * and "the layout compiles" says nothing about whether they produced an image.
 * So every assertion is about the BYTES: the PNG signature, the dimensions out
 * of the IHDR chunk, and a size floor that a blank frame could not reach.
 *
 * The fonts and the wasm are read from exactly where the two non-test runtimes
 * get them (`public/fonts/og/`, `@resvg/resvg-wasm`), so a font deleted from
 * the repo fails here rather than on Cloudflare. A dependency that breaks only
 * in `workerd` still passes: satori 0.33 renders here, hence the pin test.
 */

const require_ = createRequire(import.meta.url);

/** Node hands back a Buffer view; satori wants the bytes, not the pool. */
function bytesOf(path: string): ArrayBuffer {
  const buffer = readFileSync(path);
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

/** cwd is `apps/web` under vitest, same assumption `ogHandler.test.ts` makes. */
const renderer: ImageRenderer = {
  fonts: {
    unbounded: bytesOf(`public${IMAGE_FONT_FILES.unbounded}`),
    spaceGrotesk: bytesOf(`public${IMAGE_FONT_FILES.spaceGrotesk}`),
  },
  wasm: bytesOf(require_.resolve("@resvg/resvg-wasm/index_bg.wasm")),
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Width and height out of the IHDR chunk, which is always the first one. */
function pngSize(png: Uint8Array): { width: number; height: number } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function expectPng(png: Uint8Array): void {
  expect([...png.slice(0, 8)]).toEqual(PNG_SIGNATURE);
}

const NOW = Date.parse("2026-01-02T00:00:00.000Z");

function makeLeague(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "11111111-1111-4111-8111-111111111111",
    name: "Crypto Clash",
    entry_code: null,
    enrollment_start: "2026-01-01T00:00:00.000Z",
    enrollment_end: "2026-01-03T00:00:00.000Z",
    start_time: "2026-01-03T00:00:00.000Z",
    end_time: "2026-01-10T00:00:00.000Z",
    entry_fee: 500,
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 10,
    prize_pool: "0",
    ...overrides,
  };
}

describe("leagueStats", () => {
  it("names XP for an XP-only league, not a $0 pool", () => {
    const stats = leagueStats(
      summarizeLeague(makeLeague({ entry_fee: 0 }), NOW),
    );
    expect(stats[1]).toEqual({ value: "XP", label: "prize" });
  });

  it("keeps the pool for a paid league", () => {
    const stats = leagueStats(
      summarizeLeague(makeLeague({ prize_pool: "47500000" }), NOW),
    );
    expect(stats[1]?.label).toBe("prize pool");
  });
});

describe("renderLeagueImage", () => {
  it("draws a real 1200x630 PNG for the OG card", async () => {
    const png = await renderLeagueImage(makeLeague(), "card", renderer, NOW);

    expectPng(png);
    expect(pngSize(png)).toEqual({ width: 1200, height: 630 });
    // A frame with a gradient, a wordmark, a title, three stats and two lines
    // of small text cannot compress to less than this. A blank canvas can.
    expect(png.byteLength).toBeGreaterThan(10_000);
  });

  it("draws Farcaster's strict 3:2 for the embed variant", async () => {
    // 1200x800, not a crop of the card: a client crops anything else, which is
    // how a wordmark ends up half-missing in a cast.
    const png = await renderLeagueImage(makeLeague(), "embed", renderer, NOW);

    expectPng(png);
    expect(pngSize(png)).toEqual({ width: 1200, height: 800 });
  });

  it("renders the fallback frame for a league it could not read", async () => {
    // Private, deleted, or the API simply down. A scraper shows a broken-image
    // icon for a 500, on somebody's shared link — so this branch has to draw.
    const png = await renderLeagueImage(null, "card", renderer, NOW);

    expectPng(png);
    expect(pngSize(png)).toEqual({ width: 1200, height: 630 });
    expect(png.byteLength).toBeGreaterThan(10_000);
  });

  it("draws the league's own name, not a template", async () => {
    // The whole point of the feature: two leagues must not share a picture.
    // Byte inequality is the only assertion available without OCR, and it is
    // enough — the name is the only input that differs.
    const first = await renderLeagueImage(
      makeLeague({ name: "Crypto Clash" }),
      "card",
      renderer,
      NOW,
    );
    const second = await renderLeagueImage(
      makeLeague({ name: "Diamond Hands Derby" }),
      "card",
      renderer,
      NOW,
    );

    expect(Buffer.from(second)).not.toEqual(Buffer.from(first));
  });

  it("survives a name that is nothing but emoji", async () => {
    // A league name is player-controlled free text and the OG fonts are latin
    // subsets, so there is no glyph for any of this. satori must fall back
    // rather than throw: an unrenderable name is a plain card, never a 500 —
    // and never a way for a player to break every share of their own league.
    const png = await renderLeagueImage(
      makeLeague({ name: "🏈".repeat(70) }),
      "card",
      renderer,
      NOW,
    );

    expectPng(png);
    expect(pngSize(png)).toEqual({ width: 1200, height: 630 });
  });

  it("initialises the wasm at most once per isolate", async () => {
    // `initWasm` throws "Already initialized" on a second call — it is a
    // module-level latch, not idempotent setup. Every test above has already
    // rendered, so reaching here at all proves the memo holds; this pins it
    // against a future refactor that moves the call inside the render.
    await expect(
      renderLeagueImage(makeLeague(), "card", renderer, NOW),
    ).resolves.toBeInstanceOf(Uint8Array);
  });
});

describe("the satori pin", () => {
  it("stays on 0.32, because 0.33 breaks every render in the Workers runtime", () => {
    // The installed version, not the specifier: the lockfile decides what
    // ships. See "The images are rendered at the edge" in apps/web/CLAUDE.md.
    const installed = JSON.parse(
      readFileSync(require_.resolve("satori/package.json"), "utf8"),
    ) as { version: string };
    expect(installed.version).toMatch(/^0\.32\./);
  });
});
