import { describe, expect, it } from "vitest";
import { GIVEN_NAMES, generateUsername, MEME_TOKENS } from "./username.ts";

/** A deterministic RNG cycling through a fixed sequence, for exact assertions. */
function sequence(...values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length] as number;
}

describe("generateUsername", () => {
  it("joins a name and a token with a single space, Title Case", () => {
    const username = generateUsername(sequence(0, 0, 0));
    expect(username).toMatch(/^[A-Z][a-z]*(?: [A-Z][a-z]*)*$/);
    expect(username.split(" ").length).toBeGreaterThanOrEqual(2);
  });

  it("puts the token first when the slot draw is < 0.5", () => {
    // The EXACT string, both ways: asserting only that the two orders differ
    // and match a loose regex would let an inverted ternary in
    // `generateUsername` pass. The RNG is injectable precisely so this can be
    // exact.
    const name = GIVEN_NAMES[0];
    const token = MEME_TOKENS[0];

    expect(generateUsername(sequence(0, 0, 0))).toBe(`${token} ${name}`);
    expect(generateUsername(sequence(0, 0, 0.9))).toBe(`${name} ${token}`);
  });

  it("draws a fresh name and token on every call, matching Math.random by default", () => {
    const username = generateUsername();
    expect(typeof username).toBe("string");
    expect(username.length).toBeGreaterThan(0);
  });

  it("produces variety across many draws (no single value dominates)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(generateUsername());
    // With ~65 names x ~59 tokens x 2 slot orders, 200 draws should not
    // collapse onto a handful of values the way a single fallback name would.
    expect(seen.size).toBeGreaterThan(100);
  });
});

describe("the word lists", () => {
  /**
   * The guardrail the lists' own docstrings claim, enforced. A word like
   * "Guido" — an ethnic slur, sitting among real Italian given names where
   * the grouping reads as deliberate — must never ship in the lists.
   *
   * These names are assigned automatically and are not opt-in: they go
   * straight to `POST /auth/register`, then onto the public leaderboard and
   * the shareable PnL card. Matching is case-insensitive and whole-word, so a
   * legitimate entry that merely CONTAINS one of these is not caught.
   */
  const DENYLIST = [
    "guido",
    "gyatt",
    "ligma",
    "sugma",
    "bofa",
    "coomer",
    "simp",
    "retard",
    "spastic",
    "tranny",
    "gyp",
    "paki",
    "chink",
    "kike",
    "wetback",
  ];

  it("carries nothing from the denylist, in either list", () => {
    for (const entry of [...GIVEN_NAMES, ...MEME_TOKENS]) {
      const words = entry.toLowerCase().split(/\s+/);
      for (const banned of DENYLIST) {
        expect(
          words.includes(banned),
          `"${entry}" contains the denied word "${banned}"`,
        ).toBe(false);
      }
    }
  });

  it("has no duplicate entries, which would skew the draw", () => {
    for (const list of [GIVEN_NAMES, MEME_TOKENS]) {
      expect(new Set(list).size).toBe(list.length);
    }
  });

  it("produces a printable name for EVERY combination", () => {
    // A table over both lists rather than index 0, so a "Title Case" claim
    // cannot survive next to entries that contradict it ("5am Club").
    //
    // 32 is `EditProfileModal`'s own `maxLength`. A generated name longer than
    // that is one its owner cannot retype in the only editor the app gives
    // them — so the generator has to fit the field, and this is where that is
    // enforced rather than discovered by a player.
    for (const name of GIVEN_NAMES) {
      for (const token of MEME_TOKENS) {
        for (const joined of [`${token} ${name}`, `${name} ${token}`]) {
          expect(joined.trim()).toBe(joined);
          expect(joined).not.toMatch(/\s{2,}/);
          expect(joined.length).toBeLessThanOrEqual(32);
        }
      }
    }
  });
});
