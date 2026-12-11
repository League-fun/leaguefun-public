/**
 * League cover art selection. The API has no cover column, so the image is
 * derived from the league id: the same league gets the same art on every
 * device and reload, with no request and no state. The hash matches the
 * deployed app's, so a live league keeps the art players know it by.
 *
 * The list is split in two because `hash % n` moves every index when n
 * changes: growing one set from 16 to 20 repaints every card on the site.
 * `LEGACY_COVERS` keeps its own frozen array and its own `% 16`, and a
 * disjoint slice of the same hash decides only whether a league shows newer
 * art instead. That buys a permanent invariant:
 *
 *   A league's `LEGACY_COVERS` cover is fixed. Adding art can only swap a
 *   league between that one cover and a newer one.
 *
 * A wave of K new covers repaints K/(16+K) of leagues and leaves the rest
 * untouched. `leagueArt.test.ts` asserts this for arbitrary K.
 */

/**
 * The original sixteen, in their original order. WebP at 1200x675: the hero
 * band renders at most ~400 CSS px across, so 1200 covers a DPR-3 phone. See
 * apps/web/scripts/optimize-images.sh.
 *
 * This array is frozen. Its indices are the mapping, so reordering, removing
 * or inserting an entry repaints live leagues. New art goes in `ADDED_COVERS`.
 */
const LEGACY_COVERS = [
  "1.webp",
  "2.webp",
  "3.webp",
  "4.webp",
  "5.webp",
  "6.webp",
  "7.webp",
  "8.webp",
  "9.webp",
  "10.webp",
  "11.webp",
  "12.webp",
  "13.webp",
  "14.webp",
  "15.webp",
  "16.webp",
] as const;

/**
 * Art beyond `LEGACY_COVERS`. Append only, same encoding. Empty is a valid
 * state: `total` is then 16, the promotion branch is unreachable, and every
 * league resolves through `% 16`.
 */
const ADDED_COVERS: readonly string[] = [
  "17.webp",
  "18.webp",
  "19.webp",
  "20.webp",
  "21.webp",
  "22.webp",
  "23.webp",
];

/**
 * djb2-style rolling hash. It must stay deterministic across reloads, so
 * nothing time- or order-dependent may enter it.
 */
function hash32(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return hash;
}

/**
 * Murmur3's finalizer (`fmix32`), which draws the promotion decision out of
 * the same hash that fixes the legacy index.
 *
 * It must be a real avalanche step, not another slice of `hash32`: djb2's high
 * bits stay correlated mod an even divisor, so `(hash >>> 8) % total` is
 * uniform for UUIDs and badly skewed for sequential ids. Real league ids are
 * UUIDs, so that skew hides in production and shows on every fixture and seed
 * id. `fmix32` is uniform on both, and is a bijection, so it cannot merge two
 * ids the base hash separated.
 */
function mix32(value: number): number {
  let hash = value >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * The cover filename for a league, given the two lists. Returns `undefined`
 * only when both lists are empty.
 *
 * Exported so `leagueArt.test.ts` can vary `added` and assert the growth
 * invariant, which `leagueCoverUrl` alone cannot show. It stays out of the
 * package's public API (`src/index.ts` exports only `leagueCoverUrl`), so no
 * caller picks its own art.
 */
export function pickCover(
  leagueId: string,
  legacy: readonly string[],
  added: readonly string[],
): string | undefined {
  const hash = hash32(leagueId);
  const total = legacy.length + added.length;
  if (total === 0) return undefined;

  // Two decisions, one hash, and only one may move. The legacy index is the
  // raw `hash % legacy.length` read below. Promotion comes from the avalanched
  // copy, which is free to depend on `total`. Salting the id and re-hashing
  // does not work: djb2 over a common prefix and same-length ids reduces to a
  // constant offset mod 16, which rotates the mapping this holds still.
  const draw = mix32(hash) % total;
  if (draw >= legacy.length) return added[draw - legacy.length];

  // `draw < legacy.length` here, so the modulo is safe.
  // `noUncheckedIndexedAccess` still widens the result, hence the
  // `string | undefined` return type rather than an unreachable guard.
  return legacy[hash % legacy.length];
}

/** The cover path for a league id, e.g. `/cover/7.webp`. */
export function leagueCoverUrl(leagueId: string): string {
  const file =
    pickCover(leagueId, LEGACY_COVERS, ADDED_COVERS) ?? LEGACY_COVERS[0];
  return `/cover/${file}`;
}
