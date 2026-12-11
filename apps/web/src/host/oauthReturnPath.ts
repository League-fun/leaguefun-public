const KEY = "leaguefun.oauthReturnPath.v1";

interface ReturnPaths {
  success: string;
  failure: string;
}

function safePath(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    return null;
  }
  try {
    const url = new URL(path, window.location.origin);
    return url.origin === window.location.origin
      ? `${url.pathname}${url.search}${url.hash}`
      : null;
  } catch {
    return null;
  }
}

/** Keep the in-app destination across Privy's full-page OAuth round trip. */
export function rememberOAuthReturnPath(
  path: string,
  failurePath = path,
): void {
  const success = safePath(path);
  const failure = safePath(failurePath);
  if (!success || !failure) return;
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ success, failure }));
  } catch {
    // Auth still works if the browser disables session storage.
  }
}

export function clearOAuthReturnPath(): void {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // Storage can be disabled without breaking auth.
  }
}

export function consumeOAuthReturnPath(authenticated = true): string {
  let paths: ReturnPaths | null = null;
  try {
    const stored = window.sessionStorage.getItem(KEY);
    if (stored) paths = JSON.parse(stored) as ReturnPaths;
  } catch {
    // A corrupt or inaccessible value cannot determine navigation.
  }
  clearOAuthReturnPath();
  const path = authenticated ? paths?.success : paths?.failure;
  return (
    (typeof path === "string" && safePath(path)) ||
    (authenticated ? "/leagues" : "/login")
  );
}
