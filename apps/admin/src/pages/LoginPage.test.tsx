import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginPage, loginErrorMessage, stepAfterLogin } from "./LoginPage";

describe("stepAfterLogin (state machine)", () => {
  it("routes an enrolled account to verify and an unenrolled one to enroll", () => {
    expect(stepAfterLogin(true)).toBe("verify");
    expect(stepAfterLogin(false)).toBe("enroll");
  });
});

describe("loginErrorMessage", () => {
  it("maps backend error codes to operator-readable text", () => {
    expect(loginErrorMessage("invalid_credentials")).toMatch(
      /email or password/i,
    );
    expect(loginErrorMessage("invalid_code")).toMatch(/code/i);
    expect(loginErrorMessage("rate_limited")).toMatch(/too many/i);
    expect(loginErrorMessage("admin_auth_unavailable")).toMatch(
      /not configured/i,
    );
  });

  it("passes unknown messages through verbatim", () => {
    expect(loginErrorMessage("weird backend error")).toBe(
      "weird backend error",
    );
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderLoginPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/login"]}>
        <LoginPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function submitCredentials() {
  fireEvent.change(screen.getByLabelText(/email/i), {
    target: { value: "alice@example.com" },
  });
  fireEvent.change(screen.getByLabelText(/password/i), {
    target: { value: "hunter2hunter2" },
  });
  fireEvent.click(screen.getByRole("button", { name: /continue/i }));
}

describe("LoginPage component", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("starts at the credentials step with no way past it without a code", () => {
    vi.stubGlobal("fetch", vi.fn());
    renderLoginPage();
    expect(screen.getByLabelText(/email/i)).toBeTruthy();
    expect(screen.getByLabelText(/password/i)).toBeTruthy();
    expect(screen.queryByText(/authenticator/i)).toBeNull();
  });

  it("advances to the verify step when login reports an enrolled account", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { totp_enrolled: true }));
    vi.stubGlobal("fetch", fetchMock);
    renderLoginPage();

    await submitCredentials();

    await waitFor(() => {
      expect(screen.getByText(/enter the 6-digit code/i)).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/auth/login",
      expect.objectContaining({ method: "POST" }),
    );
    // Still gated: the verify step demands a code before any navigation.
    expect(screen.getByRole("button", { name: /sign in/i })).toBeTruthy();
  });

  it("advances to the enroll step (QR setup) for an unenrolled account", async () => {
    const fetchMock = vi.fn().mockImplementation((input: string) => {
      if (input === "/api/admin/auth/login") {
        return Promise.resolve(jsonResponse(200, { totp_enrolled: false }));
      }
      if (input === "/api/admin/auth/totp/enroll") {
        return Promise.resolve(
          jsonResponse(200, {
            otpauth_url:
              "otpauth://totp/League.fun%20Admin:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=League.fun%20Admin",
          }),
        );
      }
      return Promise.reject(new Error(`unexpected fetch ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderLoginPage();

    await submitCredentials();

    await waitFor(() => {
      expect(
        screen.getByText(/two-factor authentication is required/i),
      ).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: /activate/i })).toBeTruthy();
  });

  it("submits on Enter — every step is a real form with a submit button", async () => {
    // Enter must equal the primary action on the credentials form AND the TOTP
    // form (native form semantics); this test is what keeps a refactor from
    // quietly downgrading either form to onClick-only.
    const fetchMock = vi.fn().mockImplementation((input: string) => {
      if (input === "/api/admin/auth/login") {
        return Promise.resolve(jsonResponse(200, { totp_enrolled: true }));
      }
      if (input === "/api/admin/auth/totp/verify") {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      return Promise.reject(new Error(`unexpected fetch ${input}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderLoginPage();

    const email = screen.getByLabelText(/email/i);
    fireEvent.change(email, { target: { value: "alice@example.com" } });
    fireEvent.change(screen.getByLabelText(/password/i), {
      target: { value: "hunter2hunter2" },
    });
    const credentialsForm = email.closest("form");
    expect(credentialsForm).not.toBeNull();
    expect(
      screen.getByRole("button", { name: /continue/i }).getAttribute("type"),
    ).toBe("submit");
    fireEvent.submit(credentialsForm as HTMLFormElement);

    const codeField = await screen.findByLabelText(/^code$/i);
    fireEvent.change(codeField, { target: { value: "123456" } });
    const codeForm = codeField.closest("form");
    expect(codeForm).not.toBeNull();
    expect(
      screen.getByRole("button", { name: /sign in/i }).getAttribute("type"),
    ).toBe("submit");
    fireEvent.submit(codeForm as HTMLFormElement);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/auth/totp/verify",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });

  it("shows a mapped error and stays on credentials for a wrong password", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(401, { error: "invalid_credentials" }));
    vi.stubGlobal("fetch", fetchMock);
    renderLoginPage();

    await submitCredentials();

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(
        /email or password/i,
      );
    });
    // Still on the credentials step.
    expect(screen.getByLabelText(/password/i)).toBeTruthy();
  });

  it("surfaces the rate-limit answer distinctly", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(429, { error: "rate_limited" }));
    vi.stubGlobal("fetch", fetchMock);
    renderLoginPage();

    await submitCredentials();

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(
        /too many attempts/i,
      );
    });
  });
});
