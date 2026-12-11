import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MaintenanceRedirect } from "./MaintenanceRedirect";

const assign = vi.fn();

function renderWith(type: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve({ type })),
  );
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <MaintenanceRedirect />
    </QueryClientProvider>,
  );
}

describe("MaintenanceRedirect", () => {
  beforeEach(() => {
    vi.stubGlobal("location", { ...window.location, assign });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    assign.mockClear();
  });

  it("leaves for the maintenance path when the web host redirects", async () => {
    renderWith("opaqueredirect");
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/maintenance"));
  });

  it("asks again at the next check when the player stayed on the page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ type: "opaqueredirect" })),
    );
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MaintenanceRedirect />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    // The navigation was cancelled ("Stay"), so the page is still here.
    await client.refetchQueries({ queryKey: ["maintenance", "probe"] });
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(2));
  });

  it("stays when the web host answers normally", async () => {
    renderWith("basic");
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(assign).not.toHaveBeenCalled();
  });
});
