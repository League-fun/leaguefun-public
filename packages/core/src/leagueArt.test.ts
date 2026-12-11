import { describe, expect, it } from "vitest";
import { leagueCoverUrl, pickCover } from "./leagueArt.ts";

/** The frozen sixteen, rebuilt because the real array is private. */
const LEGACY = Array.from({ length: 16 }, (_, i) => `${i + 1}.webp`);

/** A wave of K new covers. */
const added = (count: number) =>
  Array.from({ length: count }, (_, i) => `${17 + i}.webp`);

/** Enough ids that a 1-in-20 effect shows rather than hiding in the noise. */
const ids = (count: number) =>
  Array.from({ length: count }, (_, i) => `league-${i}`);

describe("leagueCoverUrl", () => {
  it("is deterministic — the same league always gets the same art", () => {
    const id = "138657a7-f338-447b-9ffb-cce5d89d8c09";
    expect(leagueCoverUrl(id)).toBe(leagueCoverUrl(id));
  });

  it("always resolves to a real cover path", () => {
    for (const id of [
      "",
      "a",
      "l1",
      "did:privy:x",
      "üñïçø∂é",
      "9".repeat(64),
    ]) {
      expect(leagueCoverUrl(id)).toMatch(
        /^\/cover\/(?:[1-9]|1\d|2[0-3])\.webp$/,
      );
    }
  });

  it("spreads different leagues across the set rather than clustering", () => {
    const used = new Set(ids(96).map(leagueCoverUrl));
    // 96 leagues over 23 covers: a hash worth having uses most of them.
    expect(used.size).toBeGreaterThanOrEqual(18);
  });

  it("uses the full range of 23 covers, including the added 17–23", () => {
    // Art that is on disk, listed and unreachable looks identical to art that
    // works, and the regex above accepts either.
    const used = new Set(ids(400).map(leagueCoverUrl));
    for (let n = 1; n <= 23; n += 1) {
      expect(used).toContain(`/cover/${n}.webp`);
    }
  });

  it("shows a league its original cover or new art, never a third thing", () => {
    // The split, checked against the real lists rather than synthetic ones. A
    // league on 5.webp still comes up 5.webp, or is on one of 17-23.
    // `before` reimplements the unsplit mapping, which exists only in what
    // live leagues are showing.
    const before = (leagueId: string) => {
      let hash = 0;
      for (let i = 0; i < leagueId.length; i += 1) {
        hash = (hash * 31 + leagueId.charCodeAt(i)) >>> 0;
      }
      return `/cover/${LEGACY[hash % LEGACY.length]}`;
    };
    const ADDED = Array.from({ length: 7 }, (_, i) => `/cover/${17 + i}.webp`);

    const sample = [...ids(2000), "", "üñïçø∂é", "did:privy:x"];
    let moved = 0;
    for (const id of sample) {
      const now = leagueCoverUrl(id);
      if (now === before(id)) continue;
      expect(ADDED, `${id} moved to ${now}, which is not new art`).toContain(
        now,
      );
      moved += 1;
    }

    // With nothing moving the loop proves nothing. Seven of 23 covers are new,
    // so ~30% of leagues move.
    expect(moved).toBeGreaterThan(sample.length * 0.2);
    expect(moved).toBeLessThan(sample.length * 0.45);
  });
});

describe("adding cover art is additive, not a reshuffle", () => {
  it("never moves a league from one legacy cover to another", () => {
    const sample = ids(3000);
    const base = new Map(sample.map((id) => [id, pickCover(id, LEGACY, [])]));

    for (const count of [1, 2, 3, 4, 8, 16, 40]) {
      const wave = added(count);
      for (const id of sample) {
        const now = pickCover(id, LEGACY, wave);
        // Untouched, or on a new cover. A different legacy cover is the
        // failure this catches.
        if (now !== base.get(id)) expect(wave).toContain(now);
      }
    }
  });

  it("hands a league back to its original cover when a later wave drops it", () => {
    // The invariant is permanent, not per-wave: a league promoted at K and not
    // at K' returns to its own cover, never a different one.
    const sample = ids(3000);
    for (const id of sample) {
      const home = pickCover(id, LEGACY, []);
      for (const count of [1, 5, 12]) {
        const now = pickCover(id, LEGACY, added(count));
        if (!added(count).includes(now as string)) expect(now).toBe(home);
      }
    }
  });

  it("actually promotes leagues, at roughly K/(16+K)", () => {
    // A `pickCover` that ignored `added` would satisfy the two tests above
    // vacuously.
    const sample = ids(4000);
    for (const count of [1, 4, 16]) {
      const wave = added(count);
      const promoted = sample.filter((id) =>
        wave.includes(pickCover(id, LEGACY, wave) as string),
      ).length;

      const expected = (sample.length * count) / (LEGACY.length + count);
      expect(promoted).toBeGreaterThan(expected * 0.75);
      expect(promoted).toBeLessThan(expected * 1.25);
    }
  });

  it("spreads leagues evenly over the grown set", () => {
    // Promotion reads a different slice of the same hash than the legacy index
    // does, and disjoint bits are not automatically independent.
    const wave = added(4);
    const all = [...LEGACY, ...wave];
    const counts = new Map<string, number>(all.map((file) => [file, 0]));

    const sample = ids(8000);
    for (const id of sample) {
      const file = pickCover(id, LEGACY, wave) as string;
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }

    const even = sample.length / all.length;
    for (const [file, count] of counts) {
      // Deterministic ids, so these bounds cannot flake: ±20% on a draw that
      // measures within ±10%.
      expect(count, `${file} got ${count}, expected ~${even}`).toBeGreaterThan(
        even * 0.8,
      );
      expect(count, `${file} got ${count}, expected ~${even}`).toBeLessThan(
        even * 1.2,
      );
    }
  });
});
