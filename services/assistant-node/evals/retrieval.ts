// The retrieval strategies the PDF Q&A evals compare, in plain code over chunks held in memory:
// vector only (what ask.ts does today), keyword only (BM25), and hybrid (both, merged with
// reciprocal rank fusion). No model and no network, so it is unit tested.
//
// The keyword leg here is BM25 with a small English stop list and a light stemmer. The database
// version (migration 20261209000000_hybrid_search.sql) uses Postgres full text search instead, so the
// two rank a little differently; the live check compares them on the same chunks.
import { cosine, retrievalOutcome, reciprocalRank, type RetrievalOutcome } from "./score.js";
import type { EvalQuestion, QuestionType } from "./types.js";

export interface EvalChunk {
  page: number;
  content: string;
  embedding: number[];
}

export type RetrieverName = "vector" | "keyword" | "hybrid";
export const RETRIEVERS: RetrieverName[] = ["vector", "keyword", "hybrid"];

export interface RetrievalOptions {
  topK: number;
  // How many chunks each leg contributes before they are merged (and the pool "hit at candidates" looks at).
  candidates: number;
  rrfK: number;
  // The cosine similarity a chunk must reach (see `retrieve` for how hybrid uses it).
  floor: number;
}

const STOP = new Set(
  (
    "a an the and or of to for in on at by with from as is are was were be been it its this that these those i me my we our you your they them their " +
    "what which who whom whose how when where why do does did can could should would will must may might not no yes if than then so there here about " +
    "has have had any all some into over under per also just only very more most such"
  ).split(" "),
);

