/**
 * The "don't ask me again" latch for the Farcaster add-mini-app prompt.
 *
 * `addMiniApp()` opens a sheet drawn by the player's client, and an app that
 * re-opens it every visit is one the player learns to close reflexively, after
 * which it can never be added at all. So the opportunistic prompt is offered
 * once and, once declined, never again; the profile page keeps a permanent,
 * non-modal control for anyone who changes their mind.
 *
 * Both shapes of "no" are recorded: closing our own card, and rejecting the
 * host's sheet. They mean the same thing to the player.
 *
 * Storage failures degrade to "we forgot you declined", so the prompt may
 * appear once more, never to a throw inside a render.
 */

const DECLINED_KEY = "leaguefun.miniapp.addDeclined";

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export const miniappPromptStore = {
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

  /** Test seam, and the reset behind the profile page's own control. */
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
