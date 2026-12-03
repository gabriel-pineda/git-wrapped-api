import { NextResponse } from "next/server";
import { Octokit } from "@octokit/rest";
import {
  collectLanguageStats,
  type GitHubClient,
} from "@/lib/languages/collect";
import type { LanguageShare } from "@/lib/languages/aggregate";
import { isOwnAccount, readAccessRequest } from "@/lib/access";

export const runtime = "edge";

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
if (!GITHUB_TOKEN) {
  throw new Error("Missing GITHUB_TOKEN environment variable");
}

function createGitHub(token: string): { octokit: Octokit; client: GitHubClient } {
  const octokit = new Octokit({ auth: token });
  const client: GitHubClient = {
    graphql: (query, variables) => octokit.graphql(query, variables),
    async getCommitFiles(owner, repo, ref) {
      const response = await octokit.rest.repos.getCommit({ owner, repo, ref });
      const remaining = Number(response.headers["x-ratelimit-remaining"]);
      return {
        files: (response.data.files ?? []).map((file) => ({
          filename: file.filename,
          additions: file.additions,
          deletions: file.deletions,
        })),
        rateLimitRemaining: Number.isFinite(remaining) ? remaining : undefined,
      };
    },
  };
  return { octokit, client };
}

const SAMPLE_BUDGET = process.env.LANGUAGE_SAMPLE_BUDGET
  ? Number(process.env.LANGUAGE_SAMPLE_BUDGET)
  : undefined;
if (SAMPLE_BUDGET !== undefined && !(SAMPLE_BUDGET >= 0)) {
  throw new Error("LANGUAGE_SAMPLE_BUDGET must be a non-negative number");
}

interface ContributionDay {
  contributionCount: number;
  date: string;
  weekday: number;
}

interface GitHubStats {
  longestStreak: number;
  totalCommits: number;
  commitRank: string;
  calendarData: ContributionDay[];
  mostActiveDay: {
    name: string;
    commits: number;
  };
  mostActiveMonth: {
    name: string;
    commits: number;
  };
  starsEarned: number;
  topLanguages: string[];
  /** Every language of the year, largest first; `size` is its share of the user's commits in percent. */
  languages: LanguageShare[];
  year: number;
}

/** Fewer public commits than this in the year: fall back to the main language of the user's repositories. */
const MIN_YEAR_COMMITS = 3;

/**
 * Languages of the year, largest first.
 * Main source: the files the user changed in their public commits of that year (and private ones
 * with `includePrivate`), in any repository (their own, their organisations', other people's),
 * weighted by commit count.
 * Fallback, when the user has fewer than MIN_YEAR_COMMITS public commits in the year (for example
 * people who work in private repositories) or GitHub fails to answer: the main language of each
 * of the user's repositories.
 */
