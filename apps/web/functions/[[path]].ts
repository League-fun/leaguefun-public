/**
 * Pages Function route for every navigable page on the web host, plus the
 * per-league share images at `/og/league/<id>/{card,embed}.png`.
 *
 * `[[path]]` is Cloudflare's multi-segment matcher; combined with
 * `_routes.json`'s `include` list (emitted by `vite/pageMeta.ts` from the
 * SAME route table this handler reads) it is invoked ONLY for page
 * navigations and image requests — never for `/assets/*`, covers, fonts or
 * the service worker — so a Function cost is paid once per page view, not
 * once per file.
 *
 * Deliberately nothing but wiring — the logic and its tests live in
 * `apps/web/edge/ogHandler.ts` (the dispatch and the two handlers) and
 * `apps/web/edge/functionRuntime.ts` (assembling the image renderer), which
 * explain why. Same shape as `apps/admin/functions/api/[[path]].ts` →
 * `apps/admin/edge/apiProxy.ts`, and for the same reason: no
 * `@cloudflare/workers-types` dependency, just the minimal shape this Function
 * actually reads off `context`.
 *
 * The `.wasm` import is the one thing that can only happen here: Cloudflare's
 * bundler compiles it into the Worker as a `WebAssembly.Module` at isolate
 * start (see `wasm.d.ts`), which is what makes a 150ms PNG render possible at
 * the edge at all.
 */
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import { edgeDeps } from "../edge/functionRuntime";
import {
  type EdgeCache,
  handleEdgeRequest,
  type PagesEnv,
} from "../edge/ogHandler";

interface PagesContext {
  request: Request;
  env: PagesEnv;
}

/**
 * Cloudflare's shared response cache, when there is one.
 *
 * `caches.default` exists in the deployed Worker and does NOT exist under
 * `wrangler pages dev`, where reaching for it throws — so it is probed rather
 * than assumed, and its absence simply means every image request renders.
 */
function defaultCache(): EdgeCache | undefined {
  try {
    if (typeof caches === "undefined") return undefined;
    return (caches as unknown as { default?: EdgeCache }).default;
  } catch {
    return undefined;
  }
}

export const onRequest = async (context: PagesContext): Promise<Response> =>
  handleEdgeRequest(
    context.request,
    context.env,
    await edgeDeps(context.request, context.env, resvgWasm, defaultCache()),
  );