// Light English stemming, enough for "claims"/"claim" and "approved"/"approval" style matches.
export function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(ses|xes|zes|ches|shes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

// Words and numbers, lower case. A hyphenated code ("e-117", "hx-4417") is kept whole as well as in
// parts, so a question that names the code finds the row that holds it.
export function tokens(text: string): string[] {
  const clean = text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");
  const out: string[] = [];
  for (const compound of clean.match(/[a-z0-9]+(?:-[a-z0-9]+)+/g) ?? []) out.push(compound);
  for (const word of clean.match(/[a-z0-9]+/g) ?? []) if (!STOP.has(word)) out.push(stem(word));
  return out;
}

// BM25 over the chunks of one document. Returns the chunk indexes with a positive score, best first.
export function keywordRank(chunks: { content: string }[], question: string, k1 = 1.2, b = 0.75): number[] {
  const docs = chunks.map((c) => tokens(c.content));
  const query = [...new Set(tokens(question))];
  const avgLength = docs.reduce((total, d) => total + d.length, 0) / Math.max(docs.length, 1);
  const df = new Map<string, number>();
  for (const doc of docs) for (const term of new Set(doc)) df.set(term, (df.get(term) ?? 0) + 1);

  const scores = docs.map((doc) => {
    const counts = new Map<string, number>();
    for (const term of doc) counts.set(term, (counts.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of query) {
      const tf = counts.get(term) ?? 0;
      if (tf === 0) continue;
      const idf = Math.log(1 + (docs.length - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
      score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avgLength));
    }
    return score;
  });
  return scores
    .map((score, index) => ({ score, index }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((s) => s.index);
}

// Chunk indexes by cosine similarity to the query, best first, with the similarity.
export function vectorRank(chunks: { embedding: number[] }[], query: number[]): { index: number; similarity: number }[] {
  return chunks
    .map((chunk, index) => ({ index, similarity: cosine(chunk.embedding, query) }))
    .sort((a, b) => b.similarity - a.similarity || a.index - b.index);
}

// Reciprocal rank fusion: each list adds 1 / (k + rank) to every item in it (rank starts at 1).
// Items in both lists rise; an item in only one still counts. Ties keep the first list's order.
export function fuse(lists: number[][], k: number): { index: number; score: number }[] {
  const scores = new Map<number, number>();
  const firstSeen = new Map<number, number>();
  for (const list of lists) {
    list.forEach((index, position) => {
      scores.set(index, (scores.get(index) ?? 0) + 1 / (k + position + 1));
      if (!firstSeen.has(index)) firstSeen.set(index, firstSeen.size);
    });
  }
  return [...scores.entries()]
    .map(([index, score]) => ({ index, score }))
    .sort((a, b) => b.score - a.score || firstSeen.get(a.index)! - firstSeen.get(b.index)!);
}

export interface Retrieved {
  // The pages of the chunks that went on to the model, best first (empty when the question is refused).
  pages: number[];
  // The pages of the first `candidates` chunks before any floor, best first (what a re-ranker would see).
  candidatePages: number[];
}

// One strategy for one question, mirroring what ask.ts does with the result:
//  - vector: the top K by cosine, then drop chunks under the floor.
//  - keyword: the top K by BM25, no floor (a diagnostic; there is no similarity to apply it to).
//  - hybrid: the top K of the merged list. Answer only if the best cosine among them reaches the floor
//    (so refusal behaves as today), then keep a chunk if it reaches the floor or came from the
//    keyword leg, because an exact code can be the right chunk even when its cosine is low.
export function retrieve(name: RetrieverName, chunks: EvalChunk[], queryVector: number[], question: string, options: RetrievalOptions): Retrieved {
  const byVector = vectorRank(chunks, queryVector);
  const similarity = new Map(byVector.map((v) => [v.index, v.similarity]));
  const pageOf = (index: number) => chunks[index]!.page;

  if (name === "vector") {
    return {
      pages: byVector.slice(0, options.topK).filter((v) => v.similarity >= options.floor).map((v) => pageOf(v.index)),
      candidatePages: byVector.slice(0, options.candidates).map((v) => pageOf(v.index)),
    };
  }

  const byKeyword = keywordRank(chunks, question);
  if (name === "keyword") {
    return { pages: byKeyword.slice(0, options.topK).map(pageOf), candidatePages: byKeyword.slice(0, options.candidates).map(pageOf) };
  }

  const keywordPool = new Set(byKeyword.slice(0, options.candidates));
  const fused = fuse([byVector.slice(0, options.candidates).map((v) => v.index), byKeyword.slice(0, options.candidates)], options.rrfK);
  const top = fused.slice(0, options.topK);
  const passes = top.some((t) => similarity.get(t.index)! >= options.floor);
  return {
    pages: passes ? top.filter((t) => similarity.get(t.index)! >= options.floor || keywordPool.has(t.index)).map((t) => pageOf(t.index)) : [],
    candidatePages: fused.slice(0, options.candidates).map((t) => pageOf(t.index)),
  };
}

// ---- the report ----

export interface ReportRow {
  retriever: RetrieverName;
  question: EvalQuestion;
  outcome: RetrievalOutcome;
  // Reciprocal rank of the first gold page among the candidates (0 when absent or unanswerable).
  rr: number;
  // A gold page is among the candidates (recall of the first stage).
  inCandidates: boolean;
  // Follow-ups only: the outcome when retrieval is given the stand-alone question instead.
  standaloneOutcome?: RetrievalOutcome;
}

export interface TypeSummary {
  group: string;
  n: number;
  // For answerable groups.
  hit?: number;
  inCandidates?: number;
  mrr?: number;
  wronglyRefused?: number;
  standaloneHit?: number;
  // For unanswerable groups: the share refused (no chunk went on to the model).
  refused?: number;
}

const share = (count: number, total: number) => (total === 0 ? 0 : count / total);

export function rowFor(retriever: RetrieverName, question: EvalQuestion, retrieved: Retrieved, standalone?: Retrieved): ReportRow {
  const gold = question.goldPages;
  return {
    retriever,
    question,
    outcome: retrievalOutcome(question, retrieved.pages),
    rr: reciprocalRank(retrieved.candidatePages, gold),
    inCandidates: retrieved.candidatePages.some((p) => gold.includes(p)),
    ...(standalone ? { standaloneOutcome: retrievalOutcome(question, standalone.pages) } : {}),
  };
}

// One line per question type (answerable ones), then the unanswerable ones split into near-topic and off-topic.
export function summarizeByType(rows: ReportRow[]): TypeSummary[] {
  const out: TypeSummary[] = [];
  const answerableTypes: QuestionType[] = ["lookup", "exact-term", "table-or-number", "multi-page", "follow-up", "injection"];
  for (const type of answerableTypes) {
    const group = rows.filter((r) => r.question.type === type);
    if (group.length === 0) continue;
    out.push({
      group: type,
      n: group.length,
      hit: share(group.filter((r) => r.outcome === "hit").length, group.length),
      inCandidates: share(group.filter((r) => r.inCandidates).length, group.length),
      mrr: group.reduce((total, r) => total + r.rr, 0) / group.length,
      wronglyRefused: share(group.filter((r) => r.outcome === "wrongly_refused").length, group.length),
      ...(type === "follow-up" ? { standaloneHit: share(group.filter((r) => r.standaloneOutcome === "hit").length, group.length) } : {}),
    });
  }
  const answerable = rows.filter((r) => r.question.type !== "unanswerable");
  out.push({
    group: "all answerable",
    n: answerable.length,
    hit: share(answerable.filter((r) => r.outcome === "hit").length, answerable.length),
    inCandidates: share(answerable.filter((r) => r.inCandidates).length, answerable.length),
    mrr: answerable.reduce((total, r) => total + r.rr, 0) / Math.max(answerable.length, 1),
    wronglyRefused: share(answerable.filter((r) => r.outcome === "wrongly_refused").length, answerable.length),
  });
  for (const [group, near] of [["unanswerable, near topic", true], ["unanswerable, off topic", false]] as const) {
    const rowsOf = rows.filter((r) => r.question.type === "unanswerable" && Boolean(r.question.nearTopic) === near);
    if (rowsOf.length > 0) out.push({ group, n: rowsOf.length, refused: share(rowsOf.filter((r) => r.outcome === "correct_refusal").length, rowsOf.length) });
  }
  return out;
}
