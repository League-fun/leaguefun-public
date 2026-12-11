import { type ChainInfo, findChain } from "@leaguefun/core";
import { Badge, type BadgeTone } from "@leaguefun/ui";
import { useChainScope } from "../hooks/useChains";
import { ChainName } from "./ChainName";

/**
 * The chain a league, a card or a balance belongs to. Drawn only when the box
 * runs more than one chain and the page is not fixed to one: with a single
 * chain the badge tells the player nothing.
 */
export function ChainBadge({
  chain,
  force = false,
  tone = "neutral",
}: {
  /** The CAIP-2 key; empty means this box's Base chain. */
  chain: string | null | undefined;
  /** Draw it even when the page shows one chain. */
  force?: boolean;
  /** `scrim` for a tag over a cover photo. */
  tone?: BadgeTone;
}) {
  const { chains, multi } = useChainScope();
  const info: ChainInfo | undefined =
    findChain(chains, chain) ??
    (chain ? undefined : chains?.find((entry) => entry.encoding === "evm"));
  if (!info || (!multi && !force)) return null;
  return (
    <Badge tone={tone}>
      <ChainName chain={info} />
    </Badge>
  );
}

/**
 * The chain's logo and name inside a line of text, with the "·" that
 * separates it from the rest of the line. Like `ChainBadge`, it draws nothing
 * when the page shows one chain, or while the chain list loads. It falls
 * back to the name the league row carries for a chain the list does not know.
 */
export function ChainLabel({
  chain,
  fallback,
}: {
  chain: string | null | undefined;
  fallback?: string;
}) {
  const { chains, multi } = useChainScope();
  if (!multi) return null;
  const info =
    findChain(chains, chain) ??
    (chain ? undefined : chains?.find((entry) => entry.encoding === "evm"));
  return (
    <>
      {info ? <ChainName chain={info} /> : <span>{fallback}</span>}
      <span>·</span>
    </>
  );
}
