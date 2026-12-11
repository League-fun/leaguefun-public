import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import {
  CHAIN_PARAM,
  readStoredChainScope,
  storeChainScope,
} from "../lib/chainScope";

/**
 * Keeps `?chain=` on every in-app URL once a page was opened with it: the
 * links across the app are plain paths, and a host that embeds one chain
 * must not be navigated out of it. The Farcaster host signs on Base only,
 * so the mini app is scoped to Base whatever the URL says.
 */
export function ChainScopeKeeper() {
  const location = useLocation();
  const navigate = useNavigate();
  const { host } = useAuth();
  const miniApp = host.kind === "farcaster";

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const urlKey = params.get(CHAIN_PARAM);
    const target = miniApp
      ? `eip155:${env.chain.id}`
      : (urlKey ?? readStoredChainScope());
    if (!target) return;
    storeChainScope(target);
    if (urlKey === target) return;
    params.set(CHAIN_PARAM, target);
    navigate(
      {
        pathname: location.pathname,
        search: `?${params.toString()}`,
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
  }, [
    miniApp,
    location.pathname,
    location.search,
    location.hash,
    location.state,
    navigate,
  ]);

  return null;
}
