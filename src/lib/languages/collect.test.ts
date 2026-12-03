import { describe, expect, it } from "vitest";
import type { ChangedFile } from "./aggregate";
import { collectLanguageStats, monthlyWindows, type GitHubClient } from "./collect";

interface FakeRepository {
  nameWithOwner: string;
  isPrivate?: boolean;
  languages: Record<string, number>;
  /** Commits by the user, as [ISO date, sha]. */
  commits: [string, string][];
}

/**
 * A GitHub fake that answers the three GraphQL queries and the commit REST call from a list of
 * repositories, the way GitHub would: at most 100 repositories per contributions window.
 */
function fakeGitHub(
  repositories: FakeRepository[],
  files: Record<string, ChangedFile[]>,
  rest: { remaining?: number; fail?: number } = {},
  failGraphql: (query: string, variables: Record<string, any>) => boolean = () => false
) {
  const calls = {
    contributions: [] as { from: string; to: string }[],
    history: [] as Record<string, any>[],
    commits: [] as string[],
  };
  const byId = (id: string) => repositories.find((repository) => repository.nameWithOwner === id);

  const client: GitHubClient = {
    async graphql<T>(query: string, variables: Record<string, any>): Promise<T> {
      if (failGraphql(query, variables)) throw Object.assign(new Error("Bad gateway"), { status: 502 });
      if (query.includes("contributionsCollection")) {
        const { from, to } = variables;
        calls.contributions.push({ from, to });
        const byRepository = repositories
          .map((repository) => ({
            repository,
            count: repository.commits.filter(([date]) => date >= from && date <= to).length,
          }))
          .filter(({ count }) => count > 0)
          .sort((a, b) => b.count - a.count)
          .slice(0, 100)
          .map(({ repository, count }) => {
            const [owner, name] = repository.nameWithOwner.split("/");
            return {
              contributions: { totalCount: count },
              repository: {
                id: repository.nameWithOwner,
                name,
                nameWithOwner: repository.nameWithOwner,
                isPrivate: repository.isPrivate ?? false,
                owner: { login: owner },
              },
            };
          });
        return { user: { id: "user-id", contributionsCollection: { commitContributionsByRepository: byRepository } } } as T;
      }
      if (query.includes("nodes(ids")) {
        return {
          nodes: (variables.ids as string[]).map((id) => ({
            id,
            languages: {
              edges: Object.entries(byId(id)?.languages ?? {})
                .sort(([, a], [, b]) => b - a)
                .map(([name, size]) => ({ size, node: { name } })),
            },
          })),
        } as T;
      }
      const history = (owner: string, name: string, since: string, until: string, after?: string | null) => {
        const newestFirst = (byId(`${owner}/${name}`)?.commits ?? [])
          .filter(([date]) => date >= since && date <= until)
          .sort(([a], [b]) => b.localeCompare(a))
          .map(([, oid]) => ({ oid }));
        const start = after ? Number(after) : 0;
        const end = start + 100;
        return {
          defaultBranchRef: {
            target: {
              history: {
                nodes: newestFirst.slice(start, end),
                pageInfo: { hasNextPage: end < newestFirst.length, endCursor: String(end) },
              },
            },
          },
        };
      };
      calls.history.push(variables);
      if ("owner" in variables) {
        const { owner, name, since, until, after } = variables;
        return { repository: history(owner, name, since, until, after) } as T;
      }
      const result: Record<string, unknown> = {};
      for (let j = 0; `o${j}` in variables; j++) {
        result[`r${j}`] = history(variables[`o${j}`], variables[`n${j}`], variables[`s${j}`], variables[`u${j}`]);
      }
      return result as T;
    },
    async getCommitFiles(_owner, _repo, sha) {
      calls.commits.push(sha);
      if (rest.fail !== undefined && calls.commits.length > rest.fail) {
        throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
      }
      const remaining = rest.remaining === undefined ? undefined : rest.remaining - calls.commits.length;
      return { files: files[sha] ?? [], rateLimitRemaining: remaining };
    },
  };
  return { client, calls };
}

const YEAR = [new Date("2026-01-01T00:00:00Z"), new Date("2026-12-31T23:59:59Z")] as const;

