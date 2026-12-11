import { cx, glassSurface } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { env } from "../env";
import { useHost } from "../host/HostProvider";

/**
 * The read-only banner for a Farcaster client whose wallet cannot sign on the
 * chain League.fun uses. No Farcaster client wallet can sign on a testnet, so
 * a Base Sepolia build reaches this. Saying so up front beats letting the
 * player tap Join and watch it fail inside the host's own sheet.
 *
 * It asks the adapter's `canTransact`, the same gate the send path uses, so
 * the banner and the transaction cannot disagree about what the host reported.
 *
 * `walletAddress` is in the query key because the embedded signer's gate is
 * "has the League.fun wallet loaded". An answer cached before it loaded would
 * pin the banner for the session over a wallet that signs.
 */
export function MiniAppNotice({
  walletAddress,
}: {
  walletAddress: `0x${string}` | null;
}) {
  const host = useHost();
  const chainId = env.chain.id;

  const canTransact = useQuery({
    queryKey: ["host", "canTransact", host.kind, chainId, walletAddress],
    queryFn: () => host.canTransact(chainId),
    // A client's wallet does not gain a chain mid-session. A wallet that
    // loads later changes the key, so it is asked again.
    staleTime: Number.POSITIVE_INFINITY,
    // Only mini app hosts can fail this gate. On web the answer depends on
    // whether the player is signed in, which this banner is not about.
    enabled: host.kind === "farcaster",
    retry: false,
  });

  if (host.kind !== "farcaster") return null;
  // Undefined while the host is still being asked. "Not asked yet" must not
  // render as "unsupported" and frighten a player whose client is fine.
  if (canTransact.data !== false) return null;

  return (
    <div
      role="status"
      data-testid="miniapp-readonly-notice"
      className={cx(
        "fixed inset-x-0 bottom-0 z-50 border-t border-warn/60 px-4 pb-[calc(0.5rem+var(--lf-safe-bottom))] pt-2 text-center text-xs font-medium text-warn",
        glassSurface.shell,
      )}
    >
      Read-only in this app — its wallet can't sign on {env.chain.name}. Open
      league.fun in a browser to join a league or claim.
    </div>
  );
}
