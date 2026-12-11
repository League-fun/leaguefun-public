import {
  bridgeAvailable,
  bridgeFailureMessage,
  bridgeOutcomeMessage,
  bridgeRequest,
  type ChainInfo,
  cardConfigQuery,
  cardOpenFor,
  DEPOSIT_NETWORKS,
  type DepositMethod,
  type DepositNetwork,
  type DepositNetworkChoice,
  type DepositNetworkId,
  type DepositView,
  depositBackTarget,
  depositMethods,
  depositNetworkChoices,
  depositNetworkFor,
  depositShownView,
  depositStartView,
  hasSavedCardAttempt,
  payFromWalletCopy,
  payFromWalletSource,
  queryKeys,
  SOLANA_PAY_FROM_WALLET_COPY,
  solanaPayFromWalletSource,
} from "@leaguefun/core";
import { Button, Modal, suspendDialogKeyboard } from "@leaguefun/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useRef, useState } from "react";
import { isAddress } from "viem";
import { env } from "../env";
import { useChainScope, useChains } from "../hooks/useChains";
import { useCopyAddress } from "../hooks/useCopyAddress";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { browserCardStore } from "../lib/cardStore";
import { CardPurchasePanel } from "./CardPurchasePanel";
import { ChainLogo } from "./ChainLogo";
import { NetworkTiles } from "./NetworkTiles";
import { type JoinPayment, PayFromWalletPanel } from "./PayFromWalletPanel";
import { QrCode } from "./QrCode";
import { SolanaPayFromWalletPanel } from "./SolanaPayFromWalletPanel";

/**
 * The deposit chooser, one step at a time: the network, then a method, then
 * that method's view (docs/DECISIONS.md, 2026-10-07). Core decides the steps.
 *
 * One component for every mount: `DepositModal` on the profile and wallet
 * screens, the join sheet and the failed PRO purchase. The last two mount it
 * inline, because sending the player elsewhere loses the flow.
 *
 * The bridge delivers to an EVM address on Base, so Solana offers receive,
 * "Pay from your wallet" from a brought Solana wallet, and, where it is on,
 * the card. A Solana join offers no wallet payment: it pays the entry itself.
 */
export interface DepositPanelProps {
  /** A 0x address on Base, a base58 address on Solana. */
  walletAddress: string;
  onCopy: () => void;
  /** The QR pushes a sheet's own actions off a phone screen. */
  showQr?: boolean;
  /** Names the chain of an address that is not EVM. */
  chainName?: string;
  /**
   * The network of the thing being paid for. When set, the player does not
   * pick one.
   */
  network?: DepositNetwork;
  /** A join short of USDC: "Pay from your wallet" pays this shortfall. */
  join?: JoinPayment;
  /** Open on this method instead of the menu. */
  start?: DepositMethod;
  /**
   * The panel tops up a join. A Solana join passes no `join` payment, so
   * this flag is how it hides "Pay from your wallet".
   */
  inJoin?: boolean;
}

/** The network the app's chain is on. */
export const APP_NETWORK =
  depositNetworkFor(env.chain.id) ?? (DEPOSIT_NETWORKS[0] as DepositNetwork);

const SOLANA_NETWORK = DEPOSIT_NETWORKS.find(
  (n) => n.id === "solana",
) as DepositNetwork;

export function DepositPanel(props: DepositPanelProps) {
  const { walletAddress, onCopy, showQr = true, chainName } = props;
  // The shape decides, not the EIP-55 checksum.
  if (isAddress(walletAddress, { strict: false })) {
    return <EvmDepositPanel {...props} walletAddress={walletAddress} />;
  }
  return (
    <SolanaDepositPanel
      walletAddress={walletAddress}
      onCopy={onCopy}
      showQr={showQr}
      chainName={chainName}
      start={props.start}
      inJoin={props.inJoin === true}
    />
  );
}

