import {
  type CardActions,
  CardError,
  type CardResult,
  type CardWidget,
  cardActions,
  cardConfigQuery,
  cardNetwork,
  cardOpenFor,
  cardSessionQuery,
  cardWalletKey,
  createCardFlow,
  DEPOSIT_NETWORKS,
  type DepositNetwork,
  sameCardWallet,
} from "@leaguefun/core";
import { Button } from "@leaguefun/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { env } from "../env";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { browserCardStore, openCardPage } from "../lib/cardStore";
import { CardWidgetFrame } from "./CardWidgetFrame";
import { ChainLogo } from "./ChainLogo";

function isSessionWallet(
  auth: ReturnType<typeof useAuth>,
  wallet: string,
): boolean {
  return (
    sameCardWallet(auth.walletAddress, wallet) ||
    sameCardWallet(auth.solanaWalletAddress, wallet)
  );
}

export function CardPurchasePanel({
  walletAddress,
}: {
  walletAddress: string;
}) {
  const auth = useAuth();
  if (
    !auth.ready ||
    !auth.isAuthenticated ||
    !auth.did ||
    !isSessionWallet(auth, walletAddress)
  )
    return null;

  return (
    <ConfiguredCardPurchase did={auth.did} walletAddress={walletAddress} />
  );
}

function ConfiguredCardPurchase({
  did,
  walletAddress,
}: {
  did: string;
  walletAddress: string;
}) {
  const config = useQuery(cardConfigQuery(apiClient));
  if (config.isError)
    return (
      <div className="w-full text-left">
        <p className="text-sm text-text-secondary">
          Card availability could not be checked.
        </p>
        <Button
          variant="ghost"
          disabled={config.isFetching}
          onClick={() => void config.refetch()}
        >
          Retry card availability
        </Button>
      </div>
    );
  if (!config.data) return null;
  return (
    <CardPurchase
      key={`${did}:${cardWalletKey(walletAddress)}:${config.data.isTestnet}`}
      did={did}
      walletAddress={walletAddress}
      isTestnet={config.data.isTestnet}
      enabled={cardOpenFor(config.data, walletAddress)}
    />
  );
}

function CardFailureNotice({ error }: { error: unknown }) {
  if (!error) return null;
  const message =
    error instanceof CardError
      ? error.message
      : "The card service could not be reached. Try again to check your purchase.";
  return (
    <p className="mt-3 text-sm text-danger" role="alert">
      {message}
    </p>
  );
}

function sameSession(
  auth: ReturnType<typeof useAuth>,
  did: string,
  wallet: string,
): boolean {
  return (
    auth.ready &&
    auth.isAuthenticated &&
    auth.did === did &&
    isSessionWallet(auth, wallet)
  );
}

function readSaved(read: () => unknown): {
  hasAttempt: boolean;
  storageError: CardError | null;
} {
  try {
    return { hasAttempt: read() !== null, storageError: null };
  } catch (error) {
    return {
      hasAttempt: false,
      storageError:
        error instanceof CardError
          ? error
          : new CardError("storage_unavailable"),
    };
  }
}

