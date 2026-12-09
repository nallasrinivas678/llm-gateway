// Compares a retrieval report with the committed baseline (evals/baseline-retrieval.json), in plain
// code so it can be unit tested. The report is deterministic (embeddings are cached), so a drop is a
// real change in retrieval, not noise: the gate is strict, with a small tolerance for rounding.
import type { TypeSummary } from "./retrieval.js";

export interface Baseline {
  options?: { topK?: number; candidates?: number; rrfK?: number; floor?: number };
  chunkChars?: number;
  documents?: string[];
  summaries: Record<string, TypeSummary[]>;
}

type Metric = "hit" | "inCandidates" | "mrr" | "standaloneHit" | "refused" | "wronglyRefused";
const HIGHER_IS_BETTER: Metric[] = ["hit", "inCandidates", "mrr", "standaloneHit", "refused"];
const LOWER_IS_BETTER: Metric[] = ["wronglyRefused"];

export interface Change {
  summary: string;
  group: string;
  metric: Metric;
  before: number;
  after: number;
  // after minus before.
  delta: number;
}

export interface Comparison {
  changes: Change[];
  // Groups whose number of questions differs from the baseline, so their rates cannot be compared.
  notComparable: string[];
}

// Every metric that moved, for the summaries (for example "hybrid", "hybrid-hard") present in both.
export function compareToBaseline(current: Record<string, TypeSummary[]>, baseline: Baseline, only?: string[]): Comparison {
  const changes: Change[] = [];
  const notComparable: string[] = [];
  for (const [summary, rows] of Object.entries(current)) {
    if (only && !only.includes(summary)) continue;
    const before = baseline.summaries[summary];
    if (!before) continue;
    for (const row of rows) {
      const old = before.find((b) => b.group === row.group);
      if (!old) continue;
      if (old.n !== row.n) {
        notComparable.push(`${summary} / ${row.group}: ${old.n} questions in the baseline, ${row.n} now`);
        continue;
      }
      for (const metric of [...HIGHER_IS_BETTER, ...LOWER_IS_BETTER]) {
        const a = old[metric];
        const b = row[metric];
        if (a === undefined || b === undefined || Math.abs(b - a) < 1e-9) continue;
        changes.push({ summary, group: row.group, metric, before: a, after: b, delta: b - a });
      }
    }
  }
  return { changes, notComparable };
}

// The changes that are for the worse by more than the tolerance.
export function regressions(changes: Change[], tolerance = 0.02): Change[] {
  return changes.filter((c) => (LOWER_IS_BETTER.includes(c.metric) ? c.delta > tolerance : c.delta < -tolerance));
}

// What differs between the settings of this run and the baseline's (empty when they match).
export function settingsDifferences(
  current: { options: NonNullable<Baseline["options"]>; chunkChars: number; documents: string[] },
  baseline: Baseline,
): string[] {
  const out: string[] = [];
  for (const key of ["topK", "candidates", "rrfK", "floor"] as const) {
    if (baseline.options?.[key] !== undefined && baseline.options[key] !== current.options[key]) out.push(`${key}: ${baseline.options[key]} in the baseline, ${current.options[key]} now`);
  }
  if (baseline.chunkChars !== undefined && baseline.chunkChars !== current.chunkChars) out.push(`chunk size: ${baseline.chunkChars} in the baseline, ${current.chunkChars} now`);
  if (baseline.documents && baseline.documents.join(",") !== current.documents.join(",")) out.push(`documents: ${baseline.documents.join(", ")} in the baseline, ${current.documents.join(", ")} now`);
  return out;
}

const percent = (n: number) => `${(n * 100).toFixed(0)}%`;
const show = (metric: Metric, n: number) => (metric === "mrr" ? n.toFixed(2) : percent(n));
const LABEL: Record<Metric, string> = {
  hit: "hit at K",
  inCandidates: "recall of the candidates",
  mrr: "mean reciprocal rank",
  standaloneHit: "hit with the stand-alone wording",
  refused: "refused",
  wronglyRefused: "wrongly refused",
};

export function formatChange(c: Change): string {
  const better = LOWER_IS_BETTER.includes(c.metric) ? c.delta < 0 : c.delta > 0;
  return `${better ? "better" : "WORSE "}  ${c.summary} / ${c.group}: ${LABEL[c.metric]} ${show(c.metric, c.before)} -> ${show(c.metric, c.after)}`;
}
