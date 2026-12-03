import {
  aggregateLanguages,
  allocateSamples,
  commitLanguages,
  type ChangedFile,
  type ContributionUnit,
  type LanguageAggregate,
  type LanguageWeights,
  type UnitEvidence,
} from "./aggregate";

export interface GitHubClient {
  graphql<T>(query: string, variables: Record<string, unknown>): Promise<T>;
  getCommitFiles(
    owner: string,
    repo: string,
    sha: string
  ): Promise<{ files: ChangedFile[]; rateLimitRemaining?: number }>;
}

export interface LanguageStatsOptions {
  /** Most commits whose changed files are fetched, one REST request each. */
  sampleBudget?: number;
  maxSamplesPerUnit?: number;
  /** Stop sampling once fewer REST requests than this are left in the rate limit. */
  rateLimitReserve?: number;
  concurrency?: number;
  /** Count private repositories the token can see. Off by default, so results only show public work. */
  includePrivate?: boolean;
}

export interface LanguageStats extends LanguageAggregate {
  /** Commits in public (or, with `includePrivate`, visible) repositories that were counted. */
  totalCommits: number;
  /** Commits whose changed files were inspected. */
  sampledCommits: number;
}

const DEFAULTS: Required<LanguageStatsOptions> = {
  sampleBudget: 200,
  maxSamplesPerUnit: 20,
  rateLimitReserve: 100,
  concurrency: 16,
  includePrivate: false,
};

/** GitHub returns at most this many repositories per contributions query. */
const MAX_REPOSITORIES = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_BATCH = 20;
const LANGUAGE_BATCH = 50;

interface Window {
  from: Date;
  to: Date;
}

interface RepositoryRef {
  id: string;
  owner: string;
  name: string;
  nameWithOwner: string;
}

const CONTRIBUTIONS_QUERY = `
  query($login: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $login) {
      id
      contributionsCollection(from: $from, to: $to) {
        commitContributionsByRepository(maxRepositories: ${MAX_REPOSITORIES}) {
          contributions { totalCount }
          repository { id name nameWithOwner isPrivate owner { login } }
        }
      }
    }
  }
`;

interface ContributionsResponse {
  user: {
    id: string;
    contributionsCollection: {
      commitContributionsByRepository: {
        contributions: { totalCount: number };
        repository: {
          id: string;
          name: string;
          nameWithOwner: string;
          isPrivate: boolean;
          owner: { login: string };
        };
      }[];
    };
  } | null;
}

/** Calendar months in [from, to], in UTC. */
export function monthlyWindows(from: Date, to: Date): Window[] {
  const windows: Window[] = [];
  let start = from;
  while (start <= to) {
    const nextMonth = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const end = new Date(Math.min(nextMonth.getTime() - 1000, to.getTime()));
    windows.push({ from: start, to: end });
    start = nextMonth;
  }
  return windows;
}