function commits(prefix: string, count: number, month = "11"): [string, string][] {
  return Array.from({ length: count }, (_, i) => [
    `2026-${month}-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
    `${prefix}-${i}`,
  ]);
}

function rustFiles(prefix: string, count: number): Record<string, ChangedFile[]> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `${prefix}-${i}`,
      [{ filename: `src/m${i}.rs`, additions: 10, deletions: 2 }],
    ])
  );
}

describe("monthlyWindows", () => {
  it("covers the period month by month without gaps", () => {
    const windows = monthlyWindows(new Date("2026-01-01T00:00:00Z"), new Date("2026-03-15T10:00:00Z"));

    expect(windows.map(({ from, to }) => [from.toISOString(), to.toISOString()])).toEqual([
      ["2026-01-01T00:00:00.000Z", "2026-01-31T23:59:59.000Z"],
      ["2026-02-01T00:00:00.000Z", "2026-02-28T23:59:59.000Z"],
      ["2026-03-01T00:00:00.000Z", "2026-03-15T10:00:00.000Z"],
    ]);
  });
});

describe("collectLanguageStats", () => {
  it("counts organisation repositories the user committed to, not only the ones they own", async () => {
    const { client } = fakeGitHub(
      [
        { nameWithOwner: "me/website", languages: { TypeScript: 1000 }, commits: commits("web", 5) },
        { nameWithOwner: "some-org/cli", languages: { Rust: 1000 }, commits: commits("cli", 40) },
      ],
      { ...rustFiles("cli", 40), "web-0": [{ filename: "src/app.ts", additions: 5, deletions: 0 }] }
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR);

    expect(stats.languages.map(({ name }) => name)).toEqual(["Rust", "TypeScript"]);
    expect(stats.repositories.map(({ repository, commits }) => [repository, commits])).toEqual([
      ["some-org/cli", 40],
      ["me/website", 5],
    ]);
  });

  it("leaves private repositories out by default", async () => {
    const { client, calls } = fakeGitHub(
      [
        { nameWithOwner: "me/public", languages: { TypeScript: 1 }, commits: commits("pub", 3) },
        { nameWithOwner: "corp/secret", isPrivate: true, languages: { Go: 1 }, commits: commits("sec", 50) },
      ],
      {}
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR);

    expect(stats.totalCommits).toBe(3);
    expect(stats.repositories.map(({ repository }) => repository)).toEqual(["me/public"]);
    expect(calls.commits.some((sha) => sha.startsWith("sec"))).toBe(false);
  });

  it("counts private repositories when asked to", async () => {
    const { client } = fakeGitHub(
      [{ nameWithOwner: "corp/secret", isPrivate: true, languages: { Go: 1 }, commits: commits("sec", 4) }],
      {}
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR, { includePrivate: true, sampleBudget: 0 });

    expect(stats.languages).toEqual([{ name: "Go", size: 100 }]);
  });

  it("splits a window that hits GitHub's 100-repository cap so no repository is lost", async () => {
    const repositories: FakeRepository[] = Array.from({ length: 130 }, (_, i) => ({
      nameWithOwner: `org/repo-${i}`,
      languages: { TypeScript: 1 },
      commits: [[`2026-11-${String((i % 30) + 1).padStart(2, "0")}T12:00:00.000Z`, `sha-${i}`]],
    }));
    repositories.push({
      nameWithOwner: "org/rust-core",
      languages: { Rust: 1 },
      commits: [["2026-11-05T12:00:00.000Z", "rust-0"]],
    });
    const { client, calls } = fakeGitHub(repositories, {});

    const stats = await collectLanguageStats(client, "me", ...YEAR, { sampleBudget: 0 });

    expect(stats.repositories).toHaveLength(131);
    expect(stats.totalCommits).toBe(131);
    expect(stats.languages.map(({ name }) => name)).toContain("Rust");
    expect(calls.contributions.length).toBeGreaterThan(12);
  });

  it("follows a repository that moved from TypeScript to Rust during the year", async () => {
    const { client } = fakeGitHub(
      [
        {
          nameWithOwner: "org/tool",
          languages: { Rust: 950, TypeScript: 50 },
          commits: [...commits("jan", 30, "01"), ...commits("nov", 10, "11")],
        },
      ],
      {
        ...Object.fromEntries(
          Array.from({ length: 30 }, (_, i) => [`jan-${i}`, [{ filename: "src/a.ts", additions: 4, deletions: 1 }]])
        ),
        ...rustFiles("nov", 10),
      }
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR, { sampleBudget: 40 });

    expect(stats.languages).toEqual([
      { name: "TypeScript", size: 75 },
      { name: "Rust", size: 25 },
    ]);
  });

  it("samples with the default budget when an option is passed as undefined", async () => {
    const { client } = fakeGitHub(
      [{ nameWithOwner: "org/cli", languages: { Rust: 1, TypeScript: 9 }, commits: commits("cli", 5) }],
      rustFiles("cli", 5)
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR, { sampleBudget: undefined });

    expect(stats.sampledCommits).toBe(5);
    expect(stats.languages).toEqual([{ name: "Rust", size: 100 }]);
  });

  it("stops sampling near the rate limit and falls back to repository composition", async () => {
    const { client, calls } = fakeGitHub(
      [{ nameWithOwner: "org/cli", languages: { Rust: 3, TypeScript: 1 }, commits: commits("cli", 50) }],
      { "cli-0": [{ filename: "src/a.ts", additions: 1, deletions: 0 }] },
      { remaining: 101 }
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR, {
      sampleBudget: 20,
      rateLimitReserve: 100,
      concurrency: 1,
    });

    expect(calls.commits).toHaveLength(1);
    expect(stats.sampledCommits).toBe(1);
  });

  it("keeps going with fallback data when GitHub refuses further commit requests", async () => {
    const { client } = fakeGitHub(
      [{ nameWithOwner: "org/cli", languages: { Rust: 1 }, commits: commits("cli", 10) }],
      {},
      { fail: 0 }
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR, { concurrency: 1 });

    expect(stats.sampledCommits).toBe(0);
    expect(stats.languages).toEqual([{ name: "Rust", size: 100 }]);
  });

  it("samples a busy month across all its commits, not only the newest 100", async () => {
    const early: [string, string][] = Array.from({ length: 200 }, (_, i) => [
      `2026-11-${String((i % 10) + 1).padStart(2, "0")}T12:00:00.000Z`,
      `early-${i}`,
    ]);
    const late: [string, string][] = Array.from({ length: 100 }, (_, i) => [
      `2026-11-${String((i % 10) + 20).padStart(2, "0")}T12:00:00.000Z`,
      `late-${i}`,
    ]);
    const files: Record<string, ChangedFile[]> = {
      ...Object.fromEntries(early.map(([, sha]) => [sha, [{ filename: "src/a.ts", additions: 1, deletions: 0 }]])),
      ...Object.fromEntries(late.map(([, sha]) => [sha, [{ filename: "src/a.rs", additions: 1, deletions: 0 }]])),
    };
    const { client } = fakeGitHub(
      [{ nameWithOwner: "org/tool", languages: { Rust: 1, TypeScript: 1 }, commits: [...early, ...late] }],
      files
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR, { sampleBudget: 15, maxSamplesPerUnit: 15 });

    expect(stats.languages.map(({ name, size }) => [name, Math.round(size)])).toEqual([
      ["TypeScript", 67],
      ["Rust", 33],
    ]);
  });

  it("counts a language the repository has since dropped entirely", async () => {
    const { client } = fakeGitHub(
      [
        {
          nameWithOwner: "org/tool",
          languages: { Rust: 1000 },
          commits: [...commits("jan", 3, "01"), ...commits("nov", 1, "11")],
        },
      ],
      {
        ...Object.fromEntries(
          Array.from({ length: 3 }, (_, i) => [`jan-${i}`, [{ filename: "src/cli.ts", additions: 9, deletions: 1 }]])
        ),
        ...rustFiles("nov", 1),
      }
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR);

    expect(stats.languages).toEqual([
      { name: "TypeScript", size: 75 },
      { name: "Rust", size: 25 },
    ]);
  });

  it("splits a window GitHub fails to answer instead of losing its contributions", async () => {
    const { client, calls } = fakeGitHub(
      [{ nameWithOwner: "org/cli", languages: { Rust: 1 }, commits: commits("cli", 20) }],
      {},
      {},
      (query, { from, to }) =>
        query.includes("contributionsCollection") && from === "2026-11-01T00:00:00.000Z" && to === "2026-11-30T23:59:59.000Z"
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR, { sampleBudget: 0 });

    expect(stats.totalCommits).toBe(20);
    expect(calls.contributions.length).toBeGreaterThan(12);
  });

  it("still answers when repository languages cannot be fetched", async () => {
    const { client } = fakeGitHub(
      [{ nameWithOwner: "org/cli", languages: { Rust: 1 }, commits: commits("cli", 4) }],
      rustFiles("cli", 4),
      {},
      (query) => query.includes("nodes(ids")
    );

    const stats = await collectLanguageStats(client, "me", ...YEAR);

    expect(stats.totalCommits).toBe(4);
    expect(stats.repositories.map(({ repository }) => repository)).toEqual(["org/cli"]);
  });

  it("rejects when the user does not exist", async () => {
    const client: GitHubClient = {
      graphql: async <T,>() => ({ user: null }) as T,
      getCommitFiles: async () => ({ files: [] }),
    };

    await expect(collectLanguageStats(client, "nobody", ...YEAR)).rejects.toThrow("not found");
  });
});
