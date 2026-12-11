import {
  type ChainInfo,
  type ChainScope,
  chainScope,
  chainsQuery,
} from "@leaguefun/core";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { apiClient } from "../lib/api";
import { chainScopeKey } from "../lib/chainScope";

/**
 * Keep only rows shaped like a chain. An answer that is not a list of chains
 * is no answer, and a page then shows every league.
 */
function listOnly(data: unknown): readonly ChainInfo[] | undefined {
  if (!Array.isArray(data)) return undefined;
  return data.filter(
    (row): row is ChainInfo =>
      typeof row === "object" &&
      row !== null &&
      typeof (row as ChainInfo).key === "string" &&
      ((row as ChainInfo).encoding === "evm" ||
        (row as ChainInfo).encoding === "solana"),
  );
}

/** The chains this box runs leagues on, Base first. Undefined while loading. */
export function useChains(): readonly ChainInfo[] | undefined {
  return useQuery({ ...chainsQuery(apiClient), select: listOnly }).data;
}

/**
 * What this page may show: every chain, or the one the URL fixes. `multi`
 * says whether a badge, a filter or a picker has anything to tell apart.
 */
export function useChainScope(): ChainScope & {
  chains: readonly ChainInfo[] | undefined;
  multi: boolean;
} {
  const chains = useChains();
  const { search } = useLocation();
  const scope = chainScope(chains, chainScopeKey(search));
  return { ...scope, chains, multi: scope.choices.length > 1 };
}
