/**
 * Run `task` while this browser holds the named Web Lock, so two tabs never
 * run it at once. Without Web Locks it runs unguarded: the persisted records
 * still stop a retry in the same tab.
 */
export function withBrowserLock<T>(
  name: string,
  task: () => Promise<T>,
): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(name, task) : task();
}

/**
 * Run `task` only if this browser's named Web Lock is free right now, and
 * return `"busy"` if another tab holds it. It never queues: a queued payment
 * would open a second wallet prompt after the first one ends.
 */
export function withBrowserLockIfFree<T>(
  name: string,
  task: () => Promise<T>,
): Promise<T | "busy"> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return task();
  return locks.request(name, { ifAvailable: true }, (lock) =>
    lock ? task() : "busy",
  );
}
