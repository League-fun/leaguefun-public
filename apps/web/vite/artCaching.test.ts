import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every directory of raster art in `public/` is CLASSIFIED, and the shell's
 * share of it is bounded.
 *
 * Two failure modes, opposite directions, one root cause: `manifestTransforms`
 * filters only `.js`, so the shell computation in `vite/precache.ts` has no
 * say over a single image. What an image does is decided entirely by whether
 * `globPatterns` matches its extension and whether `globIgnores` excludes its
 * directory — two lists nothing checks against the directory tree.
 *
 *   OUT, with nowhere to go. `globPatterns` deliberately omits `.webp`, which
 *   is what makes the extension the shell/art boundary. Re-encoding an asset
 *   removes it from the install SILENTLY, and if no `runtimeCaching` rule
 *   covers it the result is not "cached later" but "never cached at all".
 *
 *   IN, unnoticed. `globPatterns` still matches `png`, so any new
 *   `public/foo/*.png` joins the install payload by default, at any size,
 *   with no decision recorded anywhere — a directory of coin logos can become
 *   most of the install while the config still describes a ~1MB precache.
 *
 * So a directory must be exactly one of: SHELL (allowlisted below, inside a
 * byte budget), globIgnored, or covered by a runtime rule. "It is only 34KB"
 * is not a classification.
 *
 * Reading the config as text, rather than importing it, follows
 * `host/authRuntime.test.ts`: the assertion is about what the source SAYS,
 * and evaluating the config would need a full Vite environment to answer a
 * question that is textual.
 */

const CONFIG = readFileSync(join(process.cwd(), "vite.config.ts"), "utf8");
const PUBLIC = join(process.cwd(), "public");

const RASTER = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"];

/**
 * Raster art that genuinely belongs in the install payload, and why.
 *
 * `icons` is the PWA icon set — an installed app has to draw its own launcher
 * icon offline, so it cannot be runtime-cached. `player` and `position` are
 * app chrome on the two screens an installed app opens first: the avatar in
 * the header and the rank plates on the standings.
 *
 * The budget is the point. Without it this list would be the same silent
 * default `globPatterns` already is, one indirection further away — anyone
 * could drop 2MB into `player/` and every test here would still pass.
 */
const SHELL_ART = ["icons", "player", "position"];

/** Measured at 252KB across the three, 211KB of it the icon set. The budget
 * stays at 288KB, so growth is loud. */
const SHELL_ART_BUDGET_BYTES = 288 * 1024;

/** Raster files anywhere under `public/<dir>`, recursively. */
function rasterFiles(dir: string): string[] {
  const walk = (path: string): string[] =>
    readdirSync(path).flatMap((entry) => {
      const child = join(path, entry);
      if (statSync(child).isDirectory()) return walk(child);
      return RASTER.some((ext) => entry.toLowerCase().endsWith(ext))
        ? [child]
        : [];
    });
  return walk(join(PUBLIC, dir));
}

/** Top-level `public/` directories holding raster art at any depth. */
function artDirs(): string[] {
  return readdirSync(PUBLIC).filter(
    (entry) =>
      statSync(join(PUBLIC, entry)).isDirectory() &&
      rasterFiles(entry).length > 0,
  );
}

/** Directories `globIgnores` keeps out of the precache. */
function globIgnored(): Set<string> {
  const block = CONFIG.match(/globIgnores:\s*\[([^\]]*)\]/)?.[1] ?? "";
  return new Set(
    [...block.matchAll(/"([^"/]+)\/\*\*"/g)].map((m) => m[1] as string),
  );
}

/** Directories some `runtimeCaching` urlPattern claims. */
function runtimeCached(): Set<string> {
  return new Set(
    [...CONFIG.matchAll(/startsWith\("\/([^/"]+)\/"\)/g)].map(
      (m) => m[1] as string,
    ),
  );
}

describe("raster art in public/ is classified, not defaulted", () => {
  it("globPatterns omits webp, which is what makes the boundary a boundary", () => {
    const globs = CONFIG.match(/globPatterns:\s*\[([^\]]*)\]/)?.[1] ?? "";
    expect(globs).not.toContain("webp");
    // Guards the guard: a renamed key would make every assertion vacuous.
    expect(globs).toContain("js");
  });

  it("gives every directory of raster art exactly one home", () => {
    const dirs = artDirs();
    // The art exists. Without this, an empty public/ would pass silently.
    expect(dirs.length).toBeGreaterThan(5);

    const ignored = globIgnored();
    const runtime = runtimeCached();
    const unclassified = dirs.filter(
      (dir) =>
        !SHELL_ART.includes(dir) && !ignored.has(dir) && !runtime.has(dir),
    );

    expect(
      unclassified,
      "these public/ directories hold raster art with no decision behind it — " +
        "add a runtimeCaching rule, a globIgnores entry, or SHELL_ART above",
    ).toEqual([]);
  });

  it("keeps the shell's raster share inside its budget", () => {
    const bytes = SHELL_ART.flatMap(rasterFiles).reduce(
      (total, file) => total + statSync(file).size,
      0,
    );
    expect(
      bytes,
      `SHELL_ART is ${Math.round(bytes / 1024)}KB and ships with every ` +
        "install. Re-encode it, move a directory to runtimeCaching, or raise " +
        "the budget deliberately — do not raise it to make this pass.",
    ).toBeLessThanOrEqual(SHELL_ART_BUDGET_BYTES);
  });

  it("does not allowlist a directory that no longer exists", () => {
    // A stale SHELL_ART entry would quietly shrink the measured budget and
    // hide the growth it exists to catch.
    const present = readdirSync(PUBLIC);
    expect(SHELL_ART.filter((dir) => !present.includes(dir))).toEqual([]);
  });
});
