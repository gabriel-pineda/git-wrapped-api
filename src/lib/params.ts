/**
 * Request-parameter parsing for /api/stats, extracted as pure functions so
 * the rules are unit-testable without a GITHUB_TOKEN or an Octokit client.
 */

/** Maximum number of profiles a single request may aggregate. */
export const MAX_PROFILES = 10;

/**
 * GitHub login rules: alphanumeric characters and single hyphens, 1-39
 * characters, not beginning or ending with a hyphen. Validating here rejects
 * bad input with a clear 400 instead of spending a GraphQL round-trip on a
 * lookup that can never resolve.
 */
export const GITHUB_USERNAME_RE = /^[a-zA-Z\d](?:[a-zA-Z\d]|-(?=[a-zA-Z\d])){0,38}$/;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Parse the comma-separated username parameter.
 *
 * GitHub logins are case-insensitive (`user(login:)` resolves the same account
 * for "a" and "A"), so duplicates are dropped by lowercased name while keeping
 * the first spelling the visitor typed — otherwise "a,A" would fetch the same
 * user twice and double-count every commit in the combined totals, and list
 * the same account twice in the `profiles` breakdown.
 *
 * An invalid name rejects the whole request rather than being silently
 * dropped, matching the fail-fast behavior for unknown usernames.
 */
export function parseUsernames(raw: string): ParseResult<string[]> {
  const usernames: string[] = [];
  const seen = new Set<string>();
  for (const name of raw.split(",").map((n) => n.trim())) {
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    if (!GITHUB_USERNAME_RE.test(name)) {
      return { ok: false, error: `Invalid GitHub username: ${name}` };
    }
    seen.add(key);
    usernames.push(name);
  }

  if (usernames.length === 0) {
    return { ok: false, error: "Username parameter is required" };
  }
  if (usernames.length > MAX_PROFILES) {
    return {
      ok: false,
      error: `Up to ${MAX_PROFILES} profiles can be aggregated per request`,
    };
  }
  return { ok: true, value: usernames };
}

/**
 * Parse the optional year parameter. Strictly four digits — parseInt alone
 * would silently accept "2026.9" or "2026abc" as 2026. Valid range starts at
 * 2008 (GitHub's launch) and ends at the current year.
 */
export function parseYear(
  raw: string | null,
  currentYear: number
): ParseResult<number> {
  const rawYear = raw ?? String(currentYear);
  const year = /^\d{4}$/.test(rawYear) ? parseInt(rawYear, 10) : NaN;
  if (!Number.isInteger(year) || year < 2008 || year > currentYear) {
    return {
      ok: false,
      error: `Year must be between 2008 and ${currentYear}`,
    };
  }
  return { ok: true, value: year };
}
