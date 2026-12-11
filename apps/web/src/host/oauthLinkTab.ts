const PARAM = "lf_link";
const FID_PARAM = "lf_fid";
const KEY = "leaguefun.oauthLinkRequest.v1";

/** The page a mini app link lands on: it shows the result on every account. */
export const MINI_APP_LINK_PAGE = "/profile";

export interface LinkRequest {
  provider: string;
  /**
   * The Farcaster ID of the mini app account that asked. Null when a web tab
   * asked: that tab shares this browser's session, so it cannot differ.
   */
  fid: number | null;
}

/**
 * Opens this page in a second tab that starts the OAuth link for `provider`.
 * Returns false when the browser blocks the tab.
 *
 * The tab must have no opener. Privy treats an OAuth return with an opener as
 * its popup flow and posts the code to the opener, which nothing redeems.
 */
export function openLinkTab(provider: string): boolean {
  const url = new URL(window.location.href);
  url.searchParams.set(PARAM, provider);
  // `noopener` would make window.open return null, so a blocked tab would
  // look the same as an open one.
  const tab = window.open("", "_blank");
  if (!tab) return false;
  tab.opener = null;
  tab.location.href = url.toString();
  return true;
}

/**
 * The URL a mini app hands the host, so the OAuth link runs in a browser. X
 * and Discord refuse framing, so the link cannot run in the mini app's iframe.
 *
 * It names no page of the mini app: the browser has no drafted team to keep,
 * and a copied query could carry `miniapp`, which forces mini app mode.
 */
export function miniAppLinkUrl(provider: string, fid: number | null): string {
  const url = new URL(MINI_APP_LINK_PAGE, window.location.origin);
  url.searchParams.set(PARAM, provider);
  if (fid !== null) url.searchParams.set(FID_PARAM, String(fid));
  return url.toString();
}

function parseFid(value: string | null): number | null {
  const fid = Number(value);
  return value !== null && Number.isSafeInteger(fid) && fid > 0 ? fid : null;
}

/**
 * Moves a link request from the URL to this tab's session storage. `main.tsx`
 * calls it at boot. The request must outlive the sign-in: `RequireAuth` drops
 * the query on its way to /login, before the Privy chunk loads, and a modal
 * sign-in finishes while the page is still /login.
 */
export function captureLinkRequest(): void {
  const url = new URL(window.location.href);
  const provider = url.searchParams.get(PARAM);
  if (!provider) return;
  const request: LinkRequest = {
    provider,
    fid: parseFid(url.searchParams.get(FID_PARAM)),
  };
  url.searchParams.delete(PARAM);
  url.searchParams.delete(FID_PARAM);
  window.history.replaceState(
    window.history.state,
    "",
    `${url.pathname}${url.search}${url.hash}`,
  );
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(request));
  } catch {
    // With no session storage the player links from the profile page.
  }
}

function readLinkRequest(): LinkRequest | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as LinkRequest) : null;
  } catch {
    return null;
  }
}

/** The link request waiting in this tab for `provider`, if there is one. */
export function pendingLinkRequest(provider: string): LinkRequest | null {
  const request = readLinkRequest();
  return request?.provider === provider ? request : null;
}

/** True while this tab holds a link that a mini app account asked for. */
export function miniAppLinkPending(): boolean {
  return (readLinkRequest()?.fid ?? null) !== null;
}

export function clearLinkRequest(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was stored.
  }
}
