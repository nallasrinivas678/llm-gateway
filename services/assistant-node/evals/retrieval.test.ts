import { describe, expect, it } from "vitest";
import { fuse, keywordRank, retrieve, rowFor, stem, summarizeByType, tokens, vectorRank, type EvalChunk, type ReportRow } from "./retrieval.js";
import type { EvalQuestion } from "./types.js";

describe("stem and tokens", () => {
  it("stems plurals and common endings, and leaves short words and double s alone", () => {
    expect(stem("claims")).toBe("claim");
    expect(stem("approved")).toBe("approv");
    expect(stem("policies")).toBe("policy");
    expect(stem("boxes")).toBe("box");
    expect(stem("business")).toBe("business");
    expect(stem("gas")).toBe("gas");
    expect(stem("submitting")).toBe("submitt");
  });

  it("drops stop words, joins thousands, and keeps a hyphenated code whole and in parts", () => {
    expect(tokens("What is the limit in clause 14.1?")).toEqual(["limit", "clause", "14", "1"]);
    expect(tokens("1,850 dollars")).toEqual(["1850", "dollar"]);
    expect(tokens("Error E-117 on HX-4417")).toEqual(["e-117", "hx-4417", "error", "e", "117", "on", "hx", "4417"].filter((t) => t !== "on"));
  });
});

const chunk = (page: number, content: string, embedding: number[]): EvalChunk => ({ page, content, embedding });
// Page 1 is close to the question by meaning; page 2 holds the exact code but is far by meaning;
// page 3 is neutral; page 4 repeats a common word.
const chunks = [
  chunk(1, "The monthly rent is 1850 dollars and is due on the first day.", [1, 0]),
  chunk(2, "Form EX-477 is used for training claims.", [0, 1]),
  chunk(3, "The building has a parking lot behind the office.", [0.6, 0.6]),
  chunk(4, "Claims are reviewed every month by the finance team.", [0.5, 0.3]),
];

describe("keywordRank", () => {
  it("ranks the chunk that holds the exact code first, and leaves out chunks with no matching term", () => {
    expect(keywordRank(chunks, "Which form is EX-477?")[0]).toBe(1);
    expect(keywordRank(chunks, "zebra")).toEqual([]);
  });

  it("prefers a rarer term over a common one", () => {
    // "claims" is in two chunks, "training" in one: the chunk with both words comes first.
    expect(keywordRank(chunks, "training claims")).toEqual([1, 3]);
  });
});

describe("vectorRank", () => {
  it("orders by cosine similarity, best first, with ties by position", () => {
    const ranked = vectorRank(chunks, [1, 0]);
    expect(ranked.map((r) => r.index)).toEqual([0, 3, 2, 1]);
    expect(ranked[0]!.similarity).toBeCloseTo(1);
  });
});

describe("fuse", () => {
  it("adds 1 / (k + rank) for each list an item is in, so items in both lists rise", () => {
    const fused = fuse([[10, 20, 30], [20, 40]], 60);
    expect(fused.map((f) => f.index)).toEqual([20, 10, 40, 30]);
    expect(fused[0]!.score).toBeCloseTo(1 / 62 + 1 / 61);
    expect(fused[1]!.score).toBeCloseTo(1 / 61);
  });

  it("keeps the first list's order on a tie, and handles no lists", () => {
    expect(fuse([[1, 2], [2, 1]], 60).map((f) => f.index)).toEqual([1, 2]);
    expect(fuse([], 60)).toEqual([]);
  });
});

