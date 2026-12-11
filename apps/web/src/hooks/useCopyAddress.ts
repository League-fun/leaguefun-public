import { useToast } from "@leaguefun/ui";
import { useCallback } from "react";

/**
 * Copies a wallet address and reports both outcomes.
 *
 * One implementation for the four surfaces that offer the control: the
 * profile's balance card, the wallet screen, the join guard and the failed
 * PRO purchase. A clipboard
 * write fails on an insecure origin and inside some in-app browsers, so the
 * failure arm names the manual way out rather than staying silent.
 */
export function useCopyAddress(address: string | null): () => void {
  const { toast } = useToast();
  return useCallback(() => {
    if (!address) return;
    void (async () => {
      try {
        await navigator.clipboard.writeText(address);
        toast({ message: "Wallet address copied." });
      } catch {
        // Several surfaces show only a short address, so the way out names
        // the page that shows the whole one.
        toast({
          message:
            "Couldn't copy. The Wallet page shows the full address to select.",
        });
      }
    })();
  }, [address, toast]);
}
