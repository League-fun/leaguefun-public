import type { User } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditProfileModal } from "./EditProfileModal";

const authMock = vi.hoisted(() => ({
  x: null as null | {
    linked: boolean;
    handle: string | null;
    link: () => void;
    error: string | null;
  },
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({ x: authMock.x }),
}));

/**
 * The mascot picker grid: 10 preset
 * icons (`apps/web/public/player/`, mapped 1..10 by `playerMascot.ts`), a
 * live preview, and a save that carries the chosen `pfp_index` through the
 * existing `updateSelf` mutation. `buildUpdate`'s own request-shaping rules
 * (omit/clear/three-state) have their unit tests in `ProfilePage.test.tsx`;
 * this file is about what a click on a mascot actually does.
 */

function user(overrides: Partial<User> = {}): User {
  return {
    privy_user_id: "did:privy:me",
    username: "player_one",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    claimed_badge: null,
    claimed_at: null,
    pfp_index: 2,
    status: "gm",
    x_handle: null,
    rank_change: null,
    onboarded_at: null,
    total_volume: 0,
    xp: 0,
    global_rank: 0,
    leagues_won: 0,
    leagues_lost: 0,
    win_rate: null,
    ...overrides,
  };
}

/** Route-aware fetch stub that records calls (method + parsed body). */
function stubApi(routes: Record<string, unknown>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      calls.push({
        url: path,
        method,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const body = routes[`${method} ${path}`] ?? routes[path];
      if (body === undefined) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () =>
            Promise.resolve({ error: `no stub for ${method} ${path}` }),
          text: () => Promise.resolve(""),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

function renderModal(props: { user: User; onClose?: () => void }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <EditProfileModal
          open
          onClose={props.onClose ?? vi.fn()}
          user={props.user}
        />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  authMock.x = null;
});

describe("EditProfileModal — mascot picker", () => {
  it("renders exactly the 10 ported mascots, each with its own accessible name", () => {
    stubApi({});
    renderModal({ user: user() });

    for (const name of [
      "ROBBO",
      "SATOSHI",
      "WIZZER",
      "EVA",
      "CAP",
      "LELLOTHEALIEN",
      "ASTRONAUT",
      "SKIBIDI",
      "NINJA",
      "PYRAMID",
    ]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
  });

  it("marks the user's current pfp_index as pressed", () => {
    stubApi({});
    renderModal({ user: user({ pfp_index: 3 }) });

    expect(
      screen
        .getByRole("button", { name: "WIZZER" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "SATOSHI" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("selecting a mascot updates the pressed state and enables Save", async () => {
    stubApi({});
    renderModal({ user: user({ pfp_index: 1 }) });

    // Same username/status, same pfp_index → nothing to save yet.
    expect(
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "NINJA" }));

    expect(
      screen
        .getByRole("button", { name: "NINJA" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "ROBBO" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("saves the newly picked pfp_index through updateSelf, and only that field", async () => {
    const saved = user({ pfp_index: 9 });
    const calls = stubApi({ "POST /users/self": saved });
    const onClose = vi.fn();
    renderModal({ user: user({ pfp_index: 1 }), onClose });

    fireEvent.click(screen.getByRole("button", { name: "NINJA" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const post = calls.find(
        (call) => call.method === "POST" && call.url === "/users/self",
      );
      // Username and status are untouched → omitted; only pfp_index changed.
      expect(post?.body).toEqual({ pfp_index: 9 });
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("submits on Enter — the fields sit in a form owned by the footer's Save button", async () => {
    const calls = stubApi({
      "POST /users/self": user({ username: "renamed" }),
    });
    renderModal({ user: user() });

    const usernameField = screen.getByLabelText("Username");
    fireEvent.change(usernameField, { target: { value: "renamed" } });

    // Save lives in the modal's footer slot, outside the form element — the
    // `form` attribute ties them together so a real Enter keypress performs
    // implicit submission.
    const form = usernameField.closest("form");
    expect(form, "the profile fields must sit inside a form").not.toBeNull();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save.getAttribute("type")).toBe("submit");
    expect(save.getAttribute("form")).toBe((form as HTMLFormElement).id);

    fireEvent.submit(form as HTMLFormElement);

    await waitFor(() => {
      expect(
        calls.filter(
          (call) => call.method === "POST" && call.url === "/users/self",
        ),
      ).toHaveLength(1);
    });
  });

  it("Enter with nothing changed saves nothing — the dirty guard holds for the form too", () => {
    const calls = stubApi({ "POST /users/self": user() });
    renderModal({ user: user() });

    const form = screen.getByLabelText("Username").closest("form");
    fireEvent.submit(form as HTMLFormElement);

    expect(calls).toHaveLength(0);
  });

  it("re-seeds the picker from the profile when the edit is cancelled", () => {
    stubApi({});
    const onClose = vi.fn();
    renderModal({ user: user({ pfp_index: 1 }), onClose });

    fireEvent.click(screen.getByRole("button", { name: "PYRAMID" }));
    expect(
      screen
        .getByRole("button", { name: "PYRAMID" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    // The unsaved PYRAMID pick is discarded — ROBBO (pfp_index 1) is pressed
    // again, so a cancelled edit doesn't haunt the next open (Modal stays
    // mounted between opens in the real app; only `open` toggles).
    expect(
      screen
        .getByRole("button", { name: "ROBBO" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "PYRAMID" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });
});

describe("EditProfileModal — name switch", () => {
  const xLink = (overrides = {}) => ({
    linked: true,
    handle: "satoshi" as string | null,
    link: vi.fn(),
    error: null as string | null,
    ...overrides,
  });
  const nameSwitch = () =>
    screen.getByRole("switch", { name: "Show my X handle as my name" });
  const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;

  it("is off by default and saves the handle choice", async () => {
    authMock.x = xLink();
    const calls = stubApi({
      "POST /users/self": user({
        x_handle: "satoshi",
        prefers_username: false,
      }),
    });
    renderModal({
      user: user({ x_handle: "satoshi", prefers_username: true }),
    });

    const toggle = nameSwitch();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(disabled(toggle)).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(
        calls.find((c) => c.method === "POST" && c.url === "/users/self")?.body,
      ).toEqual({ prefers_username: false }),
    );
  });

  it("sits directly under the username field", () => {
    authMock.x = xLink();
    stubApi({});
    renderModal({
      user: user({ x_handle: "satoshi", prefers_username: true }),
    });

    const username = screen.getByLabelText("Username");
    const following = username.compareDocumentPosition(nameSwitch());
    expect(following & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const firstMascot = screen.getByRole("button", { name: "ROBBO" });
    expect(
      nameSwitch().compareDocumentPosition(firstMascot) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("re-seeds the choice when the edit is cancelled", () => {
    authMock.x = xLink();
    stubApi({});
    renderModal({
      user: user({ x_handle: "satoshi", prefers_username: true }),
    });

    fireEvent.click(nameSwitch());
    expect(nameSwitch().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(nameSwitch().getAttribute("aria-checked")).toBe("false");
  });

  it("is disabled before X is linked", () => {
    authMock.x = xLink({ linked: false, handle: null });
    stubApi({});
    renderModal({ user: user() });

    expect(disabled(nameSwitch())).toBe(true);
    expect(nameSwitch().getAttribute("aria-checked")).toBe("false");
    expect(
      screen.getByText("Link X to use your handle as your name."),
    ).toBeTruthy();
  });

  it("is disabled when X shares no handle", () => {
    authMock.x = xLink({ handle: null });
    stubApi({});
    renderModal({ user: user() });

    expect(disabled(nameSwitch())).toBe(true);
    expect(screen.getByText(/X didn't share a handle, so/)).toBeTruthy();
  });

  it("stays disabled until the handle Privy reports is saved", () => {
    authMock.x = xLink();
    stubApi({});
    renderModal({ user: user({ x_handle: null }) });

    expect(disabled(nameSwitch())).toBe(true);
    expect(nameSwitch().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText(/Your handle isn't saved yet/)).toBeTruthy();
  });

  it("shows the handle, locked, until a username is chosen, and unlocks as one is typed", () => {
    authMock.x = xLink();
    stubApi({});
    renderModal({
      user: user({
        username: "did:privy:cmqzabcdngsc",
        x_handle: "satoshi",
        prefers_username: true,
      }),
    });

    expect(nameSwitch().getAttribute("aria-checked")).toBe("true");
    expect(disabled(nameSwitch())).toBe(true);
    expect(screen.getByText(/Choose a username above/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Username"), {
      target: { value: "satoshi_fan" },
    });
    expect(disabled(nameSwitch())).toBe(false);
    expect(nameSwitch().getAttribute("aria-checked")).toBe("false");
  });

  it("is hidden on a build with no auth configured", () => {
    authMock.x = null;
    stubApi({});
    renderModal({ user: user() });

    expect(screen.queryByRole("switch")).toBeNull();
  });
});
