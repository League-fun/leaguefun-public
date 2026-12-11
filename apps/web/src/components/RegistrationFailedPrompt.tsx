import { useToast } from "@leaguefun/ui";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useAuth } from "../host/AuthProvider";
import { registrationStatus } from "../lib/registrationStatus";
import { reloadOntoLatestBuild } from "../lib/staleBuild";

/**
 * Tells a signed-in player that their account could not be created, and offers
 * a reload, which runs registration again. Without it every screen that reads
 * `/users/self` shows a generic error with nothing to act on.
 *
 * Mounted at the app root beside `UpdatePrompt`, so it reaches every route.
 */
export function RegistrationFailedPrompt() {
  const { toast, dismiss } = useToast();
  const { did } = useAuth();
  const failureKey = useSyncExternalStore(
    registrationStatus.subscribe,
    () => registrationStatus.failureKey(did),
    () => null,
  );

  // The toast has an action, so it never expires. This component takes it
  // down when the failure no longer applies: the account now exists, or the
  // player signed out or switched accounts.
  const shown = useRef<{ key: string; id: number } | null>(null);

  useEffect(() => {
    if (shown.current?.key === failureKey) return;
    if (shown.current) dismiss(shown.current.id);
    shown.current = null;
    if (failureKey === null) return;
    const id = toast({
      message: "We couldn't finish setting up your account.",
      tone: "error",
      action: {
        label: "Reload",
        onClick: () => void reloadOntoLatestBuild(),
      },
    });
    shown.current = { key: failureKey, id };
  }, [failureKey, toast, dismiss]);

  return null;
}
