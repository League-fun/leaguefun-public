import { describe, expect, it } from "vitest";
import {
  collectShellChunks,
  isLazyChunkUrl,
  type ShellBundleChunk,
} from "./precache";

/**
 * Build output that never leaves this file, shaped like the cases the real
 * bundle contains: the entry and its static closure, a code-split route page
 * with a shared dependency of its own, and the two kinds of chunk that must
 * stay OUT of the install payload — the wallet SDK behind `src/host/`'s
 * dynamic imports, and a screen the SDK lazily splits out of itself (no
 * facade at all, reached only through the SDK's own import()).
 */
function bundle(): Record<string, ShellBundleChunk> {
  return {
    "assets/index-abc.js": {
      type: "chunk",
      isEntry: true,
      imports: ["assets/vendor-react-abc.js"],
      facadeModuleId: "/repo/apps/web/index.html",
    },
    "assets/vendor-react-abc.js": { type: "chunk", imports: [] },
    "assets/ProfilePage-abc.js": {
      type: "chunk",
      imports: ["assets/useNow-abc.js"],
      facadeModuleId: "/repo/apps/web/src/pages/ProfilePage.tsx",
    },
    "assets/useNow-abc.js": { type: "chunk", imports: [] },
    "assets/PrivyRuntime-abc.js": {
      type: "chunk",
      imports: ["assets/privy-sdk-abc.js"],
      facadeModuleId: "/repo/apps/web/src/host/PrivyRuntime.tsx",
    },
    "assets/privy-sdk-abc.js": { type: "chunk", imports: [] },
    "assets/CaptchaScreen-abc.js": {
      type: "chunk",
      imports: [],
      facadeModuleId: null,
    },
    "assets/index-abc.css": { type: "asset" },
  };
}

describe("the precache shell", () => {
  it("holds the entry closure and the route pages, and nothing lazier", () => {
    const shell = collectShellChunks(bundle());
    expect([...shell].sort()).toEqual([
      "assets/ProfilePage-abc.js",
      "assets/index-abc.js",
      "assets/useNow-abc.js",
      "assets/vendor-react-abc.js",
    ]);
  });

  it("keeps a page's shared dependencies even when the entry never imports them", () => {
    // useNow is reachable only through the page chunk. If the traversal only walked from
    // entries, the page and its dependencies would silently fall out of the install payload,
    // and an installed app opened offline would hit the error boundary on /profile. This is
    // the case that makes page facades a second traversal root.
    const shell = collectShellChunks(bundle());
    expect(shell.has("assets/useNow-abc.js")).toBe(true);
  });

  it("excludes the wallet SDK, even though a host module is its facade", () => {
    // src/host/PrivyRuntime.tsx is a facade too — of a chunk nobody should
    // install. Only src/pages/ facades are shell roots; a lazy boundary that
    // moves into src/pages/ is a routing decision, not an accident.
    const shell = collectShellChunks(bundle());
    expect(shell.has("assets/PrivyRuntime-abc.js")).toBe(false);
    expect(shell.has("assets/privy-sdk-abc.js")).toBe(false);
    expect(shell.has("assets/CaptchaScreen-abc.js")).toBe(false);
  });

  it("only ever drops JavaScript from the manifest", () => {
    // CSS, HTML and images are the glob's decision, not this filter's: the
    // stylesheet is not in the chunk graph at all, and dropping it would
    // strip the shell's styling from the offline app.
    const shell = collectShellChunks(bundle());
    expect(isLazyChunkUrl("/assets/index-abc.css", shell)).toBe(false);
    expect(isLazyChunkUrl("/index.html", shell)).toBe(false);
    expect(isLazyChunkUrl("/assets/privy-sdk-abc.js", shell)).toBe(true);
    // The manifest's leading slash must not defeat the lookup.
    expect(isLazyChunkUrl("/assets/index-abc.js", shell)).toBe(false);
    expect(isLazyChunkUrl("/assets/ProfilePage-abc.js", shell)).toBe(false);
  });
});
