import { describe, expect, it } from "vitest";
import { MAX_PROFILES, parseUsernames, parseYear } from "./params";

describe("parseUsernames", () => {
  it("dedups case-insensitively and keeps the first spelling", () => {
    // Regression: GitHub logins are case-insensitive, so "a,A" is one user.
    // The old exact-string Set dedup let it through and double-counted them.
    expect(parseUsernames("a,A")).toEqual({ ok: true, value: ["a"] });
  });

  it("does not double-count a repeated profile among distinct ones", () => {
    // "a,A,b" must aggregate exactly two profiles, in request order.
    expect(parseUsernames("a,A,b")).toEqual({ ok: true, value: ["a", "b"] });
  });

  it("keeps request order and per-name casing for distinct users", () => {
    expect(parseUsernames("b, A, c")).toEqual({
      ok: true,
      value: ["b", "A", "c"],
    });
  });

  it("rejects an invalid username with a clear error", () => {
    expect(parseUsernames("octocat, bad_name!")).toEqual({
      ok: false,
      error: "Invalid GitHub username: bad_name!",
    });
  });

  it("rejects names that start, end, or repeat hyphens illegally", () => {
    expect(parseUsernames("-bad").ok).toBe(false);
    expect(parseUsernames("bad-").ok).toBe(false);
    expect(parseUsernames("bad--name").ok).toBe(false);
  });

  it("accepts legal hyphenated and numeric logins", () => {
    expect(parseUsernames("torvalds, some-user, user1234")).toEqual({
      ok: true,
      value: ["torvalds", "some-user", "user1234"],
    });
  });

  it("treats whitespace-only input as missing", () => {
    expect(parseUsernames(" , ")).toEqual({
      ok: false,
      error: "Username parameter is required",
    });
  });

  it("caps the deduped profile count", () => {
    const ten = ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10"];
    expect(parseUsernames(ten.join(",")).ok).toBe(true);
    expect(parseUsernames([...ten, "u11"].join(","))).toEqual({
      ok: false,
      error: `Up to ${MAX_PROFILES} profiles can be aggregated per request`,
    });
  });

  it("applies the cap after dedup, so duplicates don't waste slots", () => {
    const elevenEntries = "u1,u1,U1,u2,u3,u4,u5,u6,u7,u8,u9,u10";
    expect(parseUsernames(elevenEntries).ok).toBe(true);
  });
});

describe("parseYear", () => {
  const CURRENT = 2026;

  it("defaults to the current year when absent", () => {
    expect(parseYear(null, CURRENT)).toEqual({ ok: true, value: CURRENT });
  });

  it("accepts a four-digit year in range", () => {
    expect(parseYear("2020", CURRENT)).toEqual({ ok: true, value: 2020 });
    expect(parseYear("2008", CURRENT)).toEqual({ ok: true, value: 2008 });
  });

  it("rejects non-integer and truncated input (no silent parseInt)", () => {
    expect(parseYear("2026.9", CURRENT).ok).toBe(false);
    expect(parseYear("2026abc", CURRENT).ok).toBe(false);
    expect(parseYear("2e3", CURRENT).ok).toBe(false);
    expect(parseYear("20", CURRENT).ok).toBe(false);
  });

  it("rejects years outside 2008..current", () => {
    expect(parseYear("2007", CURRENT).ok).toBe(false);
    expect(parseYear("2027", CURRENT).ok).toBe(false);
  });
});