/** The steps of a dialog on a Solana address: the network is already known. */
function SolanaDepositPanel({
  walletAddress,
  onCopy,
  showQr,
  chainName,
  chain,
  start,
  inJoin = false,
}: {
  walletAddress: string;
  onCopy: () => void;
  showQr: boolean;
  chainName?: string | undefined;
  chain?: ChainInfo | null;
  start?: DepositMethod | undefined;
  inJoin?: boolean;
}) {
  const { solanaWalletAddress, linkedSolanaWallets } = useAuth();
  const solanaKnown = !!useChains()?.some((c) => c.encoding === "solana");
  const cardWallet =
    solanaWalletAddress === walletAddress ? walletAddress : null;
  // The transfer lands in the session's Solana wallet, so it serves only that
  // one. Without a known Solana chain the API cannot build it.
  const source =
    solanaWalletAddress === walletAddress && solanaKnown
      ? solanaPayFromWalletSource({
          solanaWalletAddress,
          linkedSolanaWallets: linkedSolanaWallets ?? [],
        })
      : null;
  const card = useCardMethod(cardWallet, "solana");
  const { view, go, viewRef } = useDepositView(() =>
    depositStartView({ start, savedCard: card.saved, networkFixed: true }),
  );
  const list = depositMethods({
    bridge: false,
    card: card.offered,
    wallet: source !== null,
    join: inJoin,
    network: "solana",
  });
  const only = card.settled && list.length === 1 ? list[0] : undefined;
  const shown = depositShownView(view, only);
  const back = depositBackTarget(shown, { networkFixed: true, only });
  return (
    <div className="flex w-full flex-col gap-4 text-left">
      {back ? <BackButton to={back} onClick={() => go(back)} /> : null}
      <div ref={viewRef} tabIndex={-1} className="focus:outline-none">
        {shown === "menu" ? (
          <MethodMenu
            methods={list}
            network={SOLANA_NETWORK}
            walletCopy={SOLANA_PAY_FROM_WALLET_COPY}
            onPick={go}
            bridge={null}
          />
        ) : null}
        {shown === "wallet" && source ? (
          // A new paying wallet starts a new panel: no reviewed transfer
          // carries over.
          <SolanaPayFromWalletPanel key={source} source={source} />
        ) : null}
        {shown === "receive" ? (
          <SolanaReceive
            walletAddress={walletAddress}
            onCopy={onCopy}
            showQr={showQr}
            chainName={chainName}
            chain={chain}
          />
        ) : null}
        {shown === "card" ? (
          <CardPurchasePanel walletAddress={walletAddress} />
        ) : null}
      </div>
    </div>
  );
}

/** The step on screen. The container outlives every view, so focus can move before the render. */
function useDepositView(initial: () => DepositView) {
  const [view, setView] = useState<DepositView>(initial);
  const viewRef = useRef<HTMLDivElement>(null);
  const go = (next: DepositView) => {
    setView(next);
    viewRef.current?.focus();
  };
  return { view, go, viewRef };
}

/**
 * USDC on this box's Solana cluster. The mint is named because a devnet
 * cluster's USDC is not the mainnet mint.
 */
function SolanaReceive({
  walletAddress,
  onCopy,
  showQr,
  chainName,
  chain,
}: {
  walletAddress: string | null;
  onCopy: () => void;
  showQr: boolean;
  chainName?: string | undefined;
  chain?: ChainInfo | null;
}) {
  const chains = useChains();
  // Each box runs one Solana cluster (DECISIONS 2026-09-23 #13).
  const solana = chain ?? chains?.find((c) => c.encoding === "solana");
  if (walletAddress === null) {
    return (
      <p className="text-sm text-text-secondary" role="status">
        Your Solana wallet is still being set up. Try again in a moment.
      </p>
    );
  }
  return (
    <ReceiveView
      walletAddress={walletAddress}
      onCopy={onCopy}
      showQr={showQr}
      network={SOLANA_NETWORK}
      chainName={chainName ?? solana?.name ?? SOLANA_NETWORK.label}
      token={solana?.payment_token}
    />
  );
}

/** The session's own Solana wallet, for a dialog opened with the Base one. */
function SessionSolanaReceive({
  chain,
  showQr,
}: {
  chain: ChainInfo | null;
  showQr: boolean;
}) {
  const { solanaWalletAddress } = useAuth();
  const address = solanaWalletAddress ?? null;
  // The caller's copy action copies the Base address.
  const copy = useCopyAddress(address);
  return (
    <SolanaReceive
      walletAddress={address}
      onCopy={copy}
      showQr={showQr}
      chain={chain}
    />
  );
}

