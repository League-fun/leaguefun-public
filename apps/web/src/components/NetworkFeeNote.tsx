import { networkFeeLine, type SendSigner } from "@leaguefun/core";
import { env } from "../env";

/** Who pays the network fee for a send from `signer`. */
export function NetworkFeeNote({
  signer,
  className = "text-xs text-text-muted",
}: {
  signer: SendSigner;
  className?: string;
}) {
  return (
    <p className={className}>
      {networkFeeLine(signer, env.chain.gasSponsored)}
    </p>
  );
}
