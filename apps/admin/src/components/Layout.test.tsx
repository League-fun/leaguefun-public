import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adminApi } from "../lib/api";
import { Layout } from "./Layout";

function renderLayout() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: <Layout />,
        children: [{ index: true, element: <p>Home</p> }],
      },
      { path: "/login", element: <p>Login screen</p> },
    ],
    { initialEntries: ["/"] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Layout sign out", () => {
  it("stays on the page and offers a retry when logout fails", async () => {
    vi.spyOn(adminApi, "chains").mockResolvedValue({
      ok: true,
      data: { chains: [], has_alerts: false },
    });
    vi.spyOn(adminApi, "session").mockResolvedValue({
      ok: false,
      error: "offline",
      code: null,
      status: 0,
    });
    const logout = vi
      .spyOn(adminApi, "logout")
      .mockResolvedValueOnce({
        ok: false,
        error: "Network error",
        code: null,
        status: 0,
      })
      .mockResolvedValueOnce({ ok: true, data: undefined });
    const router = renderLayout();

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Sign-out failed. Your session may still be active.",
    );
    expect(router.state.location.pathname).toBe("/");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(logout).toHaveBeenCalledTimes(2);
  });
});
