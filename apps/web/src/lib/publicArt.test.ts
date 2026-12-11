import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { leagueCoverUrl } from "@leaguefun/core";
import { describe, expect, it } from "vitest";
import cryptoIcons from "../assets/crypto-icons.json";
import { resolveCoinLogoUrl } from "./cryptoIcon";

/**
 * Every art path the app can produce resolves to a file that is actually in
 * `public/`.
 *
 * The class of bug this catches, which nothing else here can: the paths are
 * STRINGS assembled in four unrelated places — a hand-maintained JSON of 247
 * coin logos, a hashed cover list in `@leaguefun/core`, an onboarding map, and
 * a last-resort filename guess in `cryptoIcon.ts` — and none of them is a
 * module import the bundler would fail on. Miss one during a rename and the
 * app compiles, every unit test passes, `pnpm check` is green, and the only
 * symptom is a broken image in production. `CoinAvatar`'s `onError` fallback
 * makes a missing coin logo look deliberate, which removes even that signal.
 *
 * jsdom does not fetch `src`, so asserting the string is not enough; this
 * checks the filesystem. It runs in vitest (which has real `node:fs`) from the
 * package root — the same footing `host/authRuntime.test.ts` reads source on.
 */

const PUBLIC = join(process.cwd(), "public");

/** `/crypto-icons/btc.webp` → `public/crypto-icons/btc.webp`. */
function onDisk(url: string): boolean {
  return existsSync(join(PUBLIC, url.replace(/^\//, "")));
}

describe("public art paths resolve to real files", () => {
  it("every coin logo in crypto-icons.json exists", () => {
    const records = Object.entries(
      cryptoIcons as Record<string, { image?: string }>,
    );
    // Guards the guard: an empty or truncated JSON would make every
    // assertion below vacuously pass.
    expect(records.length).toBeGreaterThan(200);

    const missing = records
      .filter(([, record]) => record.image && !onDisk(record.image))
      .map(([symbol, record]) => `${symbol} → ${record.image}`);
    expect(missing).toEqual([]);
  });

  it("every league cover the hash can select exists", () => {
    // `leagueCoverUrl` is a hash over the id into a fixed list, so sampling
    // ids until the set stops growing enumerates the whole list without
    // reaching into core's private COVERS array.
    const seen = new Set<string>();
    for (let i = 0; i < 500; i += 1) seen.add(leagueCoverUrl(`league-${i}`));
    expect(seen.size).toBeGreaterThanOrEqual(23);

    expect([...seen].filter((url) => !onDisk(url))).toEqual([]);
  });

  it("every onboarding slide's art exists", () => {
    // `SLIDE_ART` is private to the component and stays that way — widening
    // a module's API for a test is a worse trade than reading the source,
    // which is how `host/authRuntime.test.ts` checks its own invariant.
    const source = readFileSync(
      join(process.cwd(), "src/components/OnboardingCarousel.tsx"),
      "utf8",
    );
    const paths = [...source.matchAll(/"(\/onboarding\/[^"]+)"/g)].map(
      (match) => match[1] as string,
    );
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((url) => !onDisk(url))).toEqual([]);
  });

  it("the last-resort filename guess points at the format on disk", () => {
    // `resolveCoinLogoUrl` invents `/crypto-icons/<id>.<ext>` for a coin the
    // JSON has never heard of. The extension is hardcoded, so it is the one
    // path here that a re-encode can silently strand — it cannot be checked
    // against a real file, only against the convention the directory uses.
    const guess = resolveCoinLogoUrl({ coinId: "a-coin-added-yesterday" });
    expect(guess).toBe("/crypto-icons/a-coin-added-yesterday.webp");

    const known = resolveCoinLogoUrl({ coinId: "bitcoin" });
    expect(known).not.toBeNull();
    expect(known?.endsWith(".webp")).toBe(true);
    expect(onDisk(known as string)).toBe(true);
  });
});
