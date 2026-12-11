import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscordGateBody } from "../lib/api";
import { DiscordGateFields } from "./DiscordGateFields";

function response(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderFields(
  fetchMock: ReturnType<typeof vi.fn>,
  onChange = vi.fn<(value: DiscordGateBody | null) => void>(),
) {
  vi.stubGlobal("fetch", fetchMock);
  function Harness() {
    const [value, setValue] = useState<DiscordGateBody | null>(null);
    return (
      <DiscordGateFields
        value={value}
        onChange={(next) => {
          onChange(next);
          setValue(next);
        }}
      />
    );
  }
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Harness />
    </QueryClientProvider>,
  );
  return onChange;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DiscordGateFields", () => {
  it("selects a server, roles, and a post channel, then clears the gate", async () => {
    const fetchMock = vi.fn((input: string) => {
      if (input.endsWith("/invite-url")) {
        return Promise.resolve(
          response(200, { url: "https://discord.com/install" }),
        );
      }
      if (input.endsWith("/guilds")) {
        return Promise.resolve(
          response(200, [
            { id: "guild-1", name: "First Club", icon: "" },
            { id: "guild-2", name: "Second Club", icon: "" },
          ]),
        );
      }
      if (input.endsWith("/guilds/guild-2/roles")) {
        return Promise.resolve(
          response(200, [{ id: "role-1", name: "Captain", managed: false }]),
        );
      }
      if (input.endsWith("/guilds/guild-2/channels")) {
        return Promise.resolve(
          response(200, [{ id: "channel-1", name: "league", type: 0 }]),
        );
      }
      return Promise.reject(new Error(`unexpected fetch ${input}`));
    });
    const onChange = renderFields(fetchMock);

    const gateSwitch = await screen.findByRole<HTMLButtonElement>("switch", {
      name: "Discord gate",
    });
    await waitFor(() => expect(gateSwitch.disabled).toBe(false));
    fireEvent.click(gateSwitch);
    fireEvent.change(await screen.findByLabelText("Discord server"), {
      target: { value: "guild-2" },
    });

    await screen.findByText("Captain");
    fireEvent.click(screen.getByRole("checkbox", { name: "Captain" }));
    fireEvent.change(await screen.findByLabelText("Post channel"), {
      target: { value: "channel-1" },
    });

    expect(onChange).toHaveBeenLastCalledWith({
      guild_id: "guild-2",
      role_ids: ["role-1"],
      channel_id: "channel-1",
    });

    fireEvent.click(screen.getByRole("switch", { name: "Discord gate" }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("gates on several roles, and Any member clears them", async () => {
    const onChange = renderFields(
      vi.fn((input: string) => {
        if (input.endsWith("/invite-url")) {
          return Promise.resolve(
            response(200, { url: "https://discord.com/install" }),
          );
        }
        if (input.endsWith("/guilds")) {
          return Promise.resolve(
            response(200, [{ id: "guild-1", name: "Club", icon: "" }]),
          );
        }
        if (input.endsWith("/guilds/guild-1/roles")) {
          return Promise.resolve(
            response(200, [
              { id: "role-1", name: "Captain", managed: false },
              { id: "role-2", name: "Founder", managed: false },
              { id: "role-3", name: "Team", managed: false },
            ]),
          );
        }
        return Promise.resolve(response(200, []));
      }),
    );

    const gateSwitch = await screen.findByRole<HTMLButtonElement>("switch", {
      name: "Discord gate",
    });
    await waitFor(() => expect(gateSwitch.disabled).toBe(false));
    fireEvent.click(gateSwitch);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Captain" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Team" }));

    expect(onChange).toHaveBeenLastCalledWith({
      guild_id: "guild-1",
      role_ids: ["role-1", "role-3"],
      channel_id: null,
    });
    expect(
      screen.getByText("A member needs any one of the checked roles."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Any member" }));
    expect(onChange).toHaveBeenLastCalledWith({
      guild_id: "guild-1",
      role_ids: [],
      channel_id: null,
    });
  });

  it("disables the gate when Discord is not configured", async () => {
    renderFields(
      vi.fn(() =>
        Promise.resolve(response(503, { error: "discord_unconfigured" })),
      ),
    );

    const gateSwitch = await screen.findByRole<HTMLButtonElement>("switch", {
      name: "Discord gate",
    });
    await screen.findByText(
      "The Discord bot is not configured on this server.",
    );
    expect(gateSwitch.disabled).toBe(true);
  });

  const inviteFetch = (guilds: unknown[] = []) =>
    vi.fn((input: string) =>
      Promise.resolve(
        response(
          200,
          input.endsWith("/invite-url")
            ? { url: "https://discord.com/install" }
            : guilds,
        ),
      ),
    );

  it("opens and hides the setup guide", async () => {
    renderFields(inviteFetch());

    const toggle = screen.getByRole("button", { name: "Guide" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.queryByRole("region", { name: "Discord gate guide" }),
    ).toBeNull();

    fireEvent.click(toggle);
    const guide = screen.getByRole("region", { name: "Discord gate guide" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(guide.id);
    expect(guide.textContent).toMatch(/You need Manage Server/);
    expect(guide.textContent).toMatch(/With no channel, the bot posts nothing/);

    fireEvent.click(screen.getByRole("button", { name: "Hide guide" }));
    expect(
      screen.queryByRole("region", { name: "Discord gate guide" }),
    ).toBeNull();
  });

  it("opens the bot install page in a new tab", async () => {
    renderFields(inviteFetch());

    const invite = await screen.findByRole<HTMLAnchorElement>("link", {
      name: "Invite bot",
    });
    expect(invite.getAttribute("href")).toBe("https://discord.com/install");
    expect(invite.getAttribute("target")).toBe("_blank");
  });

  it("copies the install link and says so", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderFields(inviteFetch());

    const copy = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Copy link",
    });
    await waitFor(() => expect(copy.disabled).toBe(false));
    fireEvent.click(copy);

    expect(writeText).toHaveBeenCalledWith("https://discord.com/install");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it("shows the link when the clipboard refuses", async () => {
    const writeText = vi.fn(() => Promise.reject(new Error("denied")));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderFields(inviteFetch());

    const copy = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Copy link",
    });
    await waitFor(() => expect(copy.disabled).toBe(false));
    fireEvent.click(copy);

    expect(
      await screen.findByText(
        "Copy this link by hand: https://discord.com/install",
      ),
    ).toBeTruthy();
  });

  it("says when Discord refused the server list", async () => {
    renderFields(
      vi.fn((input: string) =>
        Promise.resolve(
          input.endsWith("/guilds")
            ? response(502, { error: "discord_unavailable" })
            : response(200, { url: "https://discord.com/install" }),
        ),
      ),
    );

    expect(
      await screen.findByText(
        "Couldn't load the bot's servers from Discord. Try Refresh servers.",
      ),
    ).toBeTruthy();
  });

  it("says what to do while the bot is in no server", async () => {
    renderFields(inviteFetch([]));

    expect(
      await screen.findByText(
        "The bot is in no server yet. Invite it, then return to this tab.",
      ),
    ).toBeTruthy();
  });

  it("refreshes the server list", async () => {
    const fetchMock = vi.fn((input: string) => {
      if (input.endsWith("/invite-url")) {
        return Promise.resolve(
          response(200, { url: "https://discord.com/install" }),
        );
      }
      return Promise.resolve(response(200, []));
    });
    renderFields(fetchMock);
    const refresh = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Refresh servers",
    });
    await waitFor(() => expect(refresh.disabled).toBe(false));
    const before = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith("/guilds"),
    ).length;

    fireEvent.click(refresh);

    await waitFor(() => {
      const after = fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith("/guilds"),
      ).length;
      expect(after).toBeGreaterThan(before);
    });
  });
});
