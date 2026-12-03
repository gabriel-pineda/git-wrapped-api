import { describe, expect, it } from "vitest";
import { languageOfPath } from "./linguist";

describe("languageOfPath", () => {
  it.each([
    ["src/index.ts", "TypeScript"],
    ["build.zig", "Zig"],
    ["flake.nix", "Nix"],
    ["src/routes/+page.svelte", "Svelte"],
    ["Makefile", "Makefile"],
  ])("resolves the unambiguous file %s to %s", (path, language) => {
    expect(languageOfPath(path, [])).toBe(language);
  });

  it.each(["README.md", "pnpm-lock.yaml", "package.json", "Cargo.toml", "LICENSE"])(
    "does not count the data, prose or unknown file %s",
    (path) => {
      expect(languageOfPath(path, [])).toBeUndefined();
    }
  );

  it("uses the repository's languages to resolve an ambiguous extension", () => {
    expect(languageOfPath("src/main.rs", ["Rust", "Nix"])).toBe("Rust");
    expect(languageOfPath("src/index.ts", ["TypeScript"])).toBe("TypeScript");
    expect(languageOfPath("include/vec.h", ["C++", "C"])).toBe("C++");
  });

  it("does not guess an extension that is the primary extension of several languages", () => {
    expect(languageOfPath("src/main.rs", ["TypeScript"])).toBeUndefined();
  });

  it("still counts a language the repository no longer has, when its extension is unambiguous", () => {
    expect(languageOfPath("src/legacy.ts", ["Rust"])).toBe("TypeScript");
  });

  it.each([
    ["src/App.tsx", ["TypeScript"], "TypeScript"],
    ["src/App.tsx", [], "TypeScript"],
    ["config/fish/config.fish", [], "Shell"],
    ["app/views/index.html.erb", ["Ruby", "HTML"], "HTML"],
  ])("reports %s under GitHub's language group", (path, repositoryLanguages, language) => {
    expect(languageOfPath(path, repositoryLanguages)).toBe(language);
  });

  it("does not count Markdown as a programming language even when another language claims .md", () => {
    expect(languageOfPath("docs/guide.md", ["Rust", "TypeScript"])).toBeUndefined();
  });

  it.each(["node_modules/pkg/index.js", "vendor/lib/a.go", "public/app.min.js", "dist/index.js"])(
    "skips the vendored file %s",
    (path) => {
      expect(languageOfPath(path, ["JavaScript", "Go"])).toBeUndefined();
    }
  );
});

describe("linguist-table.json", () => {
  it("matches the installed linguist-languages (run `npm run generate:linguist` to update)", async () => {
    const { buildLinguistTable } = await import("../../../scripts/linguist-table.mjs");
    const { default: table } = await import("./linguist-table.json");

    expect(JSON.parse(JSON.stringify(buildLinguistTable()))).toEqual(table);
  });
});
