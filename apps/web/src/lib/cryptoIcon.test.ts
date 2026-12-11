import { describe, expect, it } from "vitest";
import { resolveCoinLogoUrl } from "./cryptoIcon";

describe("resolveCoinLogoUrl", () => {
  it("resolves id, alias, then symbol, then a guessed path", () => {
    const rows: [
      string,
      Parameters<typeof resolveCoinLogoUrl>[0],
      string | null,
    ][] = [
      [
        "a known CoinGecko id",
        { coinId: "bitcoin", symbol: "BTC" },
        "/crypto-icons/bitcoin.webp",
      ],
      [
        "the id in any case",
        { coinId: "BITCOIN", symbol: "BTC" },
        "/crypto-icons/bitcoin.webp",
      ],
      [
        "an RWA token",
        { coinId: "monad", symbol: "MON" },
        "/new_crypto/monad.webp",
      ],
      // "edge" is the backend id; "definitive" is the curated id.
      [
        "an id alias",
        { coinId: "edge", symbol: "EDGE" },
        "/new_crypto/definitive.webp",
      ],
      [
        "the symbol when the id misses",
        { coinId: "some-unlisted-id", symbol: "ETH" },
        "/crypto-icons/ethereum.webp",
      ],
      [
        "a guess for an id absent from the JSON",
        { coinId: "brand-new-coin", symbol: "ZZZZ" },
        "/crypto-icons/brand-new-coin.webp",
      ],
      ["nothing for no input", {}, null],
      ["nothing for null id and symbol", { coinId: null, symbol: null }, null],
      ["nothing for empty id and symbol", { coinId: "", symbol: "" }, null],
    ];
    for (const [name, input, want] of rows) {
      expect(resolveCoinLogoUrl(input), name).toBe(want);
    }
  });

  it("falls back case-insensitively to a mixed-case JSON key (the real 'BUILDon' entry)", () => {
    // crypto-icons.json keys this entry "BUILDon", so the uppercased lookup
    // misses it.
    expect(
      resolveCoinLogoUrl({ coinId: "some-unlisted-id", symbol: "buildon" }),
    ).toBe("/crypto-icons/build-on.webp");
    expect(
      resolveCoinLogoUrl({ coinId: "some-unlisted-id", symbol: "BUILDON" }),
    ).toBe("/crypto-icons/build-on.webp");
  });

  it("rejects a path-traversal-looking coinId for the last-resort guess", () => {
    expect(resolveCoinLogoUrl({ coinId: "../x", symbol: null })).toBeNull();
    expect(resolveCoinLogoUrl({ coinId: "a/b", symbol: null })).toBeNull();
  });
});