function splitWindow({ from, to }: Window): [Window, Window] | null {
  const days = Math.floor((to.getTime() - from.getTime()) / DAY_MS);
  if (days < 1) return null;
  const middle = new Date(from.getTime() + Math.ceil(days / 2) * DAY_MS);
  return [
    { from, to: new Date(middle.getTime() - 1000) },
    { from: middle, to },
  ];
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** GraphQL errors such as one inaccessible repository still come with the rest of the data. */
async function graphqlPartial<T>(
  client: GitHubClient,
  query: string,
  variables: Record<string, unknown>
): Promise<T | undefined> {
  try {
    return await client.graphql<T>(query, variables);
  } catch (error: any) {
    if (error?.data) return error.data as T;
    throw error;
  }
}

/**
 * Every repository the user committed to, per window. GitHub caps each answer at 100
 * repositories and times out on heavy windows, so a window that hits the cap or fails is split
 * until it does not; a single day that still fails is left out.
 */
async function collectUnits(
  client: GitHubClient,
  login: string,
  window: Window,
  includePrivate: boolean,
  out: { userId?: string; units: ContributionUnit[]; repositories: Map<string, RepositoryRef> }
): Promise<void> {
  const data = await graphqlPartial<ContributionsResponse>(client, CONTRIBUTIONS_QUERY, {
    login,
    from: window.from.toISOString(),
    to: window.to.toISOString(),
  }).catch(() => undefined);
  if (data && data.user === null) throw new Error(`GitHub user ${login} not found`);
  const byRepository = data?.user?.contributionsCollection?.commitContributionsByRepository;

  if (!byRepository || byRepository.length >= MAX_REPOSITORIES) {
    const halves = splitWindow(window);
    if (halves) {
      await Promise.all(
        halves.map((half) => collectUnits(client, login, half, includePrivate, out))
      );
      return;
    }
    if (!byRepository) return;
  }
  out.userId = data?.user?.id;

  for (const { contributions, repository } of byRepository) {
    if (repository.isPrivate && !includePrivate) continue;
    if (contributions.totalCount <= 0) continue;
    out.repositories.set(repository.nameWithOwner, {
      id: repository.id,
      owner: repository.owner.login,
      name: repository.name,
      nameWithOwner: repository.nameWithOwner,
    });
    out.units.push({
      repository: repository.nameWithOwner,
      from: window.from.toISOString(),
      to: window.to.toISOString(),
      commits: contributions.totalCount,
    });
  }
}

async function fetchRepositoryLanguages(
  client: GitHubClient,
  repositories: readonly RepositoryRef[]
): Promise<Map<string, { name: string; size: number }[]>> {
  const result = new Map<string, { name: string; size: number }[]>();
  const batches: RepositoryRef[][] = [];
  for (let i = 0; i < repositories.length; i += LANGUAGE_BATCH) {
    batches.push(repositories.slice(i, i + LANGUAGE_BATCH));
  }
  await mapWithConcurrency(batches, 4, async (batch) => {
    const data = await graphqlPartial<{
      nodes: ({ id: string; languages: { edges: { size: number; node: { name: string } }[] } | null } | null)[];
    }>(
      client,
      `query($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on Repository {
            id
            languages(first: 100, orderBy: {field: SIZE, direction: DESC}) {
              edges { size node { name } }
            }
          }
        }
      }`,
      { ids: batch.map((repository) => repository.id) }
    ).catch(() => undefined);
    for (const node of data?.nodes ?? []) {
      const repository = batch.find((item) => item.id === node?.id);
      if (!node?.languages || !repository) continue;
      result.set(
        repository.nameWithOwner,
        node.languages.edges.map((edge) => ({ name: edge.node.name, size: edge.size }))
      );
    }
  });
  return result;
}

/** Evenly spaced picks, so a sample spans the whole window rather than its last days. */
function spread<T>(items: readonly T[], count: number): T[] {
  if (count >= items.length) return items.slice();
  return Array.from({ length: count }, (_, i) => items[Math.floor(((i + 0.5) * items.length) / count)]);
}

const HISTORY_FIELDS = `defaultBranchRef { target { ... on Commit {
  history(author: {id: $author}, since: $since, until: $until, first: 100, after: $after) {
    nodes { oid }
    pageInfo { hasNextPage endCursor }
  }
} } }`;

interface HistoryPage {
  nodes: { oid: string }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

function historyOf(repository: any): HistoryPage | undefined {
  return repository?.defaultBranchRef?.target?.history ?? undefined;
}

/**
 * The user's own commits on the default branch of each unit's repository, within its window.
 * The first page of every unit is fetched in batches; units with more than one page are then
 * paged through, so a sample spans the whole window and not only its newest commits.
 */
async function fetchSampleShas(
  client: GitHubClient,
  userId: string,
  requests: { unit: ContributionUnit; repository: RepositoryRef; count: number }[],
  concurrency: number
): Promise<string[][]> {
  const oids: string[][] = requests.map(() => []);
  const cursors: (string | null)[] = requests.map(() => null);
  const batches: number[][] = [];
  for (let i = 0; i < requests.length; i += HISTORY_BATCH) {
    batches.push(requests.slice(i, i + HISTORY_BATCH).map((_, j) => i + j));
  }
  await mapWithConcurrency(batches, concurrency, async (batch) => {
    const variables: Record<string, unknown> = { author: userId };
    const declarations = ["$author: ID!"];
    const fields = batch.map((index, j) => {
      const { unit, repository } = requests[index];
      variables[`o${j}`] = repository.owner;
      variables[`n${j}`] = repository.name;
      variables[`s${j}`] = unit.from;
      variables[`u${j}`] = unit.to;
      declarations.push(`$o${j}: String!`, `$n${j}: String!`, `$s${j}: GitTimestamp!`, `$u${j}: GitTimestamp!`);
      const fields = HISTORY_FIELDS.replace("$since", `$s${j}`)
        .replace("$until", `$u${j}`)
        .replace(", after: $after", "");
      return `r${j}: repository(owner: $o${j}, name: $n${j}) { ${fields} }`;
    });
    const data = await graphqlPartial<Record<string, any>>(
      client,
      `query(${declarations.join(", ")}) { ${fields.join("\n")} }`,
      variables
    ).catch(() => undefined);
    batch.forEach((index, j) => {
      const history = historyOf(data?.[`r${j}`]);
      oids[index] = (history?.nodes ?? []).map((node) => node.oid);
      cursors[index] = history?.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
    });
  });

  const paged = requests.map((_, index) => index).filter((index) => cursors[index] !== null);
  await mapWithConcurrency(paged, concurrency, async (index) => {
    const { unit, repository } = requests[index];
    let after = cursors[index];
    while (after !== null && oids[index].length < unit.commits) {
      const data = await graphqlPartial<{ repository: any }>(
        client,
        `query($owner: String!, $name: String!, $author: ID!, $since: GitTimestamp!, $until: GitTimestamp!, $after: String) {
          repository(owner: $owner, name: $name) { ${HISTORY_FIELDS} }
        }`,
        { owner: repository.owner, name: repository.name, author: userId, since: unit.from, until: unit.to, after }
      ).catch(() => undefined);
      const history = historyOf(data?.repository);
      if (!history) break;
      oids[index].push(...history.nodes.map((node) => node.oid));
      after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
    }
  });

  return oids.map((list, index) => spread(list, requests[index].count));
}

/**
 * Languages of the commits the user made in the period, weighted by how many commits they made.
 *
 * Each repository and month counts by the user's commits there, not by the repository's size,
 * and its languages come from the files the user changed in a sample of those commits, so a
 * repository that moved to another language during the year counts the language of the time.
 * Units left unsampled (budget or rate limit exhausted) fall back to the repository's current
 * language composition.
 */
export async function collectLanguageStats(
  client: GitHubClient,
  login: string,
  from: Date,
  to: Date,
  options: LanguageStatsOptions = {}
): Promise<LanguageStats> {
  const settings: Required<LanguageStatsOptions> = {
    sampleBudget: options.sampleBudget ?? DEFAULTS.sampleBudget,
    maxSamplesPerUnit: options.maxSamplesPerUnit ?? DEFAULTS.maxSamplesPerUnit,
    rateLimitReserve: options.rateLimitReserve ?? DEFAULTS.rateLimitReserve,
    concurrency: options.concurrency ?? DEFAULTS.concurrency,
    includePrivate: options.includePrivate ?? DEFAULTS.includePrivate,
  };
  const collected = {
    userId: undefined as string | undefined,
    units: [] as ContributionUnit[],
    repositories: new Map<string, RepositoryRef>(),
  };
  await Promise.all(
    monthlyWindows(from, to).map((window) =>
      collectUnits(client, login, window, settings.includePrivate, collected)
    )
  );
  const units = collected.units.sort(
    (a, b) => a.repository.localeCompare(b.repository) || a.from.localeCompare(b.from)
  );
  const repositories = collected.repositories;
  const languages = await fetchRepositoryLanguages(client, Array.from(repositories.values()));

  const allocation = allocateSamples(units, settings.sampleBudget, settings.maxSamplesPerUnit);
  const requests = units
    .map((unit, index) => ({ unit, index, repository: repositories.get(unit.repository)!, count: allocation[index] }))
    .filter((request) => request.count > 0);
  const shas =
    collected.userId && requests.length > 0
      ? await fetchSampleShas(client, collected.userId, requests, settings.concurrency)
      : [];

  const samples: (LanguageWeights | null)[][] = units.map(() => []);
  const jobs = requests.flatMap((request, i) =>
    (shas[i] ?? []).map((sha) => ({ request, sha }))
  );
  let remaining = Infinity;
  await mapWithConcurrency(jobs, settings.concurrency, async ({ request, sha }) => {
    if (remaining <= settings.rateLimitReserve) return;
    try {
      const { files, rateLimitRemaining } = await client.getCommitFiles(
        request.repository.owner,
        request.repository.name,
        sha
      );
      if (rateLimitRemaining !== undefined) remaining = Math.min(remaining, rateLimitRemaining);
      const repositoryLanguages = (languages.get(request.unit.repository) ?? []).map((l) => l.name);
      samples[request.index].push(commitLanguages(files, repositoryLanguages));
    } catch (error: any) {
      if (error?.status === 403 || error?.status === 429) remaining = 0;
    }
  });

  const evidence: UnitEvidence[] = units.map((unit, index) => ({
    unit,
    repositoryLanguages: languages.get(unit.repository) ?? [],
    samples: samples[index],
  }));
  const aggregate = aggregateLanguages(evidence);
  return {
    ...aggregate,
    totalCommits: units.reduce((sum, unit) => sum + unit.commits, 0),
    sampledCommits: samples.reduce((sum, list) => sum + list.length, 0),
  };
}
