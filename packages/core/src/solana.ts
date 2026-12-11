/**
 * The explorer link of a League.fun Solana wallet. Balances are read by
 * `readSolanaTokenBalance` in `chain/solana.ts`, on the mint `GET /chains`
 * names.
 */

export type SolanaCluster = "mainnet-beta" | "devnet";

/** The explorer page of a Solana address. Devnet needs the cluster query. */
export function solanaExplorerAddressUrl(
  address: string,
  cluster: SolanaCluster,
): string {
  const query = cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`;
  return `https://explorer.solana.com/address/${address}${query}`;
}
