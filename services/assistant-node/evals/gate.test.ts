import { describe, expect, it } from "vitest";
import { compareToBaseline, formatChange, regressions, settingsDifferences, type Baseline } from "./gate.js";
import type { TypeSummary } from "./retrieval.js";

const row = (group: string, n: number, values: Partial<TypeSummary> = {}): TypeSummary => ({ group, n, ...values });
const baseline: Baseline = {
  options: { topK: 6, candidates: 30, rrfK: 60, floor: 0.55 },
  chunkChars: 2400,
  documents: ["lease", "policy"],
  summaries: {
    hybrid: [row("exact-term", 14, { hit: 1, inCandidates: 1, mrr: 0.96, wronglyRefused: 0 }), row("unanswerable, near topic", 6, { refused: 0 })],
    vector: [row("exact-term", 14, { hit: 1, inCandidates: 1, mrr: 0.89, wronglyRefused: 0 })],
  },
};

describe("compareToBaseline", () => {
  it("lists only the metrics that moved, for the summaries in both", () => {
    const current = {
      hybrid: [row("exact-term", 14, { hit: 0.93, inCandidates: 1, mrr: 0.97, wronglyRefused: 0.07 }), row("unanswerable, near topic", 6, { refused: 0.5 })],
      keyword: [row("exact-term", 14, { hit: 1 })],
    };
    const { changes, notComparable } = compareToBaseline(current, baseline);
    expect(notComparable).toEqual([]);
    expect(changes.map((c) => `${c.group}:${c.metric}`)).toEqual(["exact-term:hit", "exact-term:mrr", "exact-term:wronglyRefused", "unanswerable, near topic:refused"]);
    expect(changes[0]).toMatchObject({ before: 1, after: 0.93 });
    expect(changes[0]!.delta).toBeCloseTo(-0.07);
  });

  it("looks only at the summaries asked for", () => {
    const current = { hybrid: [row("exact-term", 14, { hit: 0.5 })], vector: [row("exact-term", 14, { hit: 0.5 })] };
    expect(compareToBaseline(current, baseline, ["vector"]).changes.map((c) => c.summary)).toEqual(["vector"]);
  });

  it("skips a group whose number of questions changed, and says so", () => {
    const { changes, notComparable } = compareToBaseline({ hybrid: [row("exact-term", 16, { hit: 0.5 })] }, baseline);
    expect(changes).toEqual([]);
    expect(notComparable).toEqual(["hybrid / exact-term: 14 questions in the baseline, 16 now"]);
  });

  it("ignores a group the baseline does not have, and metrics a group does not report", () => {
    expect(compareToBaseline({ hybrid: [row("lookup", 5, { hit: 0.2 })] }, baseline).changes).toEqual([]);
    expect(compareToBaseline({ hybrid: [row("exact-term", 14, { hit: 1 })] }, baseline).changes).toEqual([]);
  });
});

describe("regressions", () => {
  const change = (metric: "hit" | "wronglyRefused" | "refused", before: number, after: number) => ({ summary: "hybrid", group: "g", metric, before, after, delta: after - before });

  it("flags a drop in a higher-is-better metric and a rise in wrongly refused, beyond the tolerance", () => {
    expect(regressions([change("hit", 1, 0.9), change("wronglyRefused", 0, 0.1), change("refused", 0.5, 0.2)])).toHaveLength(3);
  });

  it("does not flag an improvement, or a move inside the tolerance", () => {
    expect(regressions([change("hit", 0.9, 1), change("wronglyRefused", 0.1, 0), change("hit", 1, 0.99), change("wronglyRefused", 0, 0.01)])).toEqual([]);
    expect(regressions([change("hit", 1, 0.9)], 0.2)).toEqual([]);
  });
});

describe("settingsDifferences", () => {
  const same = { options: { topK: 6, candidates: 30, rrfK: 60, floor: 0.55 }, chunkChars: 2400, documents: ["lease", "policy"] };

  it("is empty when the run used the baseline's settings", () => {
    expect(settingsDifferences(same, baseline)).toEqual([]);
  });

  it("names every setting that differs", () => {
    const differences = settingsDifferences({ options: { ...same.options, topK: 3, floor: 0.6 }, chunkChars: 1200, documents: ["lease"] }, baseline);
    expect(differences).toEqual([
      "topK: 6 in the baseline, 3 now",
      "floor: 0.55 in the baseline, 0.6 now",
      "chunk size: 2400 in the baseline, 1200 now",
      "documents: lease, policy in the baseline, lease now",
    ]);
  });

  it("has nothing to say about a baseline that records no settings", () => {
    expect(settingsDifferences(same, { summaries: {} })).toEqual([]);
  });
});

describe("formatChange", () => {
  it("says better or worse, the group and both values", () => {
    expect(formatChange({ summary: "hybrid", group: "exact-term", metric: "mrr", before: 0.96, after: 0.9, delta: -0.06 })).toBe("WORSE   hybrid / exact-term: mean reciprocal rank 0.96 -> 0.90");
    expect(formatChange({ summary: "hybrid", group: "all answerable", metric: "wronglyRefused", before: 0.1, after: 0, delta: -0.1 })).toBe("better  hybrid / all answerable: wrongly refused 10% -> 0%");
  });
});
