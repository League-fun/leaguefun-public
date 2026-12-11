import type { AdminChain, AdminDeployment } from "./api";

/**
 * An explorer URL from a chain's template, or null when the chain has none.
 * Only an https URL becomes a link, so a template cannot run script.
 */
export function explorerUrl(
  template: string | undefined,
  value: string,
): string | null {
  if (!template || !template.includes("{}")) return null;
  const href = template.replace("{}", encodeURIComponent(value));
  try {
    return new URL(href).protocol === "https:" ? href : null;
  } catch {
    return null;
  }
}

/** The chain with this key, or undefined for an unconfigured chain. */
export function chainOf(
  chains: readonly AdminChain[] | undefined,
  key: string,
): AdminChain | undefined {
  return chains?.find((chain) => chain.key === key);
}

/**
 * A deployment's option label. The deployment name appears only when its chain
 * has several deployments, because the chain name alone then names two.
 */
export function deploymentLabel(
  deployment: AdminDeployment,
  all: readonly AdminDeployment[],
): string {
  const siblings = all.filter((row) => row.chain === deployment.chain).length;
  return siblings > 1
    ? `${deployment.chain_name} (${deployment.name})`
    : deployment.chain_name;
}
