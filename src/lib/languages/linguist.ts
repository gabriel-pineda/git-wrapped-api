import table from "./linguist-table.json";

const VENDORED_PATH =
  /(^|\/)(node_modules|vendor|vendored|third[-_]party|bower_components|dist)\/|\.min\.(js|css)$/i;

const counted = new Set(table.counted);
const groups: Record<string, string | undefined> = table.groups;
const extensions: Record<string, string[] | undefined> = table.extensions;
const primaryExtensions: Record<string, string[] | undefined> = table.primaryExtensions;
const filenames: Record<string, string[] | undefined> = table.filenames;

interface Candidates {
  all: string[];
  /** Languages whose primary extension this is (for a filename match: all of them). */
  primary: string[];
}

function candidatesFor(path: string): Candidates {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const exact = filenames[basename];
  if (exact) return { all: exact, primary: exact };
  // Longest extension first, so compound extensions such as `.blade.php` win over `.php`.
  for (let dot = basename.indexOf("."); dot !== -1; dot = basename.indexOf(".", dot + 1)) {
    const extension = basename.slice(dot).toLowerCase();
    const found = extensions[extension];
    if (found) return { all: found, primary: primaryExtensions[extension] ?? [] };
  }
  return { all: [], primary: [] };
}

/** GitHub reports grouped languages under their group, e.g. TSX as TypeScript. */
function reported(name: string): string | undefined {
  return counted.has(name) ? groups[name] ?? name : undefined;
}

/**
 * Resolves a changed file to the GitHub language it counts towards, or `undefined` when it does
 * not count (vendored, data, prose, unknown, or ambiguous).
 *
 * `repositoryLanguages` are the languages GitHub's Linguist detected in the repository, largest
 * first. Linguist resolves ambiguous extensions with content heuristics we cannot run on a diff,
 * so we reuse its verdict for the repository first. Otherwise an extension counts only when it
 * belongs to one language, or is the primary extension of exactly one language.
 */
export function languageOfPath(
  path: string,
  repositoryLanguages: readonly string[]
): string | undefined {
  if (VENDORED_PATH.test(path)) return undefined;
  const { all, primary } = candidatesFor(path);

  const confirmed = repositoryLanguages.find((name) =>
    all.some((candidate) => reported(candidate) === name)
  );
  if (confirmed !== undefined) return confirmed;

  if (all.length === 1) return reported(all[0]);
  if (primary.length === 1) return reported(primary[0]);
  return undefined;
}
