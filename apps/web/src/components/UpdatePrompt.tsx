import { useRegisterSW } from "virtual:pwa-register/react";
import { useToast } from "@leaguefun/ui";
import { useEffect, useRef } from "react";

/**
 * The service-worker update prompt.
 *
 * An installed PWA serves its precached shell until a new worker takes over,
 * so without this a user sits on a stale build indefinitely. The toast carries
 * an action and therefore never auto-dismisses. Reloading is not automatic: an
 * unannounced refresh mid-join would interrupt a wallet flow with money in it.
 *
 * Mounted at the app root (`main.tsx`), not in `Layout`: `/` and `/home`
 * skip Layout, and a player on those routes must still be told.
 */
export function UpdatePrompt() {
  const { toast } = useToast();
  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisterError(error) {
      console.warn("[pwa] service worker registration failed", error);
    },
  });

  /**
   * One toast per waiting build. The effect lists `toast` and
   * `updateServiceWorker`; if either identity changed while `needRefresh`
   * stayed true, a second permanent "Reload" would stack on the first and
   * neither would dismiss. Both are stable today, so the latch guards the edit
   * that makes one unstable.
   */
  const shown = useRef(false);

  useEffect(() => {
    if (!needRefresh || shown.current) return;
    shown.current = true;
    toast({
      message: "A new version of League.fun is ready.",
      action: {
        label: "Reload",
        // `true` tells workbox to reload once the new worker controls the page.
        onClick: () => void updateServiceWorker(true),
      },
    });
  }, [needRefresh, toast, updateServiceWorker]);

  return null;
}