/** The session's Solana wallet on a page the URL fixes to Solana. */
function SessionSolanaDeposit({
  chain,
  showQr,
  start,
}: {
  chain: ChainInfo;
  showQr: boolean;
  start?: DepositMethod | undefined;
}) {
  const { solanaWalletAddress } = useAuth();
  const address = solanaWalletAddress ?? null;
  const copy = useCopyAddress(address);
  if (address === null)
    return (
      <div className="flex w-full flex-col gap-4 text-left">
        <SessionSolanaReceive chain={chain} showQr={showQr} />
      </div>
    );
  return (
    <SolanaDepositPanel
      walletAddress={address}
      onCopy={copy}
      showQr={showQr}
      chain={chain}
      start={start}
    />
  );
}

/** The network step's tiles for the chains this page shows. */
function NetworkStep({
  onPick,
}: {
  onPick: (choice: DepositNetworkChoice) => void;
}) {
  const scope = useChainScope();
  return (
    <NetworkTiles
      label="Choose a network"
      choices={depositNetworkChoices(scope)}
      onPick={onPick}
    />
  );
}

function EvmDepositPanel({
  walletAddress,
  onCopy,
  showQr = true,
  network,
  join,
  start,
}: DepositPanelProps & { walletAddress: `0x${string}` }) {
  const [picked, setPicked] = useState<DepositNetworkChoice | null>(null);
  const current = network ?? picked?.network ?? APP_NETWORK;
  const methods = useDepositMethods(
    walletAddress,
    join !== undefined,
    current.id,
  );
  const networkFixed = network !== undefined;
  const { view, go, viewRef } = useDepositView(() =>
    depositStartView({ start, savedCard: methods.savedCard, networkFixed }),
  );
  const { host } = useAuth();

  // Collapsing before the card answer lands would swap views under the player.
  const only =
    methods.settled && methods.list.length === 1 ? methods.list[0] : undefined;
  const shown = depositShownView(view, only);
  const back = depositBackTarget(shown, { networkFixed, only });

  return (
    <div className="flex w-full flex-col gap-4 text-left">
      {back ? <BackButton to={back} onClick={() => go(back)} /> : null}
      <div ref={viewRef} tabIndex={-1} className="focus:outline-none">
        {shown === "network" ? (
          <NetworkStep
            onPick={(choice) => {
              setPicked(choice);
              go("menu");
            }}
          />
        ) : null}
        {shown === "menu" ? (
          <MethodMenu
            methods={methods.list}
            network={current}
            walletCopy={
              current.id === "solana"
                ? SOLANA_PAY_FROM_WALLET_COPY
                : payFromWalletCopy(host.kind)
            }
            onPick={go}
            bridge={
              <BridgeTile
                walletAddress={walletAddress}
                network={current.label}
              />
            }
          />
        ) : null}
        {shown === "wallet" &&
        current.id === "solana" &&
        methods.solanaSource ? (
          <SolanaPayFromWalletPanel
            key={methods.solanaSource}
            source={methods.solanaSource}
          />
        ) : null}
        {shown === "wallet" && current.id !== "solana" && methods.source ? (
          <PayFromWalletPanel
            source={methods.source}
            walletAddress={walletAddress}
            join={join}
            copy={payFromWalletCopy(host.kind)}
          />
        ) : null}
        {shown === "receive" && current.id === "solana" ? (
          <SessionSolanaReceive chain={picked?.chain ?? null} showQr={showQr} />
        ) : null}
        {shown === "receive" && current.id !== "solana" ? (
          <ReceiveView
            walletAddress={walletAddress}
            onCopy={onCopy}
            showQr={showQr}
            network={current}
          />
        ) : null}
        {shown === "card" && methods.cardWallet !== null ? (
          <CardPurchasePanel walletAddress={methods.cardWallet} />
        ) : null}
      </div>
    </div>
  );
}

/**
 * Whether the card serves this session wallet. A saved attempt keeps the card
 * while it is turned off, so it can finish.
 */
function useCardMethod(wallet: string | null, network: DepositNetworkId) {
  const auth = useAuth();
  const mounted = auth.did !== null && wallet !== null;
  const config = useQuery({ ...cardConfigQuery(apiClient), enabled: mounted });
  const saved =
    auth.did !== null &&
    wallet !== null &&
    hasSavedCardAttempt(browserCardStore, { did: auth.did, wallet });
  return {
    offered: mounted && (saved || cardOpenFor(config.data, wallet)),
    saved,
    // Solana's address shows at once: most boxes offer no card there.
    settled: network === "solana" || !mounted || !config.isPending,
  };
}

