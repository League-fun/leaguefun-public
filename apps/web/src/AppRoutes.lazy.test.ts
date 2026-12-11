import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// `import.meta.url` is not a file URL under the jsdom environment this suite
// shares with the component tests, so the package root anchors the lookup.
const srcRoot = join(process.cwd(), "src");
const routesSource = readFileSync(join(srcRoot, "AppRoutes.tsx"), "utf8");

/**
 * The pages a first paint always needs: `/` and `/leagues` open every session,
 * and `/join?ref=CODE` is how every referral arrives, always on a cold first
 * visit, so lazy it would pay two chunk fetches in series before a sign-in
 * screen could mount. Everything else waits for its route.
 *
 * Growing this list is a first-paint budget decision — read AppRoutes.tsx's
 * header first.
 */
const EAGER_PAGES = ["HomePage", "JoinPage", "LeaguesPage", "LoginPage"];

/** Discovered, not listed: a new page cannot dodge the decision below. */
const pageNames = readdirSync(join(srcRoot, "pages"))
  .filter((file) => /^[A-Z][A-Za-z]*Page\.tsx$/.test(file))
  .map((file) => file.replace(/\.tsx$/, ""));

/** `import { XPage } from "./pages/XPage"` — the eager form. */
function staticImportOf(page: string): RegExp {
  return new RegExp(`from\\s*["']\\./pages/${page}["']`);
}

/** `import("./pages/XPage")` — the lazy form. */
function dynamicImportOf(page: string): RegExp {
  return new RegExp(`import\\(\\s*["']\\./pages/${page}["']\\s*\\)`);
}

/** Every shippable module — tests are not in the bundle and cannot be. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

/**
 * The regression test for the route split, and the sibling of
 * `authRuntime.test.ts` and `miniapp.test.ts`.
 *
 * A page that quietly becomes a static import rejoins the entry's closure, and
 * nothing else in the build fails: the app works, it is only heavier for every
 * visitor. Checked in both directions, because an eager page going lazy is a
 * regression too — the first screen would pay a second round trip before it
 * could render anything.
 */
describe("the route table's code-splitting boundary", () => {
  it("covers every page in src/pages, so a new page must pick a side", () => {
    // Canaries, so an accidentally-emptied directory cannot vacuously pass.
    expect(pageNames).toContain("HomePage");
    expect(pageNames).toContain("DraftPage");
    for (const page of pageNames) {
      const routed =
        staticImportOf(page).test(routesSource) ||
        dynamicImportOf(page).test(routesSource);
      expect(routed, `${page} is not imported by AppRoutes at all`).toBe(true);
    }
  });

  it("keeps the first-paint pages static and every other page lazy", () => {
    for (const page of pageNames) {
      const eager = EAGER_PAGES.includes(page);
      expect(
        staticImportOf(page).test(routesSource),
        eager
          ? `${page} is on the first-paint path and must stay a static import`
          : `${page} has become a static import — it rejoins the entry chunk`,
      ).toBe(eager);
      expect(
        dynamicImportOf(page).test(routesSource),
        eager
          ? `${page} is lazy — the first screen now waits on a second fetch`
          : `${page} lost its import() — the lazy() wrapper must be broken`,
      ).toBe(!eager);
    }
  });

  it("is not bypassed by a static page import anywhere else in the app", () => {
    // A component importing a page directly merges that page into its own
    // chunk, likely the entry, and the route table stops deciding anything.
    // AppRoutes must stay the only importer.
    const importers = sourceFiles(srcRoot).filter((path) =>
      /from\s*["'][^"']*\/pages\/[A-Z][A-Za-z]*Page["']/.test(
        readFileSync(path, "utf8"),
      ),
    );
    expect(importers).toEqual([join(srcRoot, "AppRoutes.tsx")]);
  });
});
