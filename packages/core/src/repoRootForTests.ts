import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Walks up from a test file's own location to the monorepo root, identified
 * by `pnpm-workspace.yaml`. Test-only: it exists so a conformance test can
 * read a sibling package's source (Gateway.sol, a JSON fixture) with a path
 * that survives being run from any working directory, not just the repo
 * root. Shared by every conformance test that needs it, rather than each one
 * re-deriving it — see money.conformance.test.ts and
 * notifications.matchCopy.test.ts.
 */
export function repoRoot(fromFileUrl: string): string {
  let dir = dirname(fileURLToPath(fromFileUrl));
  for (;;) {
    try {
      statSync(join(dir, "pnpm-workspace.yaml"));
      return dir;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) {
        throw new Error(
          `repoRoot: no pnpm-workspace.yaml in any parent of ${fromFileUrl}`,
        );
      }
      dir = parent;
    }
  }
}
