import {
  type BridgeOutcome,
  type BridgeRequest,
  classifyTxErrorKind,
  type EmbeddedWalletRef,
  type FarcasterBridge,
  FarcasterHostAdapter,
  type HostAdapter,
  HostTxError,
  type HostTypedData,
  isEvmWallet,
  isManagedEmbeddedSolanaWallet,
  isPrivyEmbedded,
  type LinkedExternalWalletRef,
  type LinkedSolanaWalletRef,
  listEmbeddedWallets,
  listLinkedExternalWallets,
  listLinkedSolanaWallets,
  type PrivyBridge,
  selectWalletByStableOrder,
  unlessProvablyUnsent,
  type WalletLike,
  type WalletSetup,
  WebHostAdapter,
  walletSetup,
} from "@leaguefun/core";
import { privy as privyAppearance } from "@leaguefun/tokens";
import {
  PrivyProvider,
  useCreateWallet,
  useDepositFunds,
  useLinkAccount,
  useLogin,
  usePrivy,
  useSendTransaction,
  useSignMessage,
  useUser,
  useWallets,
} from "@privy-io/react-auth";
import {
  type ConnectedStandardSolanaWallet,
  toSolanaWalletConnectors,
  useCreateWallet as useCreateSolanaWallet,
  useSignAndSendTransaction as useSignAndSendSolana,
  useSignTransaction as useSignSolana,
  useWallets as useSolanaWallets,
} from "@privy-io/react-auth/solana";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getTypesForEIP712Domain,
  serializeTypedData,
  type TypedDataDefinition,
} from "viem";
import { env } from "../env";
import { activeChain, publicClient } from "../lib/chain";
import { capturePrivyError } from "../lib/errorTracking";
import {
  afterSolanaBroadcastFailure,
  compileSolanaTransaction,
  confirmSolanaSignature,
  privyCluster,
  sendSignedBytes,
  signatureText,
  transactionBytes,
} from "../lib/solana";
import type {
  DepositFunds,
  DiscordLink,
  FarcasterLink,
  XLink,
} from "./AuthProvider";
import { publishHostAdapter, writeSessionHint } from "./authRuntime";
import { installBufferGlobal } from "./bufferGlobal";
import type { MiniAppSnapshot } from "./MiniAppRuntime";
import {
  awaitMiniAppPort,
  detectMiniApp,
  type MiniAppRuntimeComponent,
  openUrlThroughHost,
  readMiniAppPort,
  UNAVAILABLE_PORT,
} from "./miniapp";
import {
  clearLinkRequest,
  type LinkRequest,
  MINI_APP_LINK_PAGE,
  miniAppLinkUrl,
  openLinkTab,
  pendingLinkRequest,
} from "./oauthLinkTab";
import { rememberOAuthReturnPath } from "./oauthReturnPath";
import { registerSeekerWallet } from "./seekerWallet";
import {
  shouldCreateEmbeddedWallet,
  shouldCreateSolanaWallet,
} from "./walletCreationPolicy";

installBufferGlobal();

/**
 * The only module in the app that imports the Privy SDK, and the only one
 * reached through a dynamic import. Privy's 2.2MB lives behind this file.
 *
 * It mounts as a sibling of the app, not as its wrapper:
 *
 *     <HostAdapterProvider>
 *       <AuthProvider>
 *         <PrivyRuntime />   ← appears when the chunk lands
 *         {children}         ← never remounts
 *
 * A wrapper unmounts and remounts the whole app the moment the chunk arrives,
 * throwing away every component's state mid-click. Privy's modal portals to
 * `document.body`, so the provider's place in the tree does not matter, and it
 * reads its palette from the `--privy-color-*` block in `@leaguefun/tokens`,
 * which is plain CSS applied long before this chunk exists.
 */

/** The one transaction shape both mini app wallet halves are handed. */
type HostSend = Parameters<FarcasterBridge["sendTransaction"]>[0];

/** What core hands the web bridge, before it becomes Privy's argument pair. */
type BridgeSend = Parameters<PrivyBridge["sendTransaction"]>[0];

type ConnectedWallets = ReturnType<typeof useWallets>["wallets"];

/** The live connector of a linked external EVM wallet, or a throw. */
async function externalConnector(
  wallets: ConnectedWallets,
  address: `0x${string}`,
) {
  const connector = wallets.find(
    (wallet) =>
      wallet.type === "ethereum" &&
      isEvmWallet(wallet) &&
      wallet.imported !== true &&
      !isPrivyEmbedded(wallet) &&
      wallet.address.toLowerCase() === address.toLowerCase(),
  );
  if (connector?.type !== "ethereum" || !(await connector.isConnected())) {
    throw new HostTxError("unavailable", "The linked wallet is not connected.");
  }
  return connector;
}

/**
 * `uiOptions` for one send — Privy's single object for what the confirmation
 * says and whether there is one at all.
 *
 * A function rather than an inline spread, because the two halves are
 * independent: a money send from our wallet carries copy and asks for
 * silence, a send from a brought wallet carries copy and keeps the modal,
 * and a bare send may want silence with no copy. Hanging the whole object off `tx.ui` drops
 * `showWalletUIs` in that last case and shows a modal the app promised the
 * player would not appear.
 *
 * Privy v3 splits the copy: `description` is the body, and the short summary
 * belongs in `transactionInfo.action`, which the details accordion shows next
 * to the call. `intent.title` is that summary; `transactionInfo.title` would
 * only rename the accordion and leave the amount invisible.
 */
function uiOptionsFor(tx: BridgeSend) {
  const uiOptions = {
    ...(tx.ui
      ? {
          description: tx.ui.description,
          transactionInfo: { action: tx.ui.title },
          ...(tx.ui.buttonText ? { buttonText: tx.ui.buttonText } : {}),
        }
      : {}),
    // Omitted, never sent as `true`, so the Privy dashboard's own wallet-UI
    // setting stays in charge when this app has no opinion.
    ...(tx.showWalletUIs !== undefined
      ? { showWalletUIs: tx.showWalletUIs }
      : {}),
  };
  return Object.keys(uiOptions).length > 0 ? { uiOptions } : {};
}

export interface PrivySnapshot {
  /** Privy's own `ready`: the SDK has settled and its answer is final. */
  ready: boolean;
  authenticated: boolean;
  /** The identity. Privy's `user.id` is the DID. */
  did: string | null;
  /**
   * The signed-in email, when this account has one linked. A session
   * attribute, never identity, with the same standing as `walletAddress`. It
   * labels the account dropdown; nothing else may branch on it.
   */
  email: string | null;
  /** Session attribute, never identity. */
  walletAddress: `0x${string}` | null;
  /**
   * Every embedded EVM wallet on the DID, in canonical order (core's
   * `listEmbeddedWallets` over `linkedAccounts` plus connectors). The
   * multi-wallet money surfaces read it from here, so the set the UI shows and
   * the set the adapter signs for cannot diverge.
   */
  embeddedWallets: readonly EmbeddedWalletRef[];
  /** Linked external wallets can retain prizes after managed onboarding. */
  linkedExternalWallets: readonly LinkedExternalWalletRef[];
  /** Solana wallets the player brought. One can pay a deposit. */
  linkedSolanaWallets: readonly LinkedSolanaWalletRef[];
  /**
   * The League.fun Solana wallet at HD index 0, once its connector hydrates.
   * A session attribute like `walletAddress`.
   */
  solanaWalletAddress: string | null;
  /** The session wallet is the Farcaster client's, under the host signer. */
  hostWallet: boolean;
  /** Why the Base wallet has no address yet. */
  evmWalletSetup: WalletSetup;
  /** Why the Solana wallet has no address yet. */
  solanaWalletSetup: WalletSetup;
  adapter: HostAdapter;
  /**
   * The linked Farcaster account, and how to link one. Surfaced here because
   * `useLinkAccount` is Privy's hook and this is the only file allowed to hold
   * one. A player whose Farcaster account is not linked gets a second Privy
   * DID the first time they open the mini app, and loses their XP and leagues.
   */
  farcaster: FarcasterLink;
  /**
   * The linked X account, and how to link one. Surfaced here for the same
   * reason: `useLinkAccount` is Privy's hook, and only this file may hold it.
   */
  x: XLink;
  /** The linked Discord account, and how to link one. Same reason as `x`. */
  discord: DiscordLink;
  /** Privy's deposit modal. Null in a mini app: the Farcaster wallet funds there. */
  depositFunds: DepositFunds | null;
  /**
   * Set once every attempt to create the League.fun EVM wallet has failed.
   * Calling it tries again.
   */
  retryWalletSetup: (() => void) | null;
  /**
   * Set once the Solana wallet cannot be created yet. While the EVM wallet
   * is missing, this is the EVM retry.
   */
  retrySolanaWalletSetup: (() => void) | null;
}

