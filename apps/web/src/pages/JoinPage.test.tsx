import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { inviteStore } from "../lib/inviteStore";
import { JoinPage } from "./JoinPage";

/**
 * `/join?ref=CODE` is the attribution path: a code lost here is a referrer who
 * never gets paid. The X sign-in is a full-page redirect that drops the query,
 * so the code must be in storage before `/login` renders.
 */

/** Reads storage during its own first render, the moment the redirect lands. */
function LoginStub() {
  return <p>LOGIN PAGE code={inviteStore.readPendingCode() ?? "none"}</p>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="join" element={<JoinPage />} />
        <Route path="login" element={<LoginStub />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("JoinPage — ?ref= capture", () => {
  it("stores the normalized code before the sign-in page renders", () => {
    renderAt("/join?ref=friend8");

    expect(screen.getByText("LOGIN PAGE code=FRIEND8")).toBeTruthy();
    expect(inviteStore.readPendingCode()).toBe("FRIEND8");
  });

  it("stores a free invite code from ?invite= in the same slot", () => {
    renderAt("/join?invite=qw34er");

    expect(screen.getByText("LOGIN PAGE code=QW34ER")).toBeTruthy();
    expect(inviteStore.readPendingCode()).toBe("QW34ER");
  });

  // A player signs up with one code, so one slot holds it.
  it("keeps one code when a link carries both", () => {
    renderAt("/join?invite=QW34ER&ref=FRIEND88");

    expect(inviteStore.readPendingCode()).toBe("QW34ER");
  });

  it("redirects without storing anything when ref is missing", () => {
    renderAt("/join");

    expect(screen.getByText("LOGIN PAGE code=none")).toBeTruthy();
    expect(inviteStore.readPendingCode()).toBeNull();
  });
});
