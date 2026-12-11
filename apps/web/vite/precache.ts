/**
 * Which emitted chunks make up the installable app SHELL — the set the
 * service worker precaches. Two kinds of chunk belong to it:
 *
 *  1. The entry's static import closure: what the browser needs to draw the
 *     first screen. This is also exactly the set index.html modulepreloads.
 *  2. The static closure of every route page `AppRoutes` reaches through
 *     `lazy()` — recognised by its facade module living in `src/pages/`.
 *
 * The second set exists because the precache is the OFFLINE CONTRACT, and it
 * is a different question from first paint. Route-splitting moved the pages
 * off the first-paint waterfall so a first visit downloads less before it
 * renders — but an installed app must still open EVERY screen offline, the
 * way it did when the pages were static imports. A page chunk that fell out
 * of the install payload would turn a cold offline `/profile` into the error
 * boundary. So the pages a visitor's first paint no longer waits for are
 * still installed, behind it, by the service worker.
 *
 * What stays out, on purpose: everything reachable only through the OTHER
 * dynamic imports — the ~2.2MB Privy SDK and the ~200 screens it splits
 * itself into, the Farcaster mini-app SDK, Sentry. Those are useless without
 * the network (they exist to sign someone in or sign a transaction), so
 * precaching them would multiply the install payload for a visitor who only
 * browses; the runtime CacheFirst rule in vite.config.ts picks them up on
 * first use instead. Their facades live in `src/host/` and `src/lib/`, never
 * in `src/pages/`, which is what makes the page test sufficient.
 *
 * Everything is computed from the module graph rather than matched by output
 * filename, so it cannot drift: nothing has to remember a glob when a chunk
 * is renamed, a page is added, or a shared dependency moves between chunks.
 */

/** The slice of Rolldown's OutputChunk this module reads. */
export interface ShellBundleChunk {
  type: "chunk" | "asset";
  isEntry?: boolean;
  /** Static imports only — dynamic ones are listed separately by design. */
  imports?: string[];
  facadeModuleId?: string | null;
}

/** A chunk whose facade is a route page — the modules `AppRoutes` lazy-loads. */
function isPageChunk(chunk: ShellBundleChunk): boolean {
  if (!chunk.facadeModuleId) return false;
  return /[\\/]src[\\/]pages[\\/][^\\/]+\.tsx?$/.test(chunk.facadeModuleId);
}

/**
 * The shell: entry chunks, page chunks, and everything either imports
 * statically.
 */
export function collectShellChunks(
  bundle: Record<string, ShellBundleChunk>,
): Set<string> {
  const shell = new Set<string>();
  const visit = (file: string) => {
    if (shell.has(file)) return;
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") return;
    shell.add(file);
    for (const imported of chunk.imports ?? []) visit(imported);
  };
  for (const [file, chunk] of Object.entries(bundle)) {
    if (chunk.type !== "chunk") continue;
    if (chunk.isEntry || isPageChunk(chunk)) visit(file);
  }
  return shell;
}

/**
 * Should this precache-manifest entry be dropped as lazy?
 *
 * Only JavaScript is ever lazy — CSS, HTML and static assets pass through to
 * whatever the glob decided. `assets/foo-abc.js` in the bundle is
 * `/assets/foo-abc.js` in the manifest, hence the leading-slash strip.
 */
export function isLazyChunkUrl(url: string, shell: Set<string>): boolean {
  if (!url.endsWith(".js")) return false;
  return !shell.has(url.replace(/^\//, ""));
}
