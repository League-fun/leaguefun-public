import {
  formatUsdcAmount,
  payFromWalletSource,
  usdcBalanceQuery,
} from "@leaguefun/core";
import { Button, Card } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useCopyAddress } from "../hooks/useCopyAddress";
import { useAuth } from "../host/AuthProvider";
import { publicClient, usdcAddress, ZERO_ADDRESS } from "../lib/chain";
import { ChainLogo } from "./ChainLogo";
import { DepositModal } from "./DepositPanel";

/**
 * The Farcaster wallet's USDC in the mini app, and the way to move it into
 * the League.fun wallet, which joins. Renders nothing on the web, or when the
 * Farcaster wallet holds no USDC.
 */
export function FarcasterWalletCard() {
  const auth = useAuth();
  const walletAddress = auth.walletAddress;
  const source =
    auth.host.kind === "farcaster"
      ? payFromWalletSource({
          hostKind: auth.host.kind,
          walletAddress,
          linkedExternalWallets: auth.linkedExternalWallets,
          canSignTypedData: typeof auth.host.signTypedData === "function",
        })
      : null;
  const balance = useQuery(
    usdcBalanceQuery(
      publicClient,
      {
        usdcAddress: usdcAddress ?? ZERO_ADDRESS,
        owner: source ?? ZERO_ADDRESS,
      },
      source !== null && usdcAddress !== null,
    ),
  );
  const [open, setOpen] = useState(false);
  const copyAddress = useCopyAddress(walletAddress);

  const held = balance.data ?? 0n;
  if (source === null || walletAddress === null || held <= 0n) return null;
  return (
    <Card padding="sm">
      <div
        data-slot="farcaster-wallet"
        className="flex flex-wrap items-end justify-between gap-3"
      >
        <div>
          <p className="flex items-center gap-1.5 text-xs text-text-muted uppercase tracking-wide">
            <ChainLogo network="base" />
            Your Farcaster wallet
          </p>
          <p className="font-display text-2xl font-bold tabular-nums">
            {formatUsdcAmount(held)}
          </p>
        </div>
        <Button size="lg" onClick={() => setOpen(true)}>
          Use it to join
        </Button>
      </div>
      <DepositModal
        open={open}
        onClose={() => setOpen(false)}
        walletAddress={walletAddress}
        onCopy={copyAddress}
        start="wallet"
      />
    </Card>
  );
}
