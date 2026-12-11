/**
 * Who signs a send, as far as a screen can tell.
 *  - "league": a League.fun embedded wallet. It signs with no prompt.
 *  - "brought": a linked wallet the player brought. It shows its own prompt.
 *  - "unknown": any other address, such as a Farcaster host wallet, or none.
 */
export type SendSigner = "league" | "brought" | "unknown";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The signer for a send from `from`. Same rule as the adapters: an embedded
 * wallet on the DID is ours and signs silently, and a linked external wallet
 * keeps its prompt.
 */
export function sendSignerFor(
  from: string | null,
  embeddedWallets: readonly { address: string }[],
  linkedExternalWallets: readonly { address: string }[],
): SendSigner {
  if (from === null) return "unknown";
  if (embeddedWallets.some((wallet) => same(wallet.address, from))) {
    return "league";
  }
  if (linkedExternalWallets.some((wallet) => same(wallet.address, from))) {
    return "brought";
  }
  return "unknown";
}

/**
 * The status line while a send is in flight. A silent send has no prompt to
 * confirm, so the line must not ask for one (docs/DECISIONS.md 2026-10-12 #2).
 */
export function sendStepLabel(signer: SendSigner): string {
  switch (signer) {
    case "league":
      return "Sending from your League.fun wallet…";
    case "brought":
      return "Confirm in your wallet…";
    default:
      return "Sending… If you use your own wallet, confirm there.";
  }
}

/**
 * Who pays the network fee. `chainSponsored` says whether our paymaster
 * exists on this chain; without it our wallet pays its own fee (anvil).
 */
export function networkFeeLine(
  signer: SendSigner,
  chainSponsored: boolean,
): string {
  switch (signer) {
    case "league":
      return chainSponsored
        ? "League.fun pays the network fee."
        : "Your League.fun wallet pays the network fee in ETH.";
    case "brought":
      return "Your wallet pays the network fee in ETH.";
    default:
      return "League.fun pays the network fee for a League.fun wallet. Any other wallet pays its own fee in ETH.";
  }
}
