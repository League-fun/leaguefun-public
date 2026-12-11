import { Button } from "@leaguefun/ui";
import { useAuth } from "../host/AuthProvider";

const COPY = {
  evm: {
    body: "We could not set up your League.fun wallet. Check your connection and try again.",
    action: "Set up my wallet",
  },
  solana: {
    body: "We could not set up your Solana wallet. Check your connection and try again.",
    action: "Set up my Solana wallet",
  },
} as const;

/**
 * Shown when every attempt to create a League.fun wallet failed. Renders
 * nothing otherwise.
 */
export function WalletSetupRetry({
  chain = "evm",
}: {
  chain?: "evm" | "solana";
}) {
  const auth = useAuth();
  const retry =
    chain === "solana" ? auth.retrySolanaWalletSetup : auth.retryWalletSetup;
  if (!retry) return null;
  return (
    <div role="alert" className="flex flex-col gap-2">
      <p className="text-sm text-text-secondary">{COPY[chain].body}</p>
      <Button variant="ghost" onClick={retry}>
        {COPY[chain].action}
      </Button>
    </div>
  );
}
