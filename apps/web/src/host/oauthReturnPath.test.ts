import { afterEach, describe, expect, it } from "vitest";
import {
  clearOAuthReturnPath,
  consumeOAuthReturnPath,
  rememberOAuthReturnPath,
} from "./oauthReturnPath";

afterEach(() => window.sessionStorage.clear());

describe("OAuth return path", () => {
  it("consumes a same-origin route once", () => {
    rememberOAuthReturnPath("/profile?ref=campaign#linked");
    expect(consumeOAuthReturnPath()).toBe("/profile?ref=campaign#linked");
    expect(consumeOAuthReturnPath()).toBe("/leagues");
  });

  it("refuses an external or protocol-relative destination", () => {
    rememberOAuthReturnPath("https://attacker.example/");
    expect(consumeOAuthReturnPath()).toBe("/leagues");
    rememberOAuthReturnPath("//attacker.example/");
    expect(consumeOAuthReturnPath()).toBe("/leagues");
  });

  it("uses the retry page after failed sign-in", () => {
    rememberOAuthReturnPath("/leagues/42", "/login");
    expect(consumeOAuthReturnPath(false)).toBe("/login");
  });

  it("discards a destination after login completes without redirect", () => {
    rememberOAuthReturnPath("/leagues/42");
    clearOAuthReturnPath();
    expect(consumeOAuthReturnPath()).toBe("/leagues");
  });
});