async function getLanguages(
  github: GitHubClient,
  username: string,
  from: Date,
  to: Date,
  userData: any,
  includePrivate: boolean
): Promise<LanguageShare[]> {
  try {
    const stats = await collectLanguageStats(github, username, from, to, {
      sampleBudget: SAMPLE_BUDGET,
      includePrivate,
    });
    if (stats.totalCommits >= MIN_YEAR_COMMITS && stats.languages.length > 0) {
      return stats.languages;
    }
  } catch (error) {
    // Languages are one field of many; the rest of the stats are already fetched.
    console.error("Error collecting language stats:", error);
  }

  const counts: Record<string, number> = {};
  for (const repo of userData.repositories.nodes) {
    if (repo.primaryLanguage?.name) {
      counts[repo.primaryLanguage.name] =
        (counts[repo.primaryLanguage.name] || 0) + 1;
    }
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  return Object.entries(counts)
    .sort(([nameA, a], [nameB, b]) => b - a || nameA.localeCompare(nameB))
    .map(([name, count]) => ({ name, size: (count / total) * 100 }));
}

/**
 * Determines the user's commit rank based on their total number of contributions
 * These thresholds are approximations based on general GitHub activity patterns
 */
function getCommitRank(totalCommits: number): string {
  if (totalCommits >= 5000) return "Top 0.5%-1%";
  if (totalCommits >= 2000) return "Top 1%-3%";
  if (totalCommits >= 1000) return "Top 5%-10%";
  if (totalCommits >= 500) return "Top 10%-15%";
  if (totalCommits >= 200) return "Top 25%-30%";
  if (totalCommits >= 50) return "Median 50%";
  return "Bottom 30%";
}

// Constants for date formatting
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/**
 * GitHub Stats API endpoint
 * Fetches and processes a user's GitHub statistics including:
 * - Contribution data
 * - Commit patterns
 * - Repository stars
 * - Programming languages
 *
 * @param request - Incoming HTTP request with a 'username' query parameter and an optional
 *   'year' parameter (default: the current year). Every number is for that year only.
 *   With the user's own token as `Authorization: Bearer <token>`, `includePrivate=true` also
 *   counts their private repositories.
 * @returns JSON response with processed GitHub statistics
 */
export default async function GET(request: Request): Promise<NextResponse> {
  try {
    // Extract username from query parameters
    const { searchParams } = new URL(request.url);
    const username = searchParams.get("username");

    if (!username) {
      return NextResponse.json(
        { error: "Username parameter is required" },
        { status: 400 }
      );
    }

    const access = readAccessRequest(request);
    if (!access.ok) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }
    const { octokit, client: github } = createGitHub(access.userToken ?? GITHUB_TOKEN!);
    // Answers computed with a user's own token must not be shared through a cache.
    const headers: HeadersInit | undefined = access.userToken
      ? { "Cache-Control": "private, no-store" }
      : undefined;

    const currentYear = new Date().getUTCFullYear();
    const year = parseInt(searchParams.get("year") || String(currentYear), 10);
    if (!Number.isInteger(year) || year < 2008 || year > currentYear) {
      return NextResponse.json(
        { error: `Year must be between 2008 and ${currentYear}` },
        { status: 400 }
      );
    }

    // The year, up to today for the current year
    const yearStart = new Date(`${year}-01-01T00:00:00Z`);
    const yearEnd = new Date(`${year}-12-31T23:59:59Z`);
    const now = new Date();
    const to = now < yearEnd ? now : yearEnd;

    // GraphQL query to fetch user's GitHub data for the year
    const query = `
      query($username: String!, $from: DateTime!, $to: DateTime!, $privacy: RepositoryPrivacy) {
        viewer {
          login
        }
        user(login: $username) {
          contributionsCollection(from: $from, to: $to) {
            contributionCalendar {
              totalContributions
              weeks {
                contributionDays {
                  contributionCount
                  date
                  weekday
                }
              }
            }
          }
          repositories(first: 100, privacy: $privacy, orderBy: {field: STARGAZERS, direction: DESC}) {
            nodes {
              stargazerCount
              primaryLanguage {
                name
              }
            }
          }
        }
      }
    `;

    const graphqlResponse = (await octokit.graphql(query, {
      username,
      from: yearStart.toISOString(),
      to: to.toISOString(),
      privacy: access.includePrivate ? null : "PUBLIC",
    })) as any;
    if (access.includePrivate && !isOwnAccount(graphqlResponse.viewer.login, username)) {
      return NextResponse.json(
        { error: "includePrivate is only allowed with the requested user's own token" },
        { status: 403, headers }
      );
    }
    const userData = graphqlResponse.user;

    // Process contribution data for the year (GitHub pads the calendar to full weeks)
    const fromDay = `${year}-01-01`;
    const toDay = to.toISOString().slice(0, 10);
    const contributionDays: ContributionDay[] =
      userData.contributionsCollection.contributionCalendar.weeks
        .flatMap((week: any) => week.contributionDays)
        .filter((day: any) => day.date >= fromDay && day.date <= toDay);

    // Calculate monthly contribution statistics
    const monthlyCommits: Record<string, number> = {};
    contributionDays.forEach((day: ContributionDay) => {
      const month = new Date(day.date).getMonth() + 1;
      const monthKey = month.toString().padStart(2, "0");
      monthlyCommits[monthKey] =
        (monthlyCommits[monthKey] || 0) + day.contributionCount;
    });

    // Calculate daily contribution patterns
    const dailyCommits: Record<string, number> = {};
    contributionDays.forEach((day: ContributionDay) => {
      dailyCommits[day.weekday] =
        (dailyCommits[day.weekday] || 0) + day.contributionCount;
    });

    // Find peak activity periods
    const [mostActiveMonth] = Object.entries(monthlyCommits).sort(
      ([, a], [, b]) => b - a
    );

    const [mostActiveDay] = Object.entries(dailyCommits).sort(
      ([, a], [, b]) => b - a
    );

    // Calculate repository statistics
    const totalStars = userData.repositories.nodes.reduce(
      (acc: number, repo: any) => acc + repo.stargazerCount,
      0
    );

    // Process programming language statistics
    const languages = await getLanguages(
      github,
      username,
      yearStart,
      to,
      userData,
      access.includePrivate
    );

    // Calculate contribution streaks
    let currentStreak = 0;
    let maxStreak = 0;
    for (const day of contributionDays) {
      if (day.contributionCount > 0) {
        currentStreak++;
        maxStreak = Math.max(maxStreak, currentStreak);
      } else {
        currentStreak = 0;
      }
    }

    const totalCommits = contributionDays.reduce(
      (sum, day) => sum + day.contributionCount,
      0
    );

    // Prepare and return the final statistics
    const stats: GitHubStats = {
      longestStreak: maxStreak,
      totalCommits,
      commitRank: getCommitRank(totalCommits),
      calendarData: contributionDays,
      mostActiveDay: {
        name: WEEKDAY_NAMES[parseInt(mostActiveDay[0])],
        commits: Math.round(mostActiveDay[1] / (contributionDays.length / 7)), // Average per day
      },
      mostActiveMonth: {
        name: MONTH_NAMES[parseInt(mostActiveMonth[0]) - 1],
        commits: mostActiveMonth[1],
      },
      starsEarned: totalStars,
      topLanguages: languages.slice(0, 3).map((language) => language.name),
      languages,
      year,
    };

    return NextResponse.json(stats, { headers });
  } catch (error: any) {
    console.error("Error fetching GitHub stats:", error);
    return NextResponse.json(
      { error: error.message || "Failed to fetch GitHub statistics" },
      { status: 500 }
    );
  }
}
