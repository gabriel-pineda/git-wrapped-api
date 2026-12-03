import { assert, describe, expect, it } from "vitest";
import {
  aggregateLanguages,
  allocateSamples,
  commitLanguages,
  unitLanguages,
  type ContributionUnit,
} from "./aggregate";

function unit(repository: string, commits: number, from = "2026-01-01T00:00:00.000Z"): ContributionUnit {
  return { repository, commits, from, to: from };
}

describe("allocateSamples", () => {
  it("splits the budget in proportion to commits", () => {
    expect(allocateSamples([unit("a", 300), unit("b", 100)], 8, 100)).toEqual([6, 2]);
  });

  it("measures busy units before tiny ones when there are more units than samples", () => {
    const units = [unit("tiny-1", 1), unit("busy", 471), unit("tiny-2", 1), unit("tiny-3", 1)];

    expect(allocateSamples(units, 3, 20)).toEqual([0, 3, 0, 0]);
  });

  it("gives what a capped unit cannot take to the others", () => {
    expect(allocateSamples([unit("a", 1000), unit("b", 10)], 15, 10)).toEqual([10, 5]);
  });

  it("never samples more commits than a unit has", () => {
    expect(allocateSamples([unit("a", 2), unit("b", 3)], 100, 20)).toEqual([2, 3]);
  });

  it("allocates nothing with no budget", () => {
    expect(allocateSamples([unit("a", 10)], 0, 20)).toEqual([0]);
  });
});

describe("commitLanguages", () => {
  it("weights a commit's languages by lines changed in counted files", () => {
    const files = [
      { filename: "src/main.rs", additions: 30, deletions: 0 },
      { filename: "flake.nix", additions: 5, deletions: 5 },
      { filename: "Cargo.lock", additions: 900, deletions: 900 },
      { filename: "README.md", additions: 40, deletions: 0 },
    ];

    expect(commitLanguages(files, ["Rust", "Nix"])).toEqual({ Rust: 0.75, Nix: 0.25 });
  });

  it("returns null for a commit that changed no counted file", () => {
    const files = [{ filename: ".github/workflows/ci.yaml", additions: 3, deletions: 1 }];

    expect(commitLanguages(files, ["TypeScript"])).toBeNull();
  });
});

describe("unitLanguages", () => {
  it("attributes the unit's commits by its sampled commits", () => {
    const result = unitLanguages({
      unit: unit("org/app", 100),
      repositoryLanguages: [{ name: "TypeScript", size: 1 }],
      samples: [{ Rust: 1 }, { Rust: 0.5, TypeScript: 0.5 }],
    });

    expect(result).toEqual({ Rust: 75, TypeScript: 25 });
  });

  it("takes the mix from commits that changed code, ignoring config-only ones", () => {
    const result = unitLanguages({
      unit: unit("org/app", 100),
      repositoryLanguages: [{ name: "TypeScript", size: 1 }],
      samples: [{ Rust: 1 }, null],
    });

    expect(result).toEqual({ Rust: 100 });
  });

  it("falls back to the repository composition when every sampled commit was config-only", () => {
    const result = unitLanguages({
      unit: unit("org/app", 10),
      repositoryLanguages: [{ name: "Go", size: 1 }],
      samples: [null, null],
    });

    expect(result).toEqual({ Go: 10 });
  });

  it("falls back to the repository composition when no commit was sampled", () => {
    const result = unitLanguages({
      unit: unit("org/app", 10),
      repositoryLanguages: [
        { name: "Rust", size: 900 },
        { name: "TypeScript", size: 100 },
      ],
      samples: [],
    });

    expect(result).toEqual({ Rust: 9, TypeScript: 1 });
  });
});

describe("aggregateLanguages", () => {
  it("does not let a huge repository with one commit outweigh a busy small one", () => {
    const { languages } = aggregateLanguages([
      {
        unit: unit("someone/huge-monorepo", 1),
        repositoryLanguages: [{ name: "Java", size: 500_000_000 }],
        samples: [],
      },
      {
        unit: unit("org/small-cli", 50),
        repositoryLanguages: [{ name: "Rust", size: 20_000 }],
        samples: [],
      },
    ]);

    expect(languages.map(({ name }) => name)).toEqual(["Rust", "Java"]);
  });

  it("counts a repository that migrated languages by the language of each period", () => {
    const { languages, repositories } = aggregateLanguages([
      {
        unit: unit("org/tool", 30, "2026-01-01T00:00:00.000Z"),
        repositoryLanguages: [{ name: "Rust", size: 95 }, { name: "TypeScript", size: 5 }],
        samples: [{ TypeScript: 1 }, { TypeScript: 1 }],
      },
      {
        unit: unit("org/tool", 10, "2026-11-01T00:00:00.000Z"),
        repositoryLanguages: [{ name: "Rust", size: 95 }, { name: "TypeScript", size: 5 }],
        samples: [{ Rust: 1 }],
      },
    ]);

    expect(languages).toEqual([
      { name: "TypeScript", size: 75 },
      { name: "Rust", size: 25 },
    ]);
    const [tool] = repositories;
    assert.isDefined(tool, "expected the repository in the breakdown");
    expect(tool).toEqual({
      repository: "org/tool",
      commits: 40,
      sampledCommits: 3,
      languages: { TypeScript: 30, Rust: 10 },
    });
  });

  it("gives sampled and unsampled units the same weight per commit", () => {
    const { languages } = aggregateLanguages([
      {
        unit: unit("me/web", 100),
        repositoryLanguages: [{ name: "TypeScript", size: 1 }],
        samples: [{ TypeScript: 1 }, null],
      },
      {
        unit: unit("me/ml", 100),
        repositoryLanguages: [{ name: "Python", size: 1 }],
        samples: [],
      },
    ]);

    expect(languages).toEqual([
      { name: "Python", size: 50 },
      { name: "TypeScript", size: 50 },
    ]);
  });

  it("returns no languages when nothing was attributed", () => {
    expect(aggregateLanguages([]).languages).toEqual([]);
  });
});
