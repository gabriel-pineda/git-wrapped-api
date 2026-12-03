import { describe, expect, it } from "vitest";
import { isOwnAccount, readAccessRequest } from "./access";

function request(query: string, authorization?: string) {
  return new Request(`https://example.com/api/stats?username=me${query}`, {
    headers: authorization ? { authorization } : {},
  });
}

describe("readAccessRequest", () => {
  it("counts public repositories only by default", () => {
    expect(readAccessRequest(request(""))).toEqual({
      ok: true,
      userToken: undefined,
      includePrivate: false,
    });
  });

  it("uses the caller's own token without counting private repositories unless asked", () => {
    expect(readAccessRequest(request("", "Bearer gho_user"))).toEqual({
      ok: true,
      userToken: "gho_user",
      includePrivate: false,
    });
  });

  it.each(["Bearer gho_user", "token gho_user", "bearer gho_user"])(
    "accepts includePrivate with the user's own token in %s form",
    (authorization) => {
      expect(readAccessRequest(request("&includePrivate=true", authorization))).toEqual({
        ok: true,
        userToken: "gho_user",
        includePrivate: true,
      });
    }
  );

  it("refuses includePrivate without the user's own token", () => {
    expect(readAccessRequest(request("&includePrivate=true"))).toEqual({
      ok: false,
      status: 400,
      error: "includePrivate requires the user's own GitHub token in the Authorization header",
    });
  });

  it("refuses an includePrivate value it does not understand", () => {
    expect(readAccessRequest(request("&includePrivate=yes", "Bearer gho_user"))).toMatchObject({
      ok: false,
      status: 400,
    });
  });
});

describe("isOwnAccount", () => {
  it("matches GitHub logins case-insensitively", () => {
    expect(isOwnAccount("RyoPPippi", "ryoppippi")).toBe(true);
  });

  it("does not match another user", () => {
    expect(isOwnAccount("someone-else", "ryoppippi")).toBe(false);
  });
});