/** Which methods this session can use, and whether a card attempt is saved. */
function useDepositMethods(
  walletAddress: `0x${string}`,
  join: boolean,
  network: DepositNetworkId,
) {
  const auth = useAuth();
  // `payFromWallet` submits from the session wallet, so it serves only that one.
  const source =
    auth.walletAddress?.toLowerCase() === walletAddress.toLowerCase()
      ? payFromWalletSource({
          hostKind: auth.host.kind,
          walletAddress,
          linkedExternalWallets: auth.linkedExternalWallets,
          canSignTypedData: typeof auth.host.signTypedData === "function",
        })
      : null;
  const solanaSource = solanaPayFromWalletSource({
    solanaWalletAddress: auth.solanaWalletAddress ?? null,
    linkedSolanaWallets: auth.linkedSolanaWallets ?? [],
  });
  // The card flow checks the session wallet, so it never serves another.
  const baseCardWallet =
    auth.walletAddress?.toLowerCase() === walletAddress.toLowerCase()
      ? walletAddress
      : null;
  const cardWallet =
    network === "solana" ? (auth.solanaWalletAddress ?? null) : baseCardWallet;
  const card = useCardMethod(cardWallet, network);
  const bridge = bridgeAvailable({
    enabled: env.privyDeposits,
    hostKind: auth.host.kind,
    chainId: env.chain.id,
    walletAddress,
    embeddedWallets: auth.embeddedWallets,
    hasDepositFunds: Boolean(auth.depositFunds),
  });
  return {
    list: depositMethods({
      bridge,
      card: card.offered,
      wallet: network === "solana" ? solanaSource !== null : source !== null,
      join,
      network,
    }),
    cardWallet,
    savedCard: card.saved,
    settled: card.settled,
    source,
    solanaSource,
  };
}

function methodCopy(
  method: Exclude<DepositMethod, "bridge">,
  network: string,
  walletCopy: { title: string; body: string },
): { title: string; body: string } {
  switch (method) {
    case "wallet":
      return { title: walletCopy.title, body: walletCopy.body };
    case "receive":
      return {
        title: `USDC on ${network}`,
        body: "Send USDC from another wallet or an exchange.",
      };
    case "card":
      return { title: "Card", body: "Buy USDC with a debit or credit card." };
  }
}

function MethodMenu({
  methods,
  network,
  walletCopy,
  onPick,
  bridge,
}: {
  methods: DepositMethod[];
  network: DepositNetwork;
  walletCopy: { title: string; body: string };
  onPick: (method: DepositMethod) => void;
  bridge: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <NetworkHeading network={network} />
      {methods.map((method) =>
        method === "bridge" ? (
          <div key={method}>{bridge}</div>
        ) : (
          <MethodTile
            key={method}
            {...methodCopy(method, network.label, walletCopy)}
            onClick={() => onPick(method)}
          />
        ),
      )}
    </div>
  );
}

function MethodTile({
  title,
  body,
  disabled = false,
  onClick,
}: {
  title: string;
  body: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-11 w-full items-center gap-3 rounded-md border border-line bg-surface-bright p-3 text-left hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-60"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm font-semibold text-text">{title}</span>
        <span className="text-xs text-text-secondary">{body}</span>
      </span>
      <span aria-hidden="true" className="text-text-muted">
        ›
      </span>
    </button>
  );
}

/**
 * Opens Privy's deposit modal. The keyboard goes to that modal while it is
 * open, or its Escape would also close the dialog under it.
 */
