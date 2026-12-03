import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as linguist from "linguist-languages";

/** GitHub's language bar only counts these Linguist types; data and prose files are left out. */
const COUNTED_TYPES = new Set(["programming", "markup"]);

/**
 * Lookup for `src/lib/languages/linguist.ts`: the languages GitHub counts, the group each
 * language is reported under, every language an extension or filename may belong to, and the
 * languages whose primary extension it is.
 */
export function buildLinguistTable(languages = Object.values(linguist)) {
  const counted = [];
  const groups = {};
  const extensions = {};
  const primaryExtensions = {};
  const filenames = {};
  const sorted = [...languages].sort((a, b) => a.name.localeCompare(b.name));
  for (const language of sorted) {
    if (COUNTED_TYPES.has(language.type)) counted.push(language.name);
    if (language.group) groups[language.name] = language.group;
    (language.extensions ?? []).forEach((extension, index) => {
      const key = extension.toLowerCase();
      (extensions[key] ??= []).push(language.name);
      if (index === 0) (primaryExtensions[key] ??= []).push(language.name);
    });
    for (const filename of language.filenames ?? []) {
      (filenames[filename] ??= []).push(language.name);
    }
  }
  return { counted, groups, extensions, primaryExtensions, filenames };
}

export const TABLE_PATH = fileURLToPath(
  new URL("../src/lib/languages/linguist-table.json", import.meta.url)
);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await writeFile(TABLE_PATH, `${JSON.stringify(buildLinguistTable())}\n`);
}
