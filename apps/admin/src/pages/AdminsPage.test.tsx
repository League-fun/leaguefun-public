import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AdminsPage } from "./AdminsPage";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("creates credentials, explains manual delivery, and clears them on dismissal", async () => {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        email: "admin@example.com",
        initial_password: "generated-test-password",
      }),
      { status: 201 },
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AdminsPage />
    </QueryClientProvider>,
  );
  screen.getByText(/does not send an email/);
  fireEvent.change(screen.getByLabelText("Admin email"), {
    target: { value: "admin@example.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create admin account" }));
  await screen.findByDisplayValue("generated-test-password");
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/admin/admins",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ email: "admin@example.com" }),
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.queryByDisplayValue("generated-test-password")).toBeNull();
});

it("shows creation errors without claiming the account was created", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "Account already exists" }), {
        status: 409,
      }),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AdminsPage />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Admin email"), {
    target: { value: "admin@example.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create admin account" }));
  await screen.findByText("Account already exists");
  expect(screen.queryByLabelText("Initial password")).toBeNull();
});
