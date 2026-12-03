import { languageOfPath } from "./linguist";

export type LanguageWeights = Record<string, number>;

export interface ChangedFile {
  filename: string;
  additions: number;
  deletions: number;
}

/** One repository in one time window, with the user's commit count there. */
export interface ContributionUnit {
  repository: string;
  from: string;
  to: string;
  commits: number;
}

export interface UnitEvidence {
  unit: ContributionUnit;
  /** Size of each language in the repository today, largest first. */
  repositoryLanguages: { name: string; size: number }[];
  /** Language mix of each sampled commit; `null` when the commit changed no counted file. */
  samples: (LanguageWeights | null)[];
}

export interface LanguageShare {
  name: string;
  /** Share of the user's commit activity, in percent. */
  size: number;
}

export interface RepositoryBreakdown {
  repository: string;
  commits: number;
  sampledCommits: number;
  /** Commits attributed to each language. */
  languages: LanguageWeights;
}

export interface LanguageAggregate {
  languages: LanguageShare[];
  repositories: RepositoryBreakdown[];
}

/**
 * Splits a budget of commit samples across units in proportion to their commit counts
 * (largest remainder method), so the units that weigh most in the result are measured best.
 * A unit never gets more samples than it has commits or than `maxPerUnit`; what a capped unit
 * cannot take goes to the others.
 */
export function allocateSamples(
  units: readonly ContributionUnit[],
  budget: number,
  maxPerUnit: number
): number[] {
  const allocation = units.map(() => 0);
  const capacity = units.map((unit) => Math.max(0, Math.min(unit.commits, maxPerUnit)));
  const order = units
    .map((unit, index) => ({ index, commits: unit.commits }))
    .sort((a, b) => b.commits - a.commits || a.index - b.index);

  let left = Math.max(0, Math.floor(budget));
  while (left > 0) {
    const open = order.filter(({ index }) => allocation[index] < capacity[index]);
    if (open.length === 0) break;
    const totalCommits = open.reduce((sum, { commits }) => sum + commits, 0);
    const round = left;
    const shares = open.map(({ index, commits }) => {
      const ideal = (round * commits) / totalCommits;
      const room = capacity[index] - allocation[index];
      return { index, whole: Math.min(Math.floor(ideal), room), rest: ideal - Math.floor(ideal) };
    });
    for (const share of shares) {
      allocation[share.index] += share.whole;
      left -= share.whole;
    }
    for (const share of shares.sort((a, b) => b.rest - a.rest)) {
      if (left === 0) break;
      if (allocation[share.index] < capacity[share.index]) {
        allocation[share.index]++;
        left--;
      }
    }
  }
  return allocation;
}

/** Language mix of one commit, by lines changed in files that count towards a language. */
export function commitLanguages(
  files: readonly ChangedFile[],
  repositoryLanguages: readonly string[]
): LanguageWeights | null {
  const lines: LanguageWeights = {};
  let total = 0;
  for (const file of files) {
    const changed = file.additions + file.deletions;
    if (changed <= 0) continue;
    const language = languageOfPath(file.filename, repositoryLanguages);
    if (language === undefined) continue;
    lines[language] = (lines[language] ?? 0) + changed;
    total += changed;
  }
  if (total === 0) return null;
  return normalise(lines);
}

function normalise(weights: LanguageWeights): LanguageWeights {
  const total = Object.values(weights).reduce((sum, value) => sum + value, 0);
  const result: LanguageWeights = {};
  if (total <= 0) return result;
  for (const [name, value] of Object.entries(weights)) result[name] = value / total;
  return result;
}

/**
 * Commits attributed to each language in one unit.
 *
 * Every commit counts once, whatever its size, so one large generated or vendored change cannot
 * outweigh a year of small ones. The unit's language mix comes from its sampled commits that
 * changed code; commits that only touched configuration or docs say nothing about the mix. A unit
 * without such a sample falls back to the repository's current language composition, so every
 * unit carries the full weight of its commits whether or not it was sampled.
 */
export function unitLanguages(evidence: UnitEvidence): LanguageWeights {
  const { unit, repositoryLanguages } = evidence;
  const samples = evidence.samples.filter((sample): sample is LanguageWeights => sample !== null);
  const result: LanguageWeights = {};
  if (samples.length > 0) {
    for (const sample of samples) {
      for (const [name, share] of Object.entries(sample)) {
        result[name] = (result[name] ?? 0) + (share * unit.commits) / samples.length;
      }
    }
    return result;
  }
  const composition = normalise(
    Object.fromEntries(repositoryLanguages.map(({ name, size }) => [name, size]))
  );
  for (const [name, share] of Object.entries(composition)) result[name] = share * unit.commits;
  return result;
}

function byWeightThenName([nameA, a]: [string, number], [nameB, b]: [string, number]) {
  return b - a || nameA.localeCompare(nameB);
}

export function aggregateLanguages(evidence: readonly UnitEvidence[]): LanguageAggregate {
  const totals: LanguageWeights = {};
  const repositories = new Map<string, RepositoryBreakdown>();

  for (const item of evidence) {
    const languages = unitLanguages(item);
    let repository = repositories.get(item.unit.repository);
    if (!repository) {
      repository = { repository: item.unit.repository, commits: 0, sampledCommits: 0, languages: {} };
      repositories.set(item.unit.repository, repository);
    }
    repository.commits += item.unit.commits;
    repository.sampledCommits += item.samples.length;
    for (const [name, weight] of Object.entries(languages)) {
      totals[name] = (totals[name] ?? 0) + weight;
      repository.languages[name] = (repository.languages[name] ?? 0) + weight;
    }
  }

  const shares = normalise(totals);
  return {
    languages: Object.entries(shares)
      .sort(byWeightThenName)
      .map(([name, share]) => ({ name, size: share * 100 })),
    repositories: Array.from(repositories.values()).sort(
      (a, b) => b.commits - a.commits || a.repository.localeCompare(b.repository)
    ),
  };
}
