import { DEFAULT_PFP_INDEX } from "@leaguefun/core";

/**
 * Resolves a `pfp_index` to one of the 10 preset mascot images in
 * `public/player/`. The list is 1-indexed, matching the backend column and
 * `@leaguefun/core`'s `DEFAULT_PFP_INDEX` (1 = ROBBO), so a freshly registered
 * player resolves to the first mascot with no migration.
 *
 * Like `cryptoIcon.ts`, this only resolves a path. An index outside 1..10
 * resolves to `null` and the caller falls back to the generated initial circle
 * (`@leaguefun/ui`'s `Avatar`).
 */

export interface PlayerMascot {
  /** 1-indexed, matching the backend's `pfp_index` column. */
  index: number;
  /** The mascot's in-game name, used as the picker's label. */
  name: string;
  /** `/player/...` — served from `apps/web/public/player/`. */
  url: string;
}

const PLAYER_MASCOT_FILES = [
  ["ROBBO", "Player_icon01_ROBBO.png"],
  ["SATOSHI", "Player_icon02_SATOSHI.png"],
  ["WIZZER", "Player_icon03_WIZZER.png"],
  ["EVA", "Player_icon04_EVA.png"],
  ["CAP", "Player_icon05_CAP.png"],
  ["LELLOTHEALIEN", "Player_icon06_LELLOTHEALIEN.png"],
  ["ASTRONAUT", "Player_icon07_ASTRONAUT.png"],
  ["SKIBIDI", "Player_icon08_SKIBIDI.png"],
  ["NINJA", "Player_icon09_NINJA.png"],
  ["PYRAMID", "Player_icon10_PYRAMID.png"],
] as const;

/** The 10 mascots, in `pfp_index` order. `DEFAULT_PFP_INDEX` (1) is ROBBO. */
export const PLAYER_MASCOTS: readonly PlayerMascot[] = PLAYER_MASCOT_FILES.map(
  ([name, file], position) => ({
    index: position + 1,
    name,
    url: `/player/${file}`,
  }),
);

let byIndex: Map<number, string> | null = null;

function mascotIndex(): Map<number, string> {
  if (byIndex) return byIndex;
  byIndex = new Map(PLAYER_MASCOTS.map((mascot) => [mascot.index, mascot.url]));
  return byIndex;
}

/**
 * Resolves `pfp_index` to a mascot image path, or `null` outside the 10-mascot
 * set. The backend only validates `pfp_index >= 0`, so an out-of-range value
 * is expected input, not a bug.
 */
export function resolvePlayerMascotUrl(
  pfpIndex: number | null | undefined,
): string | null {
  if (typeof pfpIndex !== "number" || !Number.isInteger(pfpIndex)) {
    return null;
  }
  return mascotIndex().get(pfpIndex) ?? null;
}

/** ROBBO — the mascot a freshly registered player (`DEFAULT_PFP_INDEX`) gets. */
export const DEFAULT_PLAYER_MASCOT_URL =
  resolvePlayerMascotUrl(DEFAULT_PFP_INDEX);
