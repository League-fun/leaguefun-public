import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Scroll cost on a phone (docs/DECISIONS.md, 2026-12-09).
 *
 * 1. Chrome scrolls a page that has an element with a fixed background
 *    attachment on the main thread. On a Seeker that dropped 60% of the
 *    scroll frames. The shell draws its ambient light as a fixed layer
 *    instead (`Layout.tsx`).
 * 2. A glass pane inside another glass pane skips its own blur
 *    (`index.css`). The rule keys on the class that `glass.ts` emits, so a
 *    rename there would turn the rule off with no error.
 */

function repoPath(rel: string): string {
  let dir = process.cwd();
  for (let up = 0; up < 6; up += 1) {
    const candidate = join(dir, rel);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`${rel} not found at or above ${process.cwd()}`);
}

function sources(root: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name))
      out.push(path);
  }
  return out;
}

const FIXED_BACKGROUND = /\bbg-fixed\b|background-attachment\s*:\s*fixed/;

describe("no fixed background attachment", () => {
  const roots = ["apps/web/src", "packages/ui/src", "packages/tokens/src"].map(
    repoPath,
  );

  it("scans real files", () => {
    expect(roots.flatMap(sources).length).toBeGreaterThan(50);
  });

  it("no source sets a fixed background attachment", () => {
    const offenders = roots
      .flatMap(sources)
      .filter((file) => FIXED_BACKGROUND.test(readFileSync(file, "utf8")))
      .map((file) => relative(process.cwd(), file));
    expect(offenders).toEqual([]);
  });
});

// The build keeps only the -webkit- spelling when a rule writes both, and
// Chrome ignores that spelling (docs/DECISIONS.md, 2026-12-09 #3).
describe("hand-written CSS writes only the standard backdrop-filter", () => {
  it("no source writes -webkit-backdrop-filter", () => {
    const offenders = ["apps/web/src", "packages/ui/src", "packages/tokens/src"]
      .map(repoPath)
      .flatMap(sources)
      .filter((file) => file.endsWith(".css"))
      .filter((file) =>
        readFileSync(file, "utf8").includes("-webkit-backdrop-filter"),
      )
      .map((file) => relative(process.cwd(), file));
    expect(offenders).toEqual([]);
  });
});

describe("a nested glass pane skips its blur", () => {
  const indexCss = readFileSync(repoPath("apps/web/src/index.css"), "utf8");
  const glass = readFileSync(repoPath("packages/ui/src/glass.ts"), "utf8");
  const cardShell = readFileSync(
    repoPath("packages/ui/src/LeagueCardShell.tsx"),
    "utf8",
  );

  it("index.css holds the rule, and it spares positioned panes and dialogs", () => {
    expect(indexCss).toMatch(
      /\.backdrop-blur-glass\s+\.backdrop-blur-glass:not\(\.absolute\):not\(\.fixed\):not\(\.sticky\):not\(\s*\[role="dialog"\]\s*\)\s*\{\s*backdrop-filter:\s*none;/,
    );
  });

  it("the panes emit the class the rule keys on", () => {
    expect(glass).toContain('"backdrop-blur-glass ');
    expect(cardShell).toContain('"backdrop-blur-glass ');
  });
});
