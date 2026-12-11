/**
 * The "don't ask me again" latch for the post-join web-push prompt.
 *
 * The twin of `miniappPromptStore`, kept separate: a player can be on both
 * surfaces, and declining the Farcaster client's add-sheet says nothing about
 * wanting browser notifications on a laptop. One latch for both would silence
 * a channel the player never refused.
 *
 * `Notification.requestPermission()` is effectively one-shot. A dismissed
 * prompt leaves permission at `default`, but browsers treat repeated asks as
 * abuse and can suppress the prompt for the origin outright, so a card that
 * reappears on every join burns the ability to ask. Offered once, and after
 * that only from the settings screen.
 *
 * Storage failures degrade to "we forgot you declined", so the prompt may
 * appear once more, never to a throw inside a render.
 */

const DECLINED_KEY = "leaguefun.push.promptDeclined";

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export const pushPromptStore = {
  hasDeclined(): boolean {
    const storage = safeStorage();
    if (!storage) return false;
    try {
      return storage.getItem(DECLINED_KEY) === "1";
    } catch {
      return false;
    }
  },

  markDeclined(): void {
    const storage = safeStorage();
    if (!storage) return;
    try {
      storage.setItem(DECLINED_KEY, "1");
    } catch {
      // The prompt is offered once more.
    }
  },

  /** Test seam, and the reset behind the settings screen's own control. */
  clearDeclined(): void {
    const storage = safeStorage();
    if (!storage) return;
    try {
      storage.removeItem(DECLINED_KEY);
    } catch {
      // Nothing useful to do.
    }
  },
};