function CardPurchase({
  did,
  walletAddress,
  isTestnet,
  enabled,
}: {
  did: string;
  walletAddress: string;
  isTestnet: boolean;
  enabled: boolean;
}) {
  const auth = useAuth();
  const current = useRef(auth);
  current.current = auth;
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  // State lags a second click in the same event loop turn.
  const busyNow = useRef(false);
  const [error, setError] = useState<unknown>(null);
  const [revision, setRevision] = useState(0);
  // Held in state only: the secret never enters storage or the query cache.
  const [payment, setPayment] = useState<{
    widget: CardWidget;
    hostedUrl: string;
  } | null>(null);
  const mounted = useRef(true);
  const isCurrent = () =>
    mounted.current && sameSession(current.current, did, walletAddress);
  const flow = useMemo(
    () =>
      createCardFlow({
        api: apiClient,
        host: auth.host,
        store: browserCardStore,
        randomId: () => crypto.randomUUID(),
        did,
        wallet: walletAddress,
        isTestnet,
        isCurrent: () =>
          mounted.current && sameSession(current.current, did, walletAddress),
      }),
    [auth.host, did, walletAddress, isTestnet],
  );
  const activeFlow = useRef(flow);
  activeFlow.current = flow;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current || activeFlow.current !== flow) flow.dispose();
      });
    };
  }, [flow]);

  const { hasAttempt, storageError } = readSaved(flow.readAttempt);
  const sessionOptions = cardSessionQuery(
    flow,
    { did, wallet: walletAddress, isTestnet, revision },
    hasAttempt && !busy,
  );
  const session = useQuery(sessionOptions);

  async function run(task: () => Promise<void>) {
    if (busyNow.current || !isCurrent()) return;
    busyNow.current = true;
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (failure) {
      if (isCurrent()) setError(failure);
    } finally {
      busyNow.current = false;
      if (isCurrent()) setBusy(false);
    }
  }

  async function openPayment(url: string) {
    if (auth.host.kind !== "farcaster") return openCardPage(url);
    try {
      await auth.host.openUrl(url);
    } catch {
      throw new CardError("open_failed");
    }
  }

  const start = () =>
    run(async () => {
      const started = await flow.start();
      if (!isCurrent()) return;
      queryClient.setQueryData(sessionOptions.queryKey, started.result);
      if (!started.hostedUrl) return;
      // The Farcaster host opens the hosted page in the system browser.
      if (started.widget && auth.host.kind !== "farcaster")
        setPayment({ widget: started.widget, hostedUrl: started.hostedUrl });
      else await openPayment(started.hostedUrl);
    });

  const closePayment = () => {
    setPayment(null);
    void session.refetch();
  };

  const reset = (force: boolean) =>
    run(async () => {
      await flow.reset({ force });
      if (isCurrent()) setRevision((value) => value + 1);
    });

  if (!enabled && !hasAttempt && !storageError) return null;
  const failure = error ?? session.error;
  const locksAvailable = Boolean(navigator.locks);
  const chainSupported = isTestnet || env.chain.id === 8453;
  const network = DEPOSIT_NETWORKS.find(
    (n) => n.id === cardNetwork(walletAddress),
  ) as DepositNetwork;
  const actions = cardActions({
    result: session.data,
    error: failure,
    hasAttempt,
    storageError,
    locksAvailable,
    chainSupported,
    enabled,
  });

  return (
    <section
      aria-label="Buy USDC with card"
      className="w-full rounded-md border border-line bg-surface-bright p-4 text-left"
    >
      <h3 className="inline-flex items-center gap-2 text-base font-semibold text-text">
        <ChainLogo network={network.id} decorative />
        Buy USDC with card
      </h3>
      <p className="mt-2 text-sm text-text-secondary">
        Pay by card to receive USDC on {network.label} in this wallet. Aurea and
        its payment provider run identity verification and payment.
      </p>
      {isTestnet ? (
        <p className="mt-2 text-sm font-semibold text-warn" role="note">
          Test mode only. This purchase does not fund your League.fun balance.
        </p>
      ) : null}
      <p className="mt-2 text-xs text-text-muted">
        Continue opens the payment form for this wallet. Review the currency,
        fees, and amount in the payment form.
      </p>
      {auth.host.kind === "farcaster" ? (
        <p className="mt-2 text-sm text-text-secondary">
          In Farcaster, the payment page opens in your browser. After you pay,
          come back here and check your purchase status.
        </p>
      ) : null}
      <CardEnvironmentNotices
        storageError={storageError}
        locksAvailable={locksAvailable}
        chainSupported={chainSupported}
      />
      <CardFailureNotice error={failure} />
      <PurchaseStatus result={session.data} isTestnet={isTestnet} />
      {payment ? (
        <CardWidgetFrame
          widget={payment.widget}
          onClose={closePayment}
          onSettled={() => void session.refetch()}
          onFallback={() => {
            const url = payment.hostedUrl;
            setPayment(null);
            void run(() => openPayment(url));
          }}
        />
      ) : (
        <CardButtons
          actions={actions}
          busy={busy}
          fetching={session.isFetching}
          hasAttempt={hasAttempt}
          onStart={() => void start()}
          onCheck={() => {
            setError(null);
            void session.refetch();
          }}
          onReset={(force) => void reset(force)}
        />
      )}
    </section>
  );
}

