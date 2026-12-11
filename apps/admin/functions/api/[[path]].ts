/**
 * Pages Function route for `/api/*` on the admin host.
 *
 * `[[path]]` is Cloudflare's multi-segment matcher, so this one file claims
 * every depth under /api/. Functions take precedence over static assets, which
 * is what stops `/api/admin/session` falling through to the SPA shell.
 *
 * Deliberately nothing but wiring — the logic and its tests live in
 * `apps/admin/edge/apiProxy.ts`, which explains why.
 */
import { type ProxyEnv, proxyApiRequest } from "../../edge/apiProxy";

interface PagesContext {
  request: Request;
  env: ProxyEnv;
}

export const onRequest = (context: PagesContext): Promise<Response> =>
  proxyApiRequest(context.request, context.env);
