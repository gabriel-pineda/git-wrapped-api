export type AccessRequest =
  | { ok: true; userToken: string | undefined; includePrivate: boolean }
  | { ok: false; status: number; error: string };

function bearerToken(authorization: string | null): string | undefined {
  const match = authorization?.match(/^(?:Bearer|token)\s+(\S+)$/i);
  return match?.[1];
}

/**
 * Reads who is asking and whether private repositories may count.
 *
 * Private repositories only count when the request carries the user's own GitHub token: the
 * server token may see private repositories of people other than the requested user, and a
 * query parameter alone would let anyone read them.
 */
export function readAccessRequest(request: Request): AccessRequest {
  const { searchParams } = new URL(request.url);
  const raw = searchParams.get("includePrivate");
  let includePrivate: boolean;
  if (raw === null || raw === "false" || raw === "0") includePrivate = false;
  else if (raw === "true" || raw === "1") includePrivate = true;
  else return { ok: false, status: 400, error: "includePrivate must be true or false" };

  const userToken = bearerToken(request.headers.get("authorization"));
  if (includePrivate && userToken === undefined) {
    return {
      ok: false,
      status: 400,
      error: "includePrivate requires the user's own GitHub token in the Authorization header",
    };
  }
  return { ok: true, userToken, includePrivate };
}

/** Whether the token's owner is the user whose stats are requested. */
export function isOwnAccount(viewerLogin: string, username: string): boolean {
  return viewerLogin.toLowerCase() === username.toLowerCase();
}
