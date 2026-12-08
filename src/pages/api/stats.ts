import { NextResponse } from "next/server";
import { Octokit } from "@octokit/rest";

export const runtime = "edge";

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
if (!GITHUB_TOKEN) {
  throw new Error("Missing GITHUB_TOKEN environment variable");
}

const octokit = new Octokit({
  auth: GITHUB_TOKEN,
});

/** Maximum number of profiles a single request may aggregate. */
const MAX_PROFILES = 10;

/**
 * GitHub login rules: alphanumeric characters and single hyphens, 1-39
 * characters, not beginning or ending with a hyphen. Validating here rejects
 * bad input with a clear 400 instead of spending a GraphQL round-trip on a
 * lookup that can never resolve.
 */
const GITHUB_USERNAME_RE = /^[a-zA-Z\d](?:[a-zA-Z\d]|-(?=[a-zA-Z\d])){0,38}$/;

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
  year: number;
  profiles?: ProfileSummary[];
}

/** Per-profile breakdown, included when a request aggregates more than one profile. */
interface ProfileSummary {
  username: string;
  totalCommits: number;
  starsEarned: number;
}

/** The pieces of a single user's data the aggregation step needs. */
interface RawUserStats {
  username: string;
  contributionDays: ContributionDay[];
  languageSizes: Record<string, number>;
  starsEarned: number;
}

/** Fewer public commits than this in the year: fall back to the main language of the user's repositories. */
const MIN_YEAR_COMMITS = 3;

/**
 * Weighted language scores for one user.
 * Main source: the repositories the user committed to in that year (their own and other people's).
 * Each repository adds its languages by share of code, weighted by the square root of the user's
 * commits there, so one very busy repository does not hide all the others.
 * Fallback, when the user has fewer than MIN_YEAR_COMMITS public commits in the year (for example
 * people who work in private repositories): the main language of each of the user's repositories.
 */