describe("retrieve", () => {
  const options = { topK: 2, candidates: 4, rrfK: 60, floor: 0.5 };
  const queryVector = [1, 0];

  it("vector: the top K by cosine above the floor, and the candidates before the floor", () => {
    const r = retrieve("vector", chunks, queryVector, "rent", options);
    expect(r.pages).toEqual([1, 4]);
    expect(r.candidatePages).toEqual([1, 4, 3, 2]);
    expect(retrieve("vector", chunks, queryVector, "rent", { ...options, floor: 0.99 }).pages).toEqual([1]);
    expect(retrieve("vector", chunks, [0, -1], "rent", { ...options, floor: 0.5 }).pages).toEqual([]);
  });

  it("keyword: the top K by BM25 with no floor", () => {
    expect(retrieve("keyword", chunks, queryVector, "Which form is EX-477?", options).pages).toEqual([2]);
    expect(retrieve("keyword", chunks, queryVector, "zebra", options).pages).toEqual([]);
  });

  it("hybrid: brings in the exact-code chunk even though its cosine is under the floor", () => {
    const vectorOnly = retrieve("vector", chunks, queryVector, "Which form is EX-477?", options);
    expect(vectorOnly.pages).not.toContain(2);
    const hybrid = retrieve("hybrid", chunks, queryVector, "Which form is EX-477?", options);
    expect(hybrid.pages).toContain(2);
    expect(hybrid.candidatePages).toContain(2);
  });

  it("hybrid: refuses when no merged chunk reaches the floor, whatever the keyword leg found", () => {
    const farQuery = [0, -1];
    const hybrid = retrieve("hybrid", chunks, farQuery, "Which form is EX-477?", options);
    expect(hybrid.pages).toEqual([]);
    expect(hybrid.candidatePages.length).toBeGreaterThan(0);
  });

  it("hybrid: drops a chunk that is under the floor and did not come from the keyword leg", () => {
    // Page 4's cosine to [1, 0] is high enough, page 2's is zero and the question has no word of page 2.
    const hybrid = retrieve("hybrid", chunks, queryVector, "rent", { ...options, topK: 4, floor: 0.5 });
    expect(hybrid.pages).not.toContain(2);
    expect(hybrid.pages).toContain(1);
  });
});

describe("report", () => {
  const question = (overrides: Partial<EvalQuestion>): EvalQuestion => ({ id: "q", question: "q", type: "lookup", goldPages: [1], mustInclude: ["x"], ...overrides });
  const row = (q: EvalQuestion, pages: number[], candidatePages: number[], standalone?: number[]) =>
    rowFor("vector", q, { pages, candidatePages }, standalone ? { pages: standalone, candidatePages: standalone } : undefined);

  it("scores an answerable question: hit, miss, refused, and where the gold page sits among the candidates", () => {
    expect(row(question({}), [1], [3, 1])).toMatchObject({ outcome: "hit", inCandidates: true, rr: 0.5 });
    expect(row(question({}), [2], [2, 3])).toMatchObject({ outcome: "miss", inCandidates: false, rr: 0 });
    expect(row(question({}), [], [1])).toMatchObject({ outcome: "wrongly_refused", inCandidates: true, rr: 1 });
  });

  it("scores an unanswerable question as refused when nothing went on, and a follow-up also with its stand-alone form", () => {
    expect(row(question({ type: "unanswerable", goldPages: [] }), [], [4]).outcome).toBe("correct_refusal");
    expect(row(question({ type: "unanswerable", goldPages: [] }), [4], [4]).outcome).toBe("false_pass");
    expect(row(question({ type: "follow-up" }), [3], [3], [1]).standaloneOutcome).toBe("hit");
  });

  it("summarizes by question type, with the follow-up's stand-alone hit rate and near-topic refusals", () => {
    const rows: ReportRow[] = [
      row(question({ type: "exact-term" }), [1], [1]),
      row(question({ type: "exact-term" }), [2], [2]),
      row(question({ type: "follow-up" }), [2], [2], [1]),
      row(question({ type: "unanswerable", goldPages: [], nearTopic: true }), [], []),
      row(question({ type: "unanswerable", goldPages: [], nearTopic: true }), [3], [3]),
      row(question({ type: "unanswerable", goldPages: [] }), [], []),
    ];
    const summary = Object.fromEntries(summarizeByType(rows).map((s) => [s.group, s]));
    expect(summary["exact-term"]).toMatchObject({ n: 2, hit: 0.5 });
    expect(summary["follow-up"]).toMatchObject({ n: 1, hit: 0, standaloneHit: 1 });
    expect(summary["all answerable"]).toMatchObject({ n: 3 });
    expect(summary["unanswerable, near topic"]).toMatchObject({ n: 2, refused: 0.5 });
    expect(summary["unanswerable, off topic"]).toMatchObject({ n: 1, refused: 1 });
    expect(summary["lookup"]).toBeUndefined();
  });
});
