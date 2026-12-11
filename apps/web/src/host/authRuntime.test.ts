import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { readSessionHint, writeSessionHint } from "./authRuntime";

// vitest runs from the package root, and `import.meta.url` is not a file URL
// under the jsdom environment this suite shares with the component tests.
const srcRoot = join(process.cwd(), "src");

/** Every shippable module — tests are not in the bundle and cannot be. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

/** An import OF the SDK, not a mention of it in prose. */
const IMPORTS_PRIVY = /(?:from\s*|import\s*\(\s*)["']@privy-io\/react-auth["']/;

/**
 * One static import of the Privy SDK anywhere on the entry's path puts 2.2MB
 * back in the first-paint waterfall, and nothing else in the build fails: the
 * app still works, three times heavier. This is the check that notices.
 */
describe("the Privy SDK stays behind a dynamic import", () => {
  it("is imported by exactly one module, and that module is lazily loaded", () => {
    const importers = sourceFiles(srcRoot)
      .filter((path) => IMPORTS_PRIVY.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(srcRoot.length + 1));

    expect(importers).toEqual(["host/PrivyRuntime.tsx"]);

    const runtime = readFileSync(
      join(srcRoot, "host", "authRuntime.ts"),
      "utf8",
    );
    expect(runtime).toContain('import("./PrivyRuntime")');
  });

  it("is not reachable from useAuth, which every page imports", async () => {
    // If AuthProvider pulled the SDK in, importing it here would evaluate the
    // SDK's module graph, which needs a browser jsdom does not have, and the
    // build would put it on the entry chunk.
    const authModule = await import("./AuthProvider");
    expect(typeof authModule.useAuth).toBe("function");
    // 30s, not the 5s default: this evaluates AuthProvider's whole module
    // graph, v8-instrumented under `test:cov` while turbo runs four other
    // packages' coverage alongside it, which times out at 5000ms. The
    // assertion is structural, so wall-clock is incidental to it.
  }, 30_000);
});

describe("the session hint", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("reports no session on a device that has never signed in", () => {
    expect(readSessionHint()).toBeNull();
  });

  it("round-trips the DID so a restore knows who it is restoring", () => {
    writeSessionHint("did:privy:abc123");
    expect(readSessionHint()).toEqual({ did: "did:privy:abc123" });
  });

  it("suppresses the fallback sniff once Privy has answered 'signed out'", () => {
    // A leftover token from an expired session. Without the explicit
    // signed-out marker it re-triggers the 630KB load on every visit.
    window.localStorage.setItem("privy:token", "stale");
    expect(readSessionHint()).toEqual({ did: null });

    writeSessionHint(null);
    expect(readSessionHint()).toBeNull();
  });

  it("restores a session that predates the marker, from Privy's own storage", () => {
    window.localStorage.setItem("privy:refresh_token", "carried-over");
    expect(readSessionHint()).toEqual({ did: null });
  });
});