function BridgeTile({
  walletAddress,
  network,
}: {
  walletAddress: `0x${string}`;
  network: string;
}) {
  const { depositFunds } = useAuth();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function open() {
    if (!depositFunds || busy) return;
    setBusy(true);
    setNote(null);
    const release = suspendDialogKeyboard();
    try {
      const outcome = await depositFunds(
        bridgeRequest({
          usdcAddress: env.usdcAddress,
          chainId: env.chain.id,
          wallet: walletAddress,
        }),
      );
      setNote(bridgeOutcomeMessage(outcome));
      if (outcome === "completed")
        void queryClient.invalidateQueries({
          queryKey: queryKeys.chain.usdcBalance(walletAddress),
        });
    } catch (error) {
      setNote(bridgeFailureMessage(error));
    } finally {
      release();
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <MethodTile
        title="From another network or token"
        body={`Send USDT or ETH, or USDC from another network. It arrives as USDC on ${network}.`}
        disabled={busy}
        onClick={() => void open()}
      />
      {note ? (
        <p className="text-sm text-text-secondary" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}

/** Step two names the network it deposits on. */
function NetworkHeading({ network }: { network: DepositNetwork }) {
  return (
    <p className="mb-1 inline-flex items-center gap-2 text-xs text-text-muted uppercase tracking-wide">
      <ChainLogo network={network.id} decorative />
      {`Deposit on ${network.label}`}
    </p>
  );
}

function BackButton({
  to,
  onClick,
}: {
  to: "network" | "menu";
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex min-h-11 items-center gap-2 self-start rounded-md text-sm font-semibold text-text-secondary hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <span aria-hidden="true">‹</span>
      {to === "network" ? "Back to networks" : "Back to deposit options"}
    </button>
  );
}

/**
 * Deposit is receive: no transaction to send, only an address to send funds
 * to. The USDC-on-this-chain-only warning belongs here, not to each caller:
 * funds sent as another token or on another network are lost.
 */
function ReceiveView({
  walletAddress,
  onCopy,
  showQr,
  network,
  chainName = env.chain.name,
  token,
}: {
  walletAddress: string;
  onCopy: () => void;
  showQr: boolean;
  network: DepositNetwork;
  chainName?: string;
  /** The USDC mint, shown where one network has several. */
  token?: string | undefined;
}) {
  return (
    <div
      data-slot="deposit-panel"
      className="flex flex-col items-center gap-4 text-center"
    >
      <h3 className="inline-flex items-center gap-2 text-base font-semibold text-text">
        <ChainLogo network={network.id} size="md" decorative />
        {`USDC on ${network.label}`}
      </h3>
      <p className="text-sm text-text-secondary">
        Scan the code or copy the address below.{" "}
        <span className="font-semibold text-text">
          League.fun only supports USDC on {chainName}
        </span>{" "}
        — funds sent as another token or on another network are lost.
      </p>
      {showQr ? (
        <QrCode
          value={walletAddress}
          label={`QR code for wallet address ${walletAddress}`}
        />
      ) : null}
      <div className="w-full rounded-md bg-surface-bright p-3">
        <p className="text-xs text-text-muted uppercase tracking-wide">
          Destination address
        </p>
        <p className="mt-1 flex items-start justify-center gap-2 break-all font-mono text-xs text-text-secondary">
          <ChainLogo network={network.id} />
          {walletAddress}
        </p>
        {token ? (
          <>
            <p className="mt-3 text-xs text-text-muted uppercase tracking-wide">
              USDC mint
            </p>
            <p className="mt-1 break-all font-mono text-xs text-text-secondary">
              {token}
            </p>
          </>
        ) : null}
      </div>
      <Button fullWidth variant="ghost" onClick={onCopy}>
        Copy address
      </Button>
    </div>
  );
}

export interface DepositModalProps {
  open: boolean;
  onClose: () => void;
  walletAddress: string;
  onCopy: () => void;
  chainName?: string;
  start?: DepositMethod;
}

export function DepositModal({
  open,
  onClose,
  walletAddress,
  onCopy,
  chainName,
  start,
}: DepositModalProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Deposit"
      footer={
        <Button fullWidth onClick={onClose}>
          Done
        </Button>
      }
    >
      <ScopedDepositPanel
        walletAddress={walletAddress}
        onCopy={onCopy}
        {...(chainName ? { chainName } : {})}
        {...(start ? { start } : {})}
      />
    </Modal>
  );
}

/**
 * A page the URL fixes to one chain deposits on that chain only
 * (DECISIONS 2026-09-23 #15), so it skips the network step.
 */
function ScopedDepositPanel(props: DepositPanelProps) {
  const { fixed } = useChainScope();
  if (fixed?.encoding === "solana") {
    return (
      <SessionSolanaDeposit
        chain={fixed}
        showQr={props.showQr ?? true}
        start={props.start}
      />
    );
  }
  return (
    <DepositPanel {...props} {...(fixed ? { network: APP_NETWORK } : {})} />
  );
}