function CardEnvironmentNotices({
  storageError,
  locksAvailable,
  chainSupported,
}: {
  storageError: CardError | null;
  locksAvailable: boolean;
  chainSupported: boolean;
}) {
  return (
    <>
      {storageError ? (
        <p className="mt-3 text-sm text-danger" role="alert">
          {storageError.message}
        </p>
      ) : null}
      {locksAvailable ? null : (
        <p className="mt-3 text-sm text-text-secondary">
          Card purchases are unavailable in this browser. Open League.fun in a
          current browser.
        </p>
      )}
      {chainSupported ? null : (
        <p className="mt-3 text-sm text-text-secondary">
          Live card purchases require League.fun on Base.
        </p>
      )}
    </>
  );
}

function CardButtons({
  actions,
  busy,
  fetching,
  hasAttempt,
  onStart,
  onCheck,
  onReset,
}: {
  actions: CardActions;
  busy: boolean;
  fetching: boolean;
  hasAttempt: boolean;
  onStart: () => void;
  onCheck: () => void;
  onReset: (force: boolean) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="mt-3 flex flex-col gap-2">
      {actions.start ? (
        <Button fullWidth disabled={busy || fetching} onClick={onStart}>
          {busy
            ? "Opening payment…"
            : hasAttempt
              ? "Resume card purchase"
              : "Continue with card"}
        </Button>
      ) : null}
      {actions.check ? (
        <Button
          fullWidth
          variant="ghost"
          disabled={busy || fetching}
          onClick={onCheck}
        >
          {fetching ? "Checking purchase…" : "Check purchase status"}
        </Button>
      ) : null}
      {actions.startAnother ? (
        <Button
          fullWidth
          variant="ghost"
          disabled={busy}
          onClick={() => onReset(false)}
        >
          Start another purchase
        </Button>
      ) : null}
      {actions.discard && !confirming ? (
        <Button
          fullWidth
          variant="ghost"
          disabled={busy}
          onClick={() => setConfirming(true)}
        >
          Discard saved purchase
        </Button>
      ) : null}
      {actions.discard && confirming ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-text-secondary">
            Discarding removes this purchase from this browser only. It does not
            cancel a payment at Aurea. If you paid, USDC can still arrive in
            this wallet.
          </p>
          <Button
            fullWidth
            disabled={busy}
            onClick={() => {
              setConfirming(false);
              onReset(true);
            }}
          >
            Discard purchase
          </Button>
          <Button
            fullWidth
            variant="ghost"
            disabled={busy}
            onClick={() => setConfirming(false)}
          >
            Keep purchase
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function PurchaseStatus({
  result,
  isTestnet,
}: {
  result: CardResult | null | undefined;
  isTestnet: boolean;
}) {
  return (
    <>
      {result?.kind === "pending" ? (
        <p className="mt-3 text-sm text-text-secondary" role="status">
          {result.session.status === "fulfillment_processing"
            ? "Payment received. USDC delivery is pending."
            : "Your purchase is still processing. Check its status before starting another."}
        </p>
      ) : null}
      {result?.kind === "complete" ? (
        <p className="mt-3 text-sm text-success" role="status">
          {isTestnet
            ? "Test purchase completed."
            : "USDC delivered. Your on-chain balance determines the funds available to play."}
        </p>
      ) : null}
      {result?.kind === "failed" ? (
        <p className="mt-3 text-sm text-text-secondary" role="status">
          {result.session?.status === "refunded"
            ? "The payment was returned to your card. No USDC was delivered."
            : "This purchase was not completed."}
        </p>
      ) : null}
    </>
  );
}
