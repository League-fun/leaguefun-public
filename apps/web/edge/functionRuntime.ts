import {
  IMAGE_FONT_FILES,
  type ImageFonts,
  type ImageRenderer,
} from "./leagueImage";
import type { HandlerDeps, PagesEnv } from "./ogHandler";
import { matchLeagueImageRoute } from "./pageMeta";

/**
 * The one piece of `functions/[[path]].ts` worth testing, kept out of it.
 *
 * A Cloudflare Pages Function file is pure wiring by convention in this repo
 * (see that file, and `apps/admin/functions/api/[[path]].ts`), because nothing
 * under `functions/` can be imported by a unit test. What lives here is the
 * only decision the Function makes: assemble the {@link ImageRenderer} the
 * league image needs, ONCE per isolate, and never let a failure to do so touch
 * a page request.
 *
 * ## Why the fonts are fetched rather than imported
 *
 * They are static assets the deploy already publishes (`public/fonts/og/`), so
 * `env.ASSETS.fetch` reads them from the same edge storage that serves them to
 * the public — no second copy, no 43KB of base64 in the Worker bundle, and a
 * font replaced in `public/` is a font the Function uses on the next deploy
 * with no code change. The wasm is different: it is a MODULE, not bytes, and
 * Cloudflare's bundler wants it imported so it can be instantiated at isolate
 * start. Hence `import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm"` in
 * the Function and a plain parameter here.
 *
 * ## Per isolate, not per request
 *
 * An isolate serves many requests. Two asset fetches and a wasm instantiation
 * per unfurl would dwarf the render itself, so the promise is memoised; a
 * FAILURE clears the memo, so a deploy that raced the asset upload recovers on
 * the next request instead of serving broken images until the isolate recycles.
 */

let fontsPromise: Promise<ImageFonts> | null = null;

async function fetchFont(
  env: PagesEnv,
  base: string,
  path: string,
): Promise<ArrayBuffer> {
  const response = await env.ASSETS.fetch(new Request(new URL(path, base)));
  if (!response.ok) {
    throw new Error(
      `font ${path} is not in the asset layer (${response.status})`,
    );
  }
  return response.arrayBuffer();
}

function loadFonts(env: PagesEnv, base: string): Promise<ImageFonts> {
  if (fontsPromise === null) {
    fontsPromise = Promise.all([
      fetchFont(env, base, IMAGE_FONT_FILES.unbounded),
      fetchFont(env, base, IMAGE_FONT_FILES.spaceGrotesk),
    ])
      .then(([unbounded, spaceGrotesk]) => ({ unbounded, spaceGrotesk }))
      .catch((error: unknown) => {
        fontsPromise = null;
        throw error;
      });
  }
  return fontsPromise;
}

/**
 * The deps one request runs with.
 *
 * Only an IMAGE request is handed a renderer. Every page navigation goes
 * through this same call, and the first one on a fresh isolate would otherwise
 * wait on two font fetches it has no use for — the page rewrite draws nothing.
 * The route check is the same `matchLeagueImageRoute` the handler applies, so
 * the two cannot disagree about which requests need fonts.
 *
 * A renderer that cannot be assembled resolves to `undefined` rather than
 * rejecting: a missing font must not turn a request into a 500 here.
 * `handleLeagueImageRequest` turns the absent renderer into its own 500, on
 * the image request alone.
 */
export async function edgeDeps(
  request: Request,
  env: PagesEnv,
  wasm: ImageRenderer["wasm"],
  cache?: HandlerDeps["cache"],
): Promise<HandlerDeps> {
  if (matchLeagueImageRoute(new URL(request.url).pathname) === null) {
    return { cache };
  }
  try {
    return {
      renderer: { fonts: await loadFonts(env, request.url), wasm },
      cache,
    };
  } catch {
    return { cache };
  }
}

/** Test seam: forget the memoised fonts so a suite can exercise a cold isolate. */
export function resetFontsForTests(): void {
  fontsPromise = null;
}
