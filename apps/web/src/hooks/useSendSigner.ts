import { type SendSigner, sendSignerFor } from "@leaguefun/core";
import { useAuth } from "../host/AuthProvider";

/** Who signs a send from `from`, or from the active wallet when omitted. */
export function useSendSigner(from?: `0x${string}` | null): SendSigner {
  const { walletAddress, embeddedWallets, linkedExternalWallets } = useAuth();
  return sendSignerFor(
    from ?? walletAddress,
    embeddedWallets,
    linkedExternalWallets,
  );
}
