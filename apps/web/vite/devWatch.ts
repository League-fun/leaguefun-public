import type { WatchOptions } from "vite";

// Test runs write reports under the app while the dev server serves it. A
// watched write there makes vite reload every open page, which fails whatever
// browser test is on that page.
const IGNORED_OUTPUT = [
  "**/coverage/**",
  "**/playwright-report/**",
  "**/test-results/**",
];

/** The dev server's watcher. `poll` is for bind mounts without inotify. */
export function devWatch(poll: boolean): WatchOptions {
  return poll
    ? { usePolling: true, interval: 300, ignored: IGNORED_OUTPUT }
    : { ignored: IGNORED_OUTPUT };
}