function getLanguageSizes(userData: any): Record<string, number> {
  const byRepo: any[] =
    userData.contributionsCollection.commitContributionsByRepository ?? [];
  const yearCommits = byRepo.reduce(
    (sum, item) => sum + (item?.contributions?.totalCount || 0),
    0
  );

  const sizes: Record<string, number> = {};
  if (yearCommits >= MIN_YEAR_COMMITS) {
    for (const item of byRepo) {
      const total = item?.repository?.languages?.totalSize || 0;
      const weight = Math.sqrt(item?.contributions?.totalCount || 0);
      if (total <= 0 || weight <= 0) continue;
      for (const edge of item.repository.languages.edges || []) {
        sizes[edge.node.name] =
          (sizes[edge.node.name] || 0) + (edge.size / total) * weight;
      }
    }
  }

  if (Object.keys(sizes).length === 0) {
    for (const repo of userData.repositories.nodes) {
      if (repo.primaryLanguage?.name) {
        sizes[repo.primaryLanguage.name] =
          (sizes[repo.primaryLanguage.name] || 0) + 1;
      }
    }
  }

  return sizes;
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

// GraphQL query to fetch a user's GitHub data for the year
const query = `
  query($username: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $username) {
      contributionsCollection(from: $from, to: $to) {
        commitContributionsByRepository(maxRepositories: 100) {
          contributions {
            totalCount
          }
          repository {
            languages(first: 6, orderBy: {field: SIZE, direction: DESC}) {
              totalSize
              edges {
                size
                node {
                  name
                }
              }
            }
          }
        }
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
      repositories(first: 100, orderBy: {field: STARGAZERS, direction: DESC}) {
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

/** Fetch and reduce one user's raw GitHub data for the year window. */
async function fetchUserStats(
  username: string,
  from: Date,
  to: Date
): Promise<RawUserStats> {
  try {
    const graphqlResponse = (await octokit.graphql(query, {
      username,
      from: from.toISOString(),
      to: to.toISOString(),
    })) as any;
    const userData = graphqlResponse.user;

    const contributionDays: ContributionDay[] =
      userData.contributionsCollection.contributionCalendar.weeks
        .flatMap((week: any) => week.contributionDays)
        .filter((day: any) => day.date >= from.toISOString().slice(0, 10) && day.date <= to.toISOString().slice(0, 10));

    const totalStars = userData.repositories.nodes.reduce(
      (acc: number, repo: any) => acc + repo.stargazerCount,
      0
    );

    return {
      username,
      contributionDays,
      languageSizes: getLanguageSizes(userData),
      starsEarned: totalStars,
    };
  } catch (error: any) {
    if (/Could not resolve to a User/i.test(error?.message ?? "")) {
      throw new Error(`GitHub user "${username}" was not found`);
    }
    throw error;
  }
}

/**
 * Merge every profile's daily counts into one calendar, keyed by date.
 * GitHub pads each calendar to full weeks, so plain concatenation would
 * double-count overlapping padding days — summing per date avoids that.
 */
function mergeCalendars(stats: RawUserStats[]): ContributionDay[] {
  const byDate = new Map<string, ContributionDay>();
  for (const stat of stats) {
    for (const day of stat.contributionDays) {
      const existing = byDate.get(day.date);
      if (existing) {
        existing.contributionCount += day.contributionCount;
      } else {
        byDate.set(day.date, { ...day });
      }
    }
  }
  return Array.from(byDate.values()).sort((a, b) =>
    a.date.localeCompare(b.date)
  );
}

/** Combine every profile's weighted language scores into one map. */
function mergeLanguageSizes(stats: RawUserStats[]): Record<string, number> {
  const sizes: Record<string, number> = {};
  for (const stat of stats) {
    for (const [language, size] of Object.entries(stat.languageSizes)) {
      sizes[language] = (sizes[language] || 0) + size;
    }
  }
  return sizes;
}

/** Build the final stats object (shared by the single- and multi-profile paths). */
function buildStats(
  contributionDays: ContributionDay[],
  languageSizes: Record<string, number>,
  starsEarned: number,
  year: number,
  profiles?: ProfileSummary[]
): GitHubStats {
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

  const topLanguages = Object.entries(languageSizes)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([lang]) => lang);

  const stats: GitHubStats = {
    longestStreak: maxStreak,
    totalCommits,
    commitRank: getCommitRank(totalCommits),
    calendarData: contributionDays,
    mostActiveDay: {
      name: mostActiveDay ? WEEKDAY_NAMES[parseInt(mostActiveDay[0])] : WEEKDAY_NAMES[0],
      commits: mostActiveDay
        ? Math.round(mostActiveDay[1] / (contributionDays.length / 7)) // Average per day
        : 0,
    },
    mostActiveMonth: {
      name: mostActiveMonth ? MONTH_NAMES[parseInt(mostActiveMonth[0]) - 1] : MONTH_NAMES[0],
      commits: mostActiveMonth ? mostActiveMonth[1] : 0,
    },
    starsEarned: starsEarned,
    topLanguages,
    year,
  };

  if (profiles) {
    stats.profiles = profiles;
  }

  return stats;
}

/**
 * GitHub Stats API endpoint
 * Fetches and processes GitHub statistics including:
 * - Contribution data
 * - Commit patterns
 * - Repository stars
 * - Programming languages
 *
 * @param request - Incoming HTTP request with a 'username' query parameter holding one
 *   username, or up to 10 usernames separated by commas ('usernames' is accepted as an
 *   alias). Multiple usernames return the stats aggregated across all of the profiles,
 *   plus a per-profile breakdown under 'profiles'. An optional 'year' parameter
 *   (default: the current year) scopes every number to that year.
 * @returns JSON response with processed GitHub statistics
 */
export default async function GET(request: Request): Promise<NextResponse> {
  try {
    // Extract usernames from query parameters
    const { searchParams } = new URL(request.url);
    const rawUsernames = searchParams.get("usernames") ?? searchParams.get("username");

    if (!rawUsernames) {
      return NextResponse.json(
        { error: "Username parameter is required" },
        { status: 400 }
      );
    }

    // GitHub logins are case-insensitive, so dedup on the lowercased name
    // while keeping the spelling the visitor typed first — otherwise
    // "user,A" and "user,a" would fetch and double-count the same profile.
    const usernames: string[] = [];
    const seen = new Set<string>();
    for (const name of rawUsernames.split(",").map((n) => n.trim())) {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) continue;
      if (!GITHUB_USERNAME_RE.test(name)) {
        return NextResponse.json(
          { error: `Invalid GitHub username: ${name}` },
          { status: 400 }
        );
      }
      seen.add(key);
      usernames.push(name);
    }
    const dedupedCount = usernames.length;

    if (dedupedCount === 0) {
      return NextResponse.json(
        { error: "Username parameter is required" },
        { status: 400 }
      );
    }

    if (dedupedCount > MAX_PROFILES) {
      return NextResponse.json(
        { error: `Up to ${MAX_PROFILES} profiles can be aggregated per request` },
        { status: 400 }
      );
    }

    const currentYear = new Date().getUTCFullYear();
    const rawYear = searchParams.get("year") ?? String(currentYear);
    // Strictly four digits: parseInt alone would accept "2026.9" or "2026abc".
    const year = /^\d{4}$/.test(rawYear) ? parseInt(rawYear, 10) : NaN;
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

    // Fetch every profile in parallel
    const userStats = await Promise.all(
      usernames.map((username) => fetchUserStats(username, yearStart, to))
    );

    if (userStats.length === 1) {
      // Single profile: unchanged response shape
      const single = userStats[0];
      return NextResponse.json(
        buildStats(single.contributionDays, single.languageSizes, single.starsEarned, year)
      );
    }

    // Multiple profiles: aggregate across all of them and add a per-profile breakdown
    const mergedDays = mergeCalendars(userStats);
    const starsEarned = userStats.reduce((sum, stat) => sum + stat.starsEarned, 0);
    const profiles: ProfileSummary[] = userStats.map((stat) => ({
      username: stat.username,
      totalCommits: stat.contributionDays.reduce(
        (sum, day) => sum + day.contributionCount,
        0
      ),
      starsEarned: stat.starsEarned,
    }));

    return NextResponse.json(
      buildStats(mergedDays, mergeLanguageSizes(userStats), starsEarned, year, profiles)
    );
  } catch (error: any) {
    console.error("Error fetching GitHub stats:", error);
    return NextResponse.json(
      { error: error.message || "Failed to fetch GitHub statistics" },
      { status: /was not found/.test(error?.message ?? "") ? 400 : 500 }
    );
  }
}
