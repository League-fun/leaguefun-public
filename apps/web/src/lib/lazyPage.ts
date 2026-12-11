import { type ComponentType, type LazyExoticComponent, lazy } from "react";
import { isStaleChunkError, recoverFromStaleChunk } from "./staleBuild";

/**
 * `React.lazy` for a route page, with the post-deploy failure handled.
 *
 * Route-splitting moves a fetch out of the load that succeeded and into a
 * navigation that can fail on its own. `lib/staleBuild.ts` describes that
 * failure and why a plain reload does not fix it; this is where a page chunk
 * meets it. Two remedies, ordered by likelihood:
 *
 *   1. Retry once. A dropped connection is far commoner than a redeploy, and
 *      one extra request settles it.
 *   2. Recover. A second failure of the same kind is a stale build until
 *      proven otherwise, so reload onto the newest one. Guarded to at most one
 *      reload per 30s, so a failure a reload cannot fix falls through to the
 *      error boundary instead of looping.
 *
 * An error that is not a chunk failure — a page module that throws while
 * evaluating — is rethrown untouched on the first try. It is a real bug, and
 * reloading would only hide it from Sentry.
 */
export function lazyPage(
  load: () => Promise<{ default: PageComponent }>,
): LazyExoticComponent<PageComponent> {
  return lazy(() => loadPageChunk(load));
}

/**
 * A route page takes no props: the route table renders `<Page />` and the page
 * reads its own params. Saying so in the type is what lets this wrapper avoid
 * `ComponentType<any>`, which the lint bans.
 */
type PageComponent = ComponentType<Record<string, never>>;

async function loadPageChunk(
  load: () => Promise<{ default: PageComponent }>,
): Promise<{ default: PageComponent }> {
  try {
    return await load();
  } catch (first) {
    if (!isStaleChunkError(first)) throw first;

    try {
      return await load();
    } catch (second) {
      if (!isStaleChunkError(second) || !recoverFromStaleChunk()) throw second;
      // The reload is under way and this tab is going away. Never settling
      // leaves Layout's suspense boundary showing what it already showed,
      // which is a quieter last frame than the crash screen.
      return await new Promise<never>(() => {});
    }
  }
}