export interface PrivyRuntimeProps {
  appId: string;
  /**
   * Whether this page runs inside a Farcaster host. Resolved before this
   * component mounts (see `AppProviders`): it decides which adapter gets
   * built, and an adapter that changed identity mid-session would rebuild the
   * join flow underneath a player who is mid-payment.
   */
  miniApp: boolean;
  onSnapshot: (snapshot: PrivySnapshot) => void;
  /**
   * The mini app runtime, once its chunk has landed. Rendered here because
   * `useLoginToMiniApp` needs Privy's context, but kept a separate lazy module
   * so a web visitor never fetches wagmi or the Farcaster SDK.
   */
  MiniApp?: MiniAppRuntimeComponent | null;
}

/**
 * One cluster per box (DECISIONS 2026-09-23 #13), so both of Privy's names
 * point at the box's own RPC: only the box's cluster is ever signed for.
 */
const SOLANA_RPC_ENTRY = {
  rpc: createSolanaRpc(env.solanaRpcUrl),
  rpcSubscriptions: createSolanaRpcSubscriptions(env.solanaWsUrl),
};
const SOLANA_RPCS = {
  "solana:mainnet": SOLANA_RPC_ENTRY,
  "solana:devnet": SOLANA_RPC_ENTRY,
};

/**
 * Wallet Standard connectors, so Phantom, Solflare and Jupiter log in as
 * Solana wallets. Privy's default offers Phantom as an EVM wallet only.
 */
const SOLANA_CONNECTORS = toSolanaWalletConnectors();

export function PrivyRuntime({
  appId,
  miniApp,
  onSnapshot,
  MiniApp,
}: PrivyRuntimeProps) {
  return (
    <PrivyProvider
      appId={appId}
      config={{
        // Privy otherwise sends the current page URL to /oauth/init. X linking
        // starts on /profile, which Privy has rejected as a redirect URL. Use
        // one stable root callback per origin. Both flows can complete there:
        // AppProviders loads this SDK when it sees the OAuth return parameters.
        customOAuthRedirectUrl: `${window.location.origin}/`,
        // Every web login gets one managed EVM wallet and one managed
        // Solana wallet.
        //
        // "farcaster" carries two flows: the web pre-link on the profile page,
        // and the silent sign-in inside a mini app host. Both land on the same
        // Privy user, which is the point.
        //
        // This list replaces the dashboard's: Privy shows every method named
        // here, even one the app has turned off, and that button then fails.
        // Turn a method on in the dashboard before the deploy that adds it
        // (docs/DEPLOY-RUNBOOK.md, "Privy Discord login").
        loginMethods: ["email", "wallet", "twitter", "discord", "farcaster"],
        // Both chains are "off": `useEnsureWallet` is the only creator of
        // both wallets. Privy's own creation runs only inside its login
        // modal, so a login that misses it leaves the account with no wallet
        // (docs/DECISIONS.md, 2026-11-12).
        //
        // `showWalletUIs` is not set globally. Each money send asks for
        // silence itself (`HostTransactionRequest.signing`), after our own
        // screen shows the amount. A global false would also silence a send
        // with no such screen. docs/DECISIONS.md 2026-10-12 #2.
        embeddedWallets: {
          ethereum: { createOnLogin: "off" },
          solana: { createOnLogin: "off" },
        },
        solana: { rpcs: SOLANA_RPCS },
        externalWallets: { solana: { connectors: SOLANA_CONNECTORS } },
        defaultChain: activeChain,
        supportedChains: [activeChain],
        // A custom hex theme makes Privy derive its whole color ramp from our
        // deep-purple ground instead of its own default. The granular
        // --privy-color-* overrides in @leaguefun/tokens/theme.css then refine
        // the ramp. Values live in the tokens package, the one place hex is
        // allowed.
        appearance: {
          theme: privyAppearance.theme,
          accentColor: privyAppearance.accentColor,
          // A brought Solana wallet is a login and a deposit source; the
          // managed wallets sign (DECISIONS 2026-10-14, all leagues #3).
          walletChainType: "ethereum-and-solana",
          walletList: [
            "detected_solana_wallets",
            "phantom",
            "detected_ethereum_wallets",
            "metamask",
            "coinbase_wallet",
            "rainbow",
            "wallet_connect",
          ],
        },
      }}
    >
      <PrivyBridgeSidecar
        miniApp={miniApp}
        onSnapshot={onSnapshot}
        MiniApp={MiniApp ?? null}
      />
    </PrivyProvider>
  );
}

/**
 * Where Privy becomes a `HostAdapter`.
 *
 * The adapter lives in `@leaguefun/core` and holds the policy; this marshals
 * Privy's hooks into the `PrivyBridge` shape, because core must stay DOM-free
 * to run under Expo. A new surface is a sibling runtime building a different
 * adapter, not an edit at every call site.
 *
 * Renders nothing: it reports upward and lets the provider layer decide.
 */
