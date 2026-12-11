import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ToastProvider } from "@leaguefun/ui";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UpdatePrompt } from "./UpdatePrompt";

const updateServiceWorker = vi.fn();
let needRefresh = false;
/**
 * When set, the hook hands back a fresh `updateServiceWorker` identity on every
 * render, so the toast effect re-runs while `needRefresh` stays true. That is
 * the only way to exercise the latch from outside.
 */
let unstableUpdater = false;

vi.mock("virtual:pwa-register/react", () => ({
  useRegisterSW: () => ({
    needRefresh: [needRefresh, vi.fn()],
    offlineReady: [false, vi.fn()],
    updateServiceWorker: unstableUpdater
      ? (reload?: boolean) => updateServiceWorker(reload)
      : updateServiceWorker,
  }),
}));

beforeEach(() => {
  needRefresh = false;
  unstableUpdater = false;
  updateServiceWorker.mockClear();
});

function renderPrompt() {
  return render(
    <ToastProvider>
      <UpdatePrompt />
    </ToastProvider>,
  );
}

describe("UpdatePrompt", () => {
  it("says nothing while no new build is waiting", () => {
    renderPrompt();
    expect(screen.queryByText(/new version/i)).toBeNull();
  });

  it("offers a Reload that activates the waiting worker", () => {
    needRefresh = true;
    renderPrompt();

    expect(
      screen.getByText("A new version of League.fun is ready."),
    ).toBeTruthy();
    const reload = screen.getByRole("button", { name: "Reload" });
    reload.click();

    // Without `true` the worker activates and the user keeps the old shell.
    expect(updateServiceWorker).toHaveBeenCalledWith(true);
  });

  it("raises one toast per waiting build, not one per effect run", () => {
    // The toast carries an action and never auto-dismisses, so two would both
    // sit there permanently. A fresh updater each render reproduces the changed
    // identity that re-runs the effect while `needRefresh` is still true.
    needRefresh = true;
    unstableUpdater = true;
    const { rerender } = renderPrompt();

    rerender(
      <ToastProvider>
        <UpdatePrompt />
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <UpdatePrompt />
      </ToastProvider>,
    );

    expect(
      screen.getAllByText("A new version of League.fun is ready."),
    ).toHaveLength(1);
  });

  /**
   * Mounted inside `Layout`, the prompt cannot reach `/` or `/home`,
   * which render outside it — so the placement is what this pins,
   * and only reading the source can. `main.tsx` calls `createRoot` on import,
   * so a test cannot import it.
   *
   * Comments are stripped first: a commented-out or `{false && ...}` mount
   * satisfies a bare substring check while nothing renders.
   */
  it("is mounted exactly once, at the app root, not in a page layout", () => {
    const files = sourceFiles(repoFile("apps/web/src"));
    expect(files.length).toBeGreaterThan(50);

    const mounts = files.filter((file) =>
      stripComments(readFileSync(file, "utf8")).includes("<UpdatePrompt"),
    );

    // A second copy anywhere would double-register the toast.
    expect(mounts.map((f) => f.replace(/.*\/apps\/web\//, ""))).toEqual([
      "src/main.tsx",
    ]);

    // Mounted outside the ToastProvider, `useToast` throws and the prompt
    // never appears.
    const main = stripComments(readFileSync(mounts[0] as string, "utf8"));
    const provider = main.indexOf("<ToastProvider>");
    const mount = main.indexOf("<UpdatePrompt");
    const close = main.indexOf("</ToastProvider>");
    expect(provider).toBeGreaterThan(-1);
    expect(mount).toBeGreaterThan(provider);
    expect(mount).toBeLessThan(close);
  });
});

/** Every .ts/.tsx file under `dir`, recursively. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    // Tests excluded: a mount in a test is not a mount in the app.
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
      out.push(full);
  }
  return out;
}

/**
 * Block and line comments removed, so a commented-out mount does not read as a
 * mount. It does not understand strings, which is enough for asking whether a
 * JSX tag appears in live code.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/**
 * A path at or above the working directory, so this passes whether vitest runs
 * from apps/web or the repo root.
 */
function repoFile(relative: string): string {
  let dir = process.cwd();
  for (let up = 0; up < 6; up += 1) {
    const candidate = join(dir, relative);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`${relative} not found at or above ${process.cwd()}`);
}
