import { type XFollowBlock, xFollowBlock } from "@leaguefun/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { XLink } from "../host/AuthProvider";
import { XFollowNotice } from "./XFollowNotice";

afterEach(cleanup);

function block(status: XFollowBlock["status"]): XFollowBlock {
  return xFollowBlock({ status, handle: "Leaguedotfun" }) as XFollowBlock;
}

function xLink(): XLink {
  return {
    linked: false,
    handle: null,
    link: vi.fn(),
    linkInNewTab: vi.fn(),
    error: null,
  };
}

describe("XFollowNotice", () => {
  it("asks a player with no X account to connect one, in a new tab", () => {
    const x = xLink();
    render(
      <XFollowNotice
        block={block("x_not_linked")}
        x={x}
        checking={false}
        onRecheck={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect X" }));
    expect(x.linkInNewTab).toHaveBeenCalledOnce();
    expect(x.link).not.toHaveBeenCalled();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says where to connect X on a surface that cannot", () => {
    render(
      <XFollowNotice
        block={block("x_not_linked")}
        x={null}
        checking={false}
        onRecheck={vi.fn()}
      />,
    );
    screen.getByText(/Open League.fun in a browser/);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("links to X's follow page and checks again on request", () => {
    const onRecheck = vi.fn();
    render(
      <XFollowNotice
        block={block("x_not_following")}
        x={xLink()}
        checking={false}
        onRecheck={onRecheck}
      />,
    );
    const follow = screen.getByRole("link", { name: "Follow @Leaguedotfun" });
    expect(follow.getAttribute("href")).toBe(
      "https://x.com/intent/follow?screen_name=Leaguedotfun",
    );
    // A new tab, so the drafted team stays on this page.
    expect(follow.getAttribute("target")).toBe("_blank");
    fireEvent.click(screen.getByRole("button", { name: "I followed" }));
    expect(onRecheck).toHaveBeenCalledOnce();
  });
});
