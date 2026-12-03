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

interface ContributionDay {
  contributionCount: number;
  date: string;
  weekday: number;
}

interface GitHubStats {
  longestStreak: number;
  totalCommits: number;
  totalContributions: number;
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
}

/** Fewer public commits than this in the year: fall back to the main language of the user's repositories. */
const MIN_YEAR_COMMITS = 3;

/**
 * Top 3 languages of the year.
 * Main source: the repositories the user committed to in that year (their own and other people's).
 * Each repository adds its languages by share of code, weighted by the square root of the user's
 * commits there, so one very busy repository does not hide all the others.
 * Fallback, when the user has fewer than MIN_YEAR_COMMITS public commits in the year (for example
 * people who work in private repositories): the main language of each of the user's repositories.
 */
function getTopLanguages(userData: any): string[] {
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

  return Object.entries(sizes)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([lang]) => lang);
}

/**
 * Determines the user's commit rank based on their total number of commits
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
      query($username: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $username) {
          contributionsCollection(from: $from, to: $to) {
            totalCommitContributions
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

    const graphqlResponse = (await octokit.graphql(query, {
      username,
      from: yearStart.toISOString(),
      to: to.toISOString(),
    })) as any;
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
    const topLanguages = getTopLanguages(userData);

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

    // The calendar counts every kind of contribution (pull requests, issues, reviews, ...),
    // so commits come from their own counter.
    const totalContributions = contributionDays.reduce(
      (sum, day) => sum + day.contributionCount,
      0
    );
    const totalCommits: number =
      userData.contributionsCollection.totalCommitContributions;

    // Prepare and return the final statistics
    const stats: GitHubStats = {
      longestStreak: maxStreak,
      totalCommits,
      totalContributions,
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
      topLanguages,
      year,
    };

    return NextResponse.json(stats);
  } catch (error: any) {
    console.error("Error fetching GitHub stats:", error);
    return NextResponse.json(
      { error: error.message || "Failed to fetch GitHub statistics" },
      { status: 500 }
    );
  }
}