function PrivyBridgeSidecar({
  miniApp,
  onSnapshot,
  MiniApp,
}: {
  miniApp: boolean;
  onSnapshot: (snapshot: PrivySnapshot) => void;
  MiniApp: MiniAppRuntimeComponent | null;
}) {
  const { ready, authenticated, user, login, logout, getAccessToken } =
    usePrivy();
  usePrivyErrorReports();
  const { sendTransaction } = useSendTransaction();
  const { depositFunds: privyDepositFunds } = useDepositFunds();
  const { wallets, ready: walletsReady } = useWallets();
  const embeddedWallets = useEmbeddedWalletSet(user, wallets);
  // The session's Solana address is its signer, so it waits for the
  // connector at HD index 0 (DECISIONS 2026-09-29 #2).
  const solana = useSolanaSession(user);
  const solanaWalletAddress = solana.address;
  /**
   * Which address "the wallet" means for this session. Identity is the DID
   * either way, but the signer differs: under the host signer a mini app
   * session's wallet is the Farcaster client's injected account, and under the
   * embedded signer it is the same Privy wallet the player uses on web, which
   * is what makes a prize claimable from both. See `env.miniAppSigner`.
   */
  const hostSigns = env.miniAppSigner === "host";
  const leagueWallets = !miniApp || !hostSigns;
  const { createWallet: createEvmWallet } = useCreateWallet();
  const { createWallet: createSolanaWallet } = useCreateSolanaWallet();
  // The login creates no wallet on the web or in the mini app, so this is
  // the only creator of the EVM wallet (docs/DECISIONS.md, 2026-11-12).
  //
  // On the web this creator waits for `useWallets().ready`. For an account
  // with no Privy EVM wallet, that is true only once Privy's wallet iframe
  // has answered. Without the iframe, Privy's `createWallet` waits 30 seconds
  // and then opens its own create screen. That screen waits 30 seconds more
  // before it shows an error the player can close (2026-11-30). An
  // OAuth return loads the iframe late. The mini app's creator is not gated:
  // that path was not measured.
  //
  // The Solana creator must not take this gate. For an account that has an
  // EVM wallet, `ready` also needs that wallet's connector, and Privy builds
  // none for a wallet with no HD index.
  const retryWalletSetup = useEnsureWallet({
    ready,
    authenticated,
    user,
    enabled: leagueWallets && (miniApp || walletsReady),
    chain: "evm",
    should: shouldCreateEmbeddedWallet,
    create: createEvmWallet,
  });
  useEvmCreatorNotStartedReport({
    did: ready && authenticated ? (user?.id ?? null) : null,
    needed:
      !miniApp &&
      user != null &&
      shouldCreateEmbeddedWallet(user as unknown as WalletCheckInput),
    walletsReady,
  });
  const solanaCreationRetry = useEnsureWallet({
    ready,
    authenticated,
    user,
    enabled: leagueWallets,
    chain: "solana",
    should: shouldCreateSolanaWallet,
    create: createSolanaWallet,
  });
  // The Solana wallet waits for the EVM wallet, so while the EVM setup has
  // failed, the Solana row fails with it and its retry is the EVM retry.
  const retrySolanaWalletSetup = solanaCreationRetry ?? retryWalletSetup;
  const { address: embeddedWalletAddress, sponsored } =
    sessionWalletFrom(embeddedWallets);
  // Under the host signer no League.fun Solana wallet is created, so the
  // row needs a final state rather than "Setting up…".
  const solanaSetup = walletSetup({
    supported: leagueWallets,
    failed: retrySolanaWalletSetup !== null,
  });
  const evmSetup = walletSetup({
    supported: true,
    failed: retryWalletSetup !== null,
  });
  const { signMessage } = useSignMessage();
  const [miniAppWallet, setMiniAppWallet] = useState<`0x${string}` | null>(
    null,
  );
  const onMiniAppSnapshot = useCallback(
    (snapshot: MiniAppSnapshot) => setMiniAppWallet(snapshot.walletAddress),
    [],
  );
  const linkedExternalWallets = useBroughtWalletSet({
    privy: useLinkedExternalWalletSet(user, wallets),
    miniApp,
    farcasterWallet: miniApp && !hostSigns ? miniAppWallet : null,
  });
  const linkedSolanaWallets = useLinkedSolanaWalletSet(user, solana.connectors);
  const farcaster = useFarcasterLink(user);
  const x = useXLink(user, farcaster.fid, miniApp);
  const discord = useDiscordLink(user, farcaster.fid, miniApp);
  const linkDiscord = discord.link;
  const walletAddress =
    miniApp && hostSigns ? miniAppWallet : embeddedWalletAddress;
  // Privy's `user.id` is the DID. That is the identity.
  const did = user?.id ?? null;
  // Email labels the account dropdown, and is never identity. The top-level
  // `user.email` wins over the linked email account.
  const email =
    user?.email?.address ??
    (
      user?.linkedAccounts?.find((a) => a.type === "email") as
        | { address?: string }
        | undefined
    )?.address ??
    null;

  /**
   * Privy hands back new function identities on most renders. Reading them
   * through a ref is what lets the adapter below be built exactly once.
   *
   * Rebuilding the adapter every render reports a new snapshot every render,
   * and reporting is a state update in the parent: a render loop React kills
   * with "Maximum update depth exceeded". The ref is written during render,
   * not in an effect, so the adapter never reads values older than the render
   * that is committing.
   */
  const live = useRef({
    ready,
    authenticated,
    did,
    email,
    walletAddress,
    embeddedWallets,
    linkedExternalWallets,
    linkedSolanaWallets,
    wallets,
    sponsored,
    solana,
    login,
    logout,
    getAccessToken,
    sendTransaction,
    signMessage,
    privyDepositFunds,
    linkDiscord,
  });
  live.current = {
    ready,
    authenticated,
    did,
    email,
    walletAddress,
    embeddedWallets,
    linkedExternalWallets,
    linkedSolanaWallets,
    wallets,
    sponsored,
    solana,
    login,
    logout,
    getAccessToken,
    sendTransaction,
    signMessage,
    privyDepositFunds,
    linkDiscord,
  };

  // Built once, for the same reason as the adapter: it reaches the snapshot.
  const depositFunds = useMemo<DepositFunds | null>(
    () =>
      miniApp
        ? null
        : async (request: BridgeRequest): Promise<BridgeOutcome> => {
            const result = await live.current.privyDepositFunds(request);
            // A crypto-only request never takes the fiat branch.
            if (result.method !== "crypto") throw new Error("UNEXPECTED_STATE");
            return result.status;
          },
    [miniApp],
  );

  const adapter = useMemo(() => {
    // `WebHostAdapter` reads the bridge at call time, so getters give it a
    // live view of Privy without tying the adapter's identity to Privy's. One
    // stable adapter for the app's lifetime also keeps `useJoinFlow` from
    // rebuilding the join flow every time a wallet hydrates.
    const bridge: PrivyBridge = {
      get ready() {
        return live.current.ready;
      },
      get authenticated() {
        return live.current.authenticated;
      },
      get did() {
        return live.current.did;
      },
      get walletAddress() {
        return live.current.walletAddress;
      },
      /**
       * The canonical managed wallet is the only web session signer.
       */
      get canSponsor() {
        return live.current.sponsored;
      },
      /**
       * The chain half of sponsorship, from the chain record (`env.ts`): the
       * paymaster exists on Base and Base Sepolia, not on local anvil, where
       * the embedded wallet pays its own gas. Static for the app's lifetime,
       * so a plain value rather than a getter.
       */
      sponsorshipAvailable: env.chain.gasSponsored,
      /**
       * The complete embedded set, which lets the adapter accept a send from
       * the second embedded wallet of a duplicate-wallet account while still
       * refusing every address the DID cannot sign for.
       */
      get embeddedWallets() {
        return live.current.embeddedWallets;
      },
      get linkedExternalWallets() {
        return live.current.linkedExternalWallets;
      },
      get linkedSolanaWallets() {
        return live.current.linkedSolanaWallets;
      },
      linkDiscord: async () => live.current.linkDiscord(),
      ensureExternalChain: async (address, chainId) => {
        const connector = await externalConnector(
          live.current.wallets,
          address,
        );
        if (connector.chainId !== `eip155:${chainId}`) {
          await connector.switchChain(chainId);
        }
      },
      get solanaWalletAddress() {
        return live.current.solana.address;
      },
      /**
       * Privy sponsors fees on the clusters it sends on; a local validator
       * has no sponsor, and the wallet there pays its own fee.
       */
      solanaSponsorship: (chain) => privyCluster(chain) !== null,
      sendSolanaTransaction: (tx, options) =>
        sendWithPrivySolana(
          live.current.solana,
          live.current.linkedSolanaWallets,
          tx,
          options,
        ),
      // The adapter switches the chain first: a wallet refuses a v4 request
      // whose domain chain differs from its own.
      signTypedData: async (typedData, address) => {
        const connector = await externalConnector(
          live.current.wallets,
          address,
        );
        const provider = await connector.getEthereumProvider();
        // Without `EIP712Domain` in `types`, a v4 signer hashes an empty
        // domain and the signature does not verify.
        const payload = serializeTypedData({
          ...typedData,
          types: {
            EIP712Domain: getTypesForEIP712Domain({ domain: typedData.domain }),
            ...typedData.types,
          },
        } as TypedDataDefinition);
        const signature = await provider.request({
          method: "eth_signTypedData_v4",
          params: [address, payload],
        });
        return signature as `0x${string}`;
      },
      login: async () => {
        // A registration that failed while the runtime loaded gets one more
        // try here, before the modal lists the wallets. It is a no-op once
        // the Seeker wallet is registered.
        await registerSeekerWallet();
        live.current.login();
      },
      logout: () => live.current.logout(),
      getAccessToken: () => live.current.getAccessToken(),
      signMessage: async (message, address) => {
        const result = await live.current.signMessage({ message }, { address });
        return result.signature as `0x${string}`;
      },
      sendTransaction: async (tx) => {
        const result = await live.current.sendTransaction(
          {
            to: tx.to,
            chainId: tx.chainId,
            ...(tx.data !== undefined ? { data: tx.data } : {}),
            ...(tx.value !== undefined ? { value: tx.value } : {}),
          },
          {
            // Sign from the address the calldata was built for. Vouchers are
            // caller-bound, so letting Privy pick produces a revert.
            address: tx.address,
            // The app pays gas for wallets it created. Without this a player
            // who has never bought crypto cannot join even a free league,
            // which is the opposite of PRODUCT.md §2.
            sponsor: tx.sponsor ?? false,
            // Replaces Privy's raw-calldata modal with the amount and the
            // recipient, or asks for no modal at all.
            ...uiOptionsFor(tx),
          },
        );
        return { hash: result.hash as `0x${string}` };
      },
      openUrl: (url) => {
        window.open(url, "_blank", "noopener,noreferrer");
      },
    };

    if (!miniApp) {
      return new WebHostAdapter({
        bridge,
        // viem's PublicClient satisfies ReceiptWaiter, which turns "broadcast"
        // into "mined and not reverted".
        receipts: publicClient,
        chainId: env.chain.id,
      });
    }

    /**
     * The mini app adapter is a composite: identity always from Privy, so the
     * DID is the one the player has on web, and the wallet from whichever
     * signer `env.miniAppSigner` names. Splitting identity from wallet is what
     * stops opening the mini app creating a second account.
     *
     * The host wallet half is read through `readMiniAppPort()` on every call
     * rather than captured, because `MiniAppRuntime` mounts as a sibling below
     * this component and its chunk may still be in flight. Until it lands the
     * placeholder refuses to sign, which the join flow renders as an
     * unavailable wallet rather than a hang.
     */
    const wallet = () => readMiniAppPort() ?? UNAVAILABLE_PORT;

    /**
     * The embedded signer reuses the wallet half built for web verbatim: same
     * address, same `sendTransaction`, same sponsorship, same confirmation
     * copy, so there is no second signing path to keep in step. Only `connect`
     * and `getHostChains` change, and both become trivially true: a Privy
     * wallet needs no connecting, and the client wallet's chains do not apply.
     */
    const walletHalf = hostSigns
      ? {
          /**
           * The one call that WAITS for the port instead of reading the
           * placeholder. `canTransact` is built on it and `MiniAppNotice`
           * caches that answer for the session, so a null returned merely
           * because this chunk was still in flight would pin the read-only
           * banner over a wallet that signs. Signing below keeps the
           * placeholder's immediate refusal.
           */
          getHostChains: async () =>
            (await awaitMiniAppPort())?.getHostChains() ?? null,
          getHostWalletAddress: () =>
            Promise.resolve(wallet().getHostWalletAddress()),
          connect: () => wallet().connect(),
          signMessage: (message: string, address: `0x${string}`) => {
            const sign = wallet().signMessage;
            if (!sign)
              throw new Error("The mini app wallet cannot sign messages.");
            return sign(message, address);
          },
          sendTransaction: (tx: HostSend) => wallet().sendTransaction(tx),
        }
      : {
          /**
           * The client's chains gate only a send from the Farcaster wallet.
           * The League.fun wallet signs on our chain whatever they are.
           */
          getHostChains: async () =>
            (await awaitMiniAppPort())?.getHostChains() ?? null,
          getHostWalletAddress: () =>
            Promise.resolve(live.current.walletAddress),
          getClientWalletAddress: () =>
            Promise.resolve(wallet().getHostWalletAddress()),
          signTypedDataWithClient: (
            typedData: HostTypedData,
            address: `0x${string}`,
          ) => {
            const sign = wallet().signTypedData;
            if (!sign) {
              throw new HostTxError(
                "unavailable",
                "The Farcaster wallet cannot sign typed data.",
              );
            }
            return sign(typedData, address);
          },
          sendFromClient: (tx: HostSend) => wallet().sendTransaction(tx),
          connect: () => Promise.resolve(),
          signMessage: (message: string, address: `0x${string}`) => {
            if (!bridge.signMessage)
              throw new Error("Message signing is unavailable.");
            return bridge.signMessage(message, address);
          },
          sendTransaction: async (tx: HostSend) => {
            const result = await bridge.sendTransaction({
              to: tx.to,
              chainId: env.chain.id,
              ...(tx.data !== undefined ? { data: tx.data } : {}),
              ...(tx.value !== undefined ? { value: tx.value } : {}),
              ...(tx.account !== undefined ? { address: tx.account } : {}),
              ...(tx.sponsor !== undefined ? { sponsor: tx.sponsor } : {}),
              ...(tx.ui !== undefined ? { ui: tx.ui } : {}),
              // This is the web bridge, so a mini app on the embedded signer
              // gets the same modal-free join. The host signer's port drops
              // this, as it drops `ui`.
              ...(tx.showWalletUIs !== undefined
                ? { showWalletUIs: tx.showWalletUIs }
                : {}),
            });
            return result.hash;
          },
        };

    return new FarcasterHostAdapter({
      signer: env.miniAppSigner,
      // The chain half of sponsorship, same source as the web bridge above:
      // under the embedded signer this is web's wallet on the app's chain.
      sponsorshipAvailable: env.chain.gasSponsored,
      bridge: {
        isInMiniApp: () => detectMiniApp(),
        getDid: () =>
          Promise.resolve(live.current.authenticated ? live.current.did : null),
        getAuthToken: async () => {
          if (!live.current.authenticated) return null;
          try {
            return await live.current.getAccessToken();
          } catch {
            return null;
          }
        },
        // The silent sign-in is the host's either way: it lands the mini app
        // on the player's existing DID, whichever wallet then signs.
        signIn: () => wallet().signIn(),
        logout: () => live.current.logout(),
        linkDiscord: async () => live.current.linkDiscord(),
        openUrl: (url) => openUrlThroughHost(url),
        ...walletHalf,
      },
      receipts: publicClient,
      chainId: env.chain.id,
    });
  }, [miniApp, hostSigns]);

  useEffect(() => {
    onSnapshot({
      ready,
      authenticated,
      did,
      email,
      walletAddress,
      embeddedWallets,
      linkedExternalWallets,
      linkedSolanaWallets,
      solanaWalletAddress,
      hostWallet: miniApp && hostSigns,
      evmWalletSetup: evmSetup,
      solanaWalletSetup: solanaSetup,
      adapter,
      farcaster,
      x,
      discord,
      depositFunds,
      retryWalletSetup,
      retrySolanaWalletSetup,
    });
  }, [
    ready,
    authenticated,
    did,
    email,
    walletAddress,
    embeddedWallets,
    linkedExternalWallets,
    linkedSolanaWallets,
    solanaWalletAddress,
    miniApp,
    hostSigns,
    evmSetup,
    solanaSetup,
    adapter,
    farcaster,
    x,
    discord,
    depositFunds,
    retryWalletSetup,
    retrySolanaWalletSetup,
    onSnapshot,
  ]);

  useEffect(() => {
    // Only once the SDK has settled: a half-hydrated adapter hands a null
    // token to anyone waiting on the restore, which reads as signed out.
    if (!ready) return;
    publishHostAdapter(adapter);
    // The hint that decides whether the next cold load spends 585KB restoring
    // a session. Writing the signed-out case explicitly is what stops a
    // leftover `privy:token` re-triggering the load every visit.
    writeSessionHint(authenticated ? did : null);
  }, [ready, authenticated, did, adapter]);

  // Mounted here because `useLoginToMiniApp` needs Privy's context, and, like
  // this component, as a sibling rather than a wrapper, so nothing below
  // remounts when its chunk lands.
  return MiniApp ? (
    <MiniApp
      privyReady={ready}
      privyAuthenticated={authenticated}
      onSnapshot={onMiniAppSnapshot}
    />
  ) : null;
}

/**
 * Waits between creation attempts. A test sets them to zero.
 * Three tries in all: a transient Privy failure must not strand the player.
 */
export const walletCreationRetry = { delaysMs: [2_000, 5_000] };

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Creates one League.fun wallet when `should` says the account lacks it, at
 * sign-in and on a restored session. Solana waits for the EVM wallet. Returns
 * a retry once every attempt has failed, and null otherwise.
 */
function useEnsureWallet({
  ready,
  authenticated,
  user,
  enabled,
  chain,
  should,
  create,
}: Pick<ReturnType<typeof usePrivy>, "ready" | "authenticated" | "user"> & {
  enabled: boolean;
  chain: "evm" | "solana";
  should: (user: WalletCheckInput) => boolean;
  create: () => Promise<unknown>;
}): (() => void) | null {
  const { refreshUser } = useUser();
  // One run per sign-in, because Privy publishes several user snapshots
  // while the request is in flight.
  const attempted = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const retry = useCallback(() => {
    attempted.current = null;
    setFailed(false);
    setRound((n) => n + 1);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` re-runs the effect after a manual retry.
  useEffect(() => {
    if (!authenticated) {
      attempted.current = null;
      // A failure belongs to the session that had it.
      setFailed(false);
    }
    if (!enabled || !ready || !authenticated || !user) return;
    if (attempted.current === user.id) return;
    if (!should(user as unknown as WalletCheckInput)) return;
    attempted.current = user.id;
    // Two tabs that sign in together both see no wallet. The lock runs them
    // one at a time, and the refresh shows the second tab the first tab's
    // wallet. Two browsers share no lock: there the SDK patch sends Privy
    // one idempotency key per account and chain (docs/DECISIONS.md,
    // 2026-11-12 #7). A duplicate that still slips through is harmless: the
    // reader picks HD index 0.
    const did = user.id;
    const createIfMissing = async () => {
      const fresh = await refreshUser();
      // The session can end or change while this tab waits for the lock.
      if (fresh?.id !== did) return;
      if (!should(fresh as unknown as WalletCheckInput)) return;
      await create();
    };
    const locks = globalThis.navigator?.locks;
    const once = () =>
      locks
        ? locks.request(`leaguefun:${chain}-wallet:${did}`, createIfMissing)
        : createIfMissing();
    const run = async () => {
      for (let tried = 0; ; tried += 1) {
        try {
          await once();
          return;
        } catch (error) {
          console.warn(`[auth] ${chain} wallet creation failed`, error);
          const wait = walletCreationRetry.delaysMs[tried];
          if (wait === undefined || attempted.current !== did) break;
          await pause(wait);
        }
      }
      if (attempted.current === did) {
        setFailed(true);
        // Privy reports no error for a create request that fails, so the
        // last failed attempt is reported here.
        void capturePrivyError("create_wallet", `${chain}_setup_failed`);
      }
    };
    void run();
  }, [
    enabled,
    ready,
    authenticated,
    user,
    chain,
    should,
    create,
    refreshUser,
    round,
  ]);

  return failed ? retry : null;
}

/** A web EVM creator that waits this long for `useWallets().ready` is reported. */
const EVM_CREATOR_START_LIMIT_MS = 30_000;

/**
 * Reports a web session whose EVM creator has not started: the account needs
 * the wallet, and `useWallets().ready` stays false. The player then sees
 * "Setting up…" with no failed state, and `useEnsureWallet` reports nothing
 * (docs/DECISIONS.md, 2026-11-12 #9). One report per sign-in and page load,
 * with the flow and the code only. The creator still starts if `ready` turns
 * true later.
 *
 * The dependencies are primitives. Privy publishes a new `user` object on
 * most renders, and a dependency on it would restart the wait each time.
 */
function useEvmCreatorNotStartedReport({
  did,
  needed,
  walletsReady,
}: {
  /** The DID of a ready, signed-in session, and null otherwise. */
  did: string | null;
  /** The web creator must make the EVM wallet for this account. */
  needed: boolean;
  walletsReady: boolean;
}): void {
  // The DID whose creator has started. A later `ready` that turns false
  // again is then not a creator that never started.
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (!did) {
      started.current = null;
      return;
    }
    if (!needed || started.current === did) return;
    if (walletsReady) {
      started.current = did;
      return;
    }
    const timer = setTimeout(
      () => void capturePrivyError("create_wallet", "evm_creator_not_started"),
      EVM_CREATOR_START_LIMIT_MS,
    );
    return () => clearTimeout(timer);
  }, [did, needed, walletsReady]);
}

type WalletCheckInput = Parameters<typeof shouldCreateSolanaWallet>[0];

/**
 * The brought wallets for the snapshot. In the mini app no browser connector
 * can sign, so Privy's linked wallets read as not connected. Under the
 * embedded signer the Farcaster wallet is the one connected brought wallet:
 * it funds the League.fun wallet and claims its own prizes.
 */
function useBroughtWalletSet({
  privy,
  miniApp,
  farcasterWallet,
}: {
  privy: readonly LinkedExternalWalletRef[];
  miniApp: boolean;
  farcasterWallet: `0x${string}` | null;
}): readonly LinkedExternalWalletRef[] {
  return useMemo(() => {
    if (!miniApp) return privy;
    const key = farcasterWallet?.toLowerCase();
    const others = privy
      .filter((wallet) => wallet.address.toLowerCase() !== key)
      .map((wallet) => ({ ...wallet, connected: false }));
    const merged = farcasterWallet
      ? [{ address: farcasterWallet, connected: true }, ...others]
      : others;
    return merged.length === 0 ? NO_EXTERNAL_WALLETS : merged;
  }, [privy, miniApp, farcasterWallet]);
}

/**
 * The Farcaster pre-link, read off Privy's linked accounts.
 *
 * A player who signs in on web with email and then opens the mini app
 * authenticates to Privy with a Farcaster account Privy has never seen, and
 * gets a new DID: a new backend account with no XP, no leagues, no rewards,
 * and no way to merge. Linking first makes the mini app resolve to the account
 * they already have.
 *
 * `linkFarcaster()` opens Privy's QR modal, so a failure after that point
 * arrives only through `onError` — hence the local error state.
 */
function useFarcasterLink(user: ReturnType<typeof usePrivy>["user"]) {
  const [error, setError] = useState<string | null>(null);
  const fail = useCallback((linkError: unknown) => {
    console.warn("[auth] linkFarcaster failed", linkError);
    setError(linkErrorMessage("Farcaster", linkError));
  }, []);
  const { linkFarcaster } = useLinkAccount({
    // The callbacks are app-wide and name the provider; see `useOAuthLink`.
    onSuccess: ({ linkMethod }) => {
      if (linkMethod === "farcaster") setError(null);
    },
    onError: (linkError, { linkMethod }) => {
      if (linkMethod === "farcaster") fail(linkError);
    },
  });

  const account = user?.linkedAccounts?.find(
    (linked) => linked.type === "farcaster",
  ) as { username?: string | null; fid?: number | null } | undefined;

  // The same guard the adapter gets from `live`, for the same reason: Privy
  // hands back a new `linkFarcaster` on most renders, so a `link` depending on
  // it is new every render — and this object is an effect dependency of the
  // snapshot the parent stores in state, which is a render loop.
  const linkRef = useRef(linkFarcaster);
  linkRef.current = linkFarcaster;
  const link = useCallback(() => {
    setError(null);
    // Typed `() => void`, but it is async and can reject.
    Promise.resolve(linkRef.current()).catch(fail);
  }, [fail]);

  // Memoized on the values, never on `account`: `.find()` returns a new object
  // whenever Privy rebuilds `user`, which is the same loop by another route.
  const linked = account !== undefined;
  const username = account?.username ?? null;
  const fid = account?.fid ?? null;

  return useMemo<FarcasterLink>(
    () => ({ linked, username, fid, link, error }),
    [linked, username, fid, link, error],
  );
}

/**
 * The X (Twitter) link, read off Privy's linked accounts.
 *
 * Twin of `useFarcasterLink` in shape, different in purpose, so neither may be
 * merged into the other. Linking Farcaster prevents a second DID and the loss
 * of everything on the first. Linking X changes nothing about identity: a
 * player who links one is shown by their handle instead of their username
 * (see `docs/DECISIONS.md` #61 A3/B3).
 *
 * "twitter" is in `loginMethods` above, so a player can arrive with a handle
 * they never clicked anything to link. That is why `XHandleBridge` syncs from
 * here rather than from this modal's success callback.
 *
 * Privy's twitter account object exposes `username` (the handle) and `name`
 * (the display name). The handle is what reads as an identity next to a rank.
 */
function useXLink(
  user: ReturnType<typeof usePrivy>["user"],
  fid: number | null,
  miniApp: boolean,
): XLink {
  const { linked, username, link, linkInNewTab, error } = useOAuthLink(
    user,
    "twitter",
    fid,
    miniApp,
  );
  // No "@": one canonical form everywhere. Core's `displayIdentity` adds the
  // sigil at render, and the API's NormalizeXHandle strips it again.
  const handle = username?.replace(/^@/, "") ?? null;

  return useMemo<XLink>(
    () => ({ linked, handle, link, linkInNewTab, error }),
    [linked, handle, link, linkInNewTab, error],
  );
}

/** The Discord link. Linking adds Discord as a sign-in for this DID. */
function useDiscordLink(
  user: ReturnType<typeof usePrivy>["user"],
  fid: number | null,
  miniApp: boolean,
): DiscordLink {
  const {
    linked,
    username: raw,
    link,
    error,
  } = useOAuthLink(user, "discord", fid, miniApp);
  // Discord reports "#0" for an account without a legacy discriminator.
  const username = raw?.replace(/#0$/, "") || null;

  return useMemo<DiscordLink>(
    () => ({ linked, username, link, error }),
    [linked, username, link, error],
  );
}

const OAUTH_PROVIDERS = {
  // Privy kept the pre-rebrand name on the wire.
  twitter: { accountType: "twitter_oauth", label: "X", method: "linkTwitter" },
  discord: {
    accountType: "discord_oauth",
    label: "Discord",
    method: "linkDiscord",
  },
} as const;

/**
 * The row's error for a failed link. A retry cannot fix an account that
 * another League.fun user holds, so that code gets its own message.
 */
function linkErrorMessage(label: string, linkError: unknown): string {
  if (linkError === "linked_to_another_user") {
    return `This ${label} account belongs to another League.fun account. Link a different ${label} account.`;
  }
  return `Couldn't link ${label}. Please try again.`;
}

/** True when a mini app asked for this link and another account is signed in. */
function onWrongAccount(request: LinkRequest | null, fid: number | null) {
  return request !== null && request.fid !== null && request.fid !== fid;
}

function currentPath(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

/**
 * One OAuth account link: the linked username, a `link` that leaves the page,
 * and a `linkInNewTab` that leaves this page in place. The return path is
 * saved first so the player lands back where they started.
 *
 * In a mini app both hand the link to a browser through the host. The OAuth
 * redirect cannot run in the mini app: X and Discord refuse framing. The
 * browser has its own Privy session, so the player may sign in there first.
 * The request carries the mini app's FID, because a link made on another
 * account stays on that account and the mini app never sees it.
 */
function useOAuthLink(
  user: ReturnType<typeof usePrivy>["user"],
  provider: keyof typeof OAUTH_PROVIDERS,
  fid: number | null,
  miniApp: boolean,
) {
  const { accountType, label, method } = OAUTH_PROVIDERS[provider];
  const [error, setError] = useState<string | null>(null);
  const fail = useCallback(
    (linkError: unknown) => {
      console.warn(`[auth] link ${provider} failed`, linkError);
      setError(linkErrorMessage(label, linkError));
    },
    [provider, label],
  );
  const linkProvider = useLinkAccount({
    // Privy's link callbacks are an app-level channel that names the provider
    // (`PrivyEvents['linkAccount']`). Each hook keeps only its own, or a
    // failed Discord link would also put an error in the X row.
    onSuccess: ({ linkMethod }) => {
      if (linkMethod === provider) setError(null);
    },
    onError: (linkError, { linkMethod }) => {
      if (linkMethod === provider) fail(linkError);
    },
  })[method];

  const account = user?.linkedAccounts?.find(
    (linked) => linked.type === accountType,
  ) as { username?: string | null } | undefined;

  // Stable for the same reason as `useFarcasterLink`'s — see the note there.
  const linkRef = useRef(linkProvider);
  linkRef.current = linkProvider;
  const redirectToProvider = useCallback(
    (returnPath: string) => {
      setError(null);
      rememberOAuthReturnPath(returnPath);
      // Typed `() => void`, but it is async and can reject: Privy throws when
      // its own user already has this account type.
      Promise.resolve(linkRef.current()).catch(fail);
    },
    [fail],
  );

  const linked = account !== undefined;
  const username = account?.username ?? null;

  // The row's button stays on screen beside the error, so it checks too.
  const wrongAccountError = `Sign in with the Farcaster account you use in the mini app to link ${label}.`;
  const linkHere = useCallback(() => {
    if (onWrongAccount(pendingLinkRequest(provider), fid)) {
      setError(wrongAccountError);
    } else {
      redirectToProvider(currentPath());
    }
  }, [provider, fid, wrongAccountError, redirectToProvider]);

  const { refreshUser } = useUser();
  const refreshRef = useRef(refreshUser);
  refreshRef.current = refreshUser;
  const [awaitingTab, setAwaitingTab] = useState(false);
  const linkInTab = useCallback(() => {
    if (onWrongAccount(pendingLinkRequest(provider), fid)) {
      setError(wrongAccountError);
      return;
    }
    setError(null);
    if (openLinkTab(provider)) setAwaitingTab(true);
    else linkHere();
  }, [provider, fid, wrongAccountError, linkHere]);
  const linkInBrowser = useCallback(() => {
    setError(null);
    setAwaitingTab(true);
    openUrlThroughHost(miniAppLinkUrl(provider, fid)).catch(
      (openError: unknown) => {
        console.warn(`[auth] open ${provider} link failed`, openError);
        setAwaitingTab(false);
        setError(`Couldn't open a browser to link ${label}. Please try again.`);
      },
    );
  }, [provider, fid, label]);

  // The tab or browser that was asked to link starts the link here. The
  // request waits through a sign-in, and through a sign-in on the wrong
  // account: the player can sign out and sign in on the right one.
  const signedIn = user != null;
  useEffect(() => {
    if (miniApp || !signedIn) return;
    const request = pendingLinkRequest(provider);
    if (!request) return;
    if (onWrongAccount(request, fid)) {
      setError(wrongAccountError);
      return;
    }
    clearLinkRequest();
    if (linked) return;
    redirectToProvider(
      request.fid === null ? currentPath() : MINI_APP_LINK_PAGE,
    );
  }, [
    miniApp,
    signedIn,
    provider,
    linked,
    fid,
    wrongAccountError,
    redirectToProvider,
  ]);

  // Privy does not tell this tab about a link made in another tab.
  useEffect(() => {
    if (!awaitingTab || linked) return;
    // One return to the tab fires both events.
    let inFlight = false;
    const refresh = () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      refreshRef
        .current()
        .catch((refreshError: unknown) => {
          console.warn("[auth] refresh after link tab failed", refreshError);
        })
        .finally(() => {
          inFlight = false;
        });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [awaitingTab, linked]);

  const link = miniApp ? linkInBrowser : linkHere;
  const linkInNewTab = miniApp ? linkInBrowser : linkInTab;
  return useMemo(
    () => ({ linked, username, link, linkInNewTab, error }),
    [linked, username, link, linkInNewTab, error],
  );
}

const NO_WALLETS: readonly EmbeddedWalletRef[] = [];
const NO_EXTERNAL_WALLETS: readonly LinkedExternalWalletRef[] = [];
const NO_SOLANA_WALLETS: readonly LinkedSolanaWalletRef[] = [];

/** Stabilized on a value key, as `useLinkedExternalWalletSet` is. */
function useLinkedSolanaWalletSet(
  user: ReturnType<typeof usePrivy>["user"],
  connectors: readonly ConnectedStandardSolanaWallet[],
): readonly LinkedSolanaWalletRef[] {
  const merged = listLinkedSolanaWallets(
    (user?.linkedAccounts ?? []) as unknown as readonly WalletLike[],
    connectors as unknown as readonly WalletLike[],
  );
  const key = merged
    .map((wallet) => `${wallet.address}:${wallet.connected}`)
    .join(",");
  const stable = useRef<{
    key: string;
    value: readonly LinkedSolanaWalletRef[];
  }>({ key: "", value: NO_SOLANA_WALLETS });
  if (stable.current.key !== key) {
    stable.current = {
      key,
      value: merged.length === 0 ? NO_SOLANA_WALLETS : merged,
    };
  }
  return stable.current.value;
}

function useLinkedExternalWalletSet(
  user: ReturnType<typeof usePrivy>["user"],
  wallets: ReturnType<typeof useWallets>["wallets"],
): readonly LinkedExternalWalletRef[] {
  const merged = listLinkedExternalWallets(
    (user?.linkedAccounts ?? []) as unknown as readonly WalletLike[],
    wallets as unknown as readonly WalletLike[],
  );
  const key = merged
    .map((wallet) => `${wallet.address.toLowerCase()}:${wallet.connected}`)
    .join(",");
  const stable = useRef<{
    key: string;
    value: readonly LinkedExternalWalletRef[];
  }>({ key: "", value: NO_EXTERNAL_WALLETS });
  if (stable.current.key !== key) {
    stable.current = {
      key,
      value: merged.length === 0 ? NO_EXTERNAL_WALLETS : merged,
    };
  }
  return stable.current.value;
}

/**
 * The complete embedded-wallet set for the DID: core's `listEmbeddedWallets`
 * merge of `linkedAccounts` (complete from the first authenticated render,
 * carries the HD indices) and `useWallets()` (knows which have live
 * connectors).
 *
 * Stabilized on a value key, the same discipline as `useFarcasterLink`'s memo.
 * Privy rebuilds `user` and `wallets` on most renders, so memoizing on their
 * identities produces a new array every render, and this array is an effect
 * dependency of the snapshot the parent stores in state.
 */
function useEmbeddedWalletSet(
  user: ReturnType<typeof usePrivy>["user"],
  wallets: ReturnType<typeof useWallets>["wallets"],
): readonly EmbeddedWalletRef[] {
  const merged = listEmbeddedWallets(
    (user?.linkedAccounts ?? []) as unknown as readonly WalletLike[],
    wallets as unknown as readonly WalletLike[],
  );
  const key = merged
    .map(
      (w) =>
        `${w.address.toLowerCase()}:${w.walletIndex ?? "-"}:${w.connected}`,
    )
    .join(",");

  // Written during render, the same pattern as `live` above: the ref must
  // never lag the render that is committing.
  const stable = useRef<{ key: string; value: readonly EmbeddedWalletRef[] }>({
    key: "",
    value: NO_WALLETS,
  });
  if (stable.current.key !== key) {
    stable.current = { key, value: merged.length === 0 ? NO_WALLETS : merged };
  }
  return stable.current.value;
}

/** Wait for the canonical connector; using another HD index would split funds. */
function sessionWalletFrom(wallets: readonly EmbeddedWalletRef[]): {
  address: `0x${string}` | null;
  sponsored: boolean;
} {
  const first = wallets[0];
  return {
    address: first?.connected ? first.address : null,
    sponsored: first?.connected === true,
  };
}

/** The Solana embedded wallet and the two ways Privy signs with it. */
interface SolanaSession {
  address: string | null;
  wallet: ConnectedStandardSolanaWallet | null;
  /** Every Solana connector, brought wallets included. */
  connectors: readonly ConnectedStandardSolanaWallet[];
  signAndSend: ReturnType<
    typeof useSignAndSendSolana
  >["signAndSendTransaction"];
  sign: ReturnType<typeof useSignSolana>["signTransaction"];
}

/**
 * The managed Solana wallet at HD index 0, after its connector hydrates.
 * Other indices never sign (DECISIONS 2026-09-29 #2).
 */
function useSolanaSession(
  user: ReturnType<typeof usePrivy>["user"],
): SolanaSession {
  const { wallets } = useSolanaWallets();
  const { signAndSendTransaction } = useSignAndSendSolana();
  const { signTransaction } = useSignSolana();
  const linked = (user?.linkedAccounts ?? []) as unknown as WalletLike[];
  const managed = selectWalletByStableOrder(
    linked.filter(
      (account) =>
        isManagedEmbeddedSolanaWallet(account) && account.walletIndex === 0,
    ),
  );
  const wallet = managed
    ? (wallets.find(
        (candidate) => candidate.address === String(managed.address),
      ) ?? null)
    : null;
  const address = wallet?.address ?? null;
  return useMemo(
    () => ({
      address,
      wallet,
      connectors: wallets,
      signAndSend: signAndSendTransaction,
      sign: signTransaction,
    }),
    [address, wallet, wallets, signAndSendTransaction, signTransaction],
  );
}

/**
 * Privy sends and sponsors on the clusters it knows. On any other cluster,
 * such as the local validator, Privy signs and the app sends.
 */
async function sendWithPrivySolana(
  session: SolanaSession,
  brought: readonly LinkedSolanaWalletRef[],
  tx: SolanaSendRequest,
  options: { sponsor: boolean; silent: boolean },
): Promise<{ signature: string }> {
  if (tx.from !== session.address) {
    return sendFromBroughtSolanaWallet(session, brought, tx);
  }
  const wallet = session.wallet;
  if (!wallet || wallet.address !== tx.from) {
    throw new Error("No wallet connector for this Solana wallet.");
  }
  const compiled = await compileSolanaTransaction(tx);
  const transaction = transactionBytes(compiled.transaction);
  const uiOptions = options.silent
    ? { uiOptions: { showWalletUIs: false } }
    : {};
  const cluster = privyCluster(tx.chain);
  if (cluster) {
    let signature: Uint8Array;
    try {
      ({ signature } = await session.signAndSend({
        transaction,
        wallet,
        chain: cluster,
        options: { sponsor: options.sponsor, ...uiOptions },
      }));
    } catch (error) {
      // Privy's server broadcasts, so a lost answer may hide a landed send.
      throw unlessProvablyUnsent(error);
    }
    const text = signatureText(signature);
    try {
      await confirmSolanaSignature(text, compiled.lastValidBlockHeight);
    } catch (error) {
      throw afterSolanaBroadcastFailure(error);
    }
    return { signature: text };
  }
  const { signedTransaction } = await session.sign({
    transaction,
    wallet,
    options: uiOptions,
  });
  return {
    signature: await sendSignedBytes(
      signedTransaction,
      compiled.lastValidBlockHeight,
    ),
  };
}

type SolanaSendRequest = Parameters<
  NonNullable<PrivyBridge["sendSolanaTransaction"]>
>[0];

/**
 * A deposit from a wallet the player brought. That wallet shows its own
 * prompt and pays its own fee. The app prefers to send the signed bytes
 * itself, so the confirmation is the same as for every other send. A wallet
 * that cannot only sign sends, and Privy never sponsors it.
 */
async function sendFromBroughtSolanaWallet(
  session: SolanaSession,
  brought: readonly LinkedSolanaWalletRef[],
  tx: SolanaSendRequest,
): Promise<{ signature: string }> {
  const linked = brought.some((wallet) => wallet.address === tx.from);
  const wallet = linked
    ? session.connectors.find((candidate) => candidate.address === tx.from)
    : undefined;
  if (!wallet) {
    throw new HostTxError(
      "unavailable",
      "Connect the wallet you pay from and try again. Nothing was sent.",
    );
  }
  // The tap must reach the wallet inside Chrome's user-gesture window, so it
  // makes one RPC call, for the blockhash. A deposit is small enough without
  // lookup tables, and fetching them would be a second call.
  let compiled: Awaited<ReturnType<typeof compileSolanaTransaction>>;
  try {
    compiled = await compileSolanaTransaction({ ...tx, lookupTables: [] });
  } catch (error) {
    throw unsignedFailure(error);
  }
  const transaction = transactionBytes(compiled.transaction);
  // Privy asks the wallet for mainnet when no chain is given.
  const cluster = privyCluster(tx.chain);
  if ("solana:signTransaction" in wallet.standardWallet.features) {
    let signedTransaction: Uint8Array;
    try {
      ({ signedTransaction } = await session.sign({
        transaction,
        wallet,
        ...(cluster ? { chain: cluster } : {}),
      }));
    } catch (error) {
      throw unsignedFailure(error);
    }
    return {
      signature: await sendSignedBytes(
        signedTransaction,
        compiled.lastValidBlockHeight,
        { unsentOnPreflightRefusal: true },
      ),
    };
  }
  if (!cluster) {
    throw new HostTxError(
      "unavailable",
      "That wallet cannot sign on this network. Nothing was sent.",
    );
  }
  let signature: Uint8Array;
  try {
    ({ signature } = await session.signAndSend({
      transaction,
      wallet,
      chain: cluster,
      options: { sponsor: false },
    }));
  } catch (error) {
    throw broughtSendFailure(error);
  }
  const text = signatureText(signature);
  try {
    await confirmSolanaSignature(text, compiled.lastValidBlockHeight);
  } catch (error) {
    throw afterSolanaBroadcastFailure(error);
  }
  return { signature: text };
}

/**
 * A wallet that did not sign sent nothing, so the failure stays retryable.
 * Privy and MWA each wrap the wallet's error, so the kind comes from the
 * first error in the cause chain that says what happened. A decline is MWA
 * code -3 at any depth.
 */
function unsignedFailure(error: unknown): HostTxError {
  const chain = causeChain(error);
  for (const current of chain) {
    const kind = classifyTxErrorKind(current);
    if (kind !== "unknown" && kind !== "timeout") {
      // A shortfall keeps every link's words, so core can tell SOL from USDC.
      const message =
        kind === "insufficient_funds"
          ? chain.map(diagnosticText).join(" | ")
          : messageText(current);
      return new HostTxError(kind, message, { nonRetryable: false });
    }
  }
  return new HostTxError(
    "unavailable",
    "The wallet did not sign. Nothing was sent. Try again.",
    { nonRetryable: false },
  );
}

/**
 * A wallet that sends for itself. Privy and MWA each wrap the wallet's error,
 * so the codes are read at any depth, before any text. MWA -4
 * (`ERROR_NOT_SUBMITTED`) means the wallet may have sent, whatever the text
 * says. MWA -3 is a decline.
 */
function broughtSendFailure(error: unknown): HostTxError {
  let declined = false;
  for (const current of causeChain(error)) {
    if (typeof current !== "object") continue;
    const code = (current as { code?: unknown }).code;
    if (code === MWA_NOT_SUBMITTED) {
      return new HostTxError(
        "unknown",
        "The wallet may have sent the transfer.",
        { nonRetryable: true },
      );
    }
    if (code === MWA_NOT_SIGNED) declined = true;
  }
  if (declined) {
    return new HostTxError("rejected", messageText(error), {
      nonRetryable: false,
    });
  }
  return unlessProvablyUnsent(error);
}

/**
 * Every link in an error's `cause` chain, outermost first, each once. A
 * string link ends the chain: some wallets reject with a bare string.
 */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current && !chain.includes(current)) {
    chain.push(current);
    if (typeof current !== "object") break;
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

const MWA_NOT_SIGNED = -3;
const MWA_NOT_SUBMITTED = -4;

/** A link's message with the `shortMessage` and `details` that viem adds. */
function diagnosticText(error: unknown): string {
  if (typeof error === "string") return error;
  const parts = error as {
    message?: unknown;
    shortMessage?: unknown;
    details?: unknown;
  } | null;
  return [parts?.message, parts?.shortMessage, parts?.details]
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" | ");
}

function messageText(error: unknown): string {
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "The wallet did not sign.";
}

/**
 * Reports Privy's login, link and wallet-creation errors with only the flow
 * and the `PrivyErrorCode` (docs/DECISIONS.md, 2026-11-11). Privy's event
 * callbacks are app-wide, so these subscribers see the errors of every
 * caller, including the login modal. Privy calls the wallet-creation
 * callback for its own checks only, not for a create request that fails;
 * `useEnsureWallet` reports that case itself.
 */
function usePrivyErrorReports(): void {
  useLogin({
    onError: (code) => void capturePrivyError("login", code),
  });
  useLinkAccount({
    onError: (code) => void capturePrivyError("link", code),
  });
  useCreateWallet({
    onError: (code) => void capturePrivyError("create_wallet", code),
  });
}
