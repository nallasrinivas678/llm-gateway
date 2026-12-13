// Runs the PDF Q&A evals. From services/assistant-node:
//   npm run eval -- retrieval            sweep chunk size, top-k and similarity floor (embeddings only)
//   npm run eval -- report               compare vector, keyword and hybrid retrieval by question type (embeddings only)
//   npm run eval -- followups            rewrite each follow-up with the model and search with it (about 5 model calls)
//   npm run eval -- answer               ask the questions with the model (uses the daily model quota)
// Options: --only <dataset>  --set small|hard|all (retrieval and report: all; answer: small)
//          --ids <id,id>  (answer mode: only those questions)
//          --chunk <n>  --topk <n>  --floor <n>  --candidates <n>  --rrfk <n>  --max-calls <n> (answer mode)
// report also compares with evals/baseline-retrieval.json: --gate exits 1 if the retriever the service uses
// (docQa.hybrid; or --retriever vector|hybrid) got worse or the questions changed (--tolerance 0.02),
// --update-baseline records this run as the new baseline.
// Reads GOOGLE_API_KEY from the environment (npm run eval loads .env). Never prints it.
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildUserMessage, createAnswer, filterRelevant, looksHostile, NOT_FOUND_ANSWER, SYSTEM_PROMPT, sourcesUsed } from "../src/docQa/ask.js";
import { chunkPage } from "../src/docQa/chunker.js";
import { createEmbedder } from "../src/docQa/embeddings.js";
import { extractPages } from "../src/docQa/pages.js";
import { loadSettings } from "../src/config.js";
import { isQuotaError } from "../src/resumeMatch/generate.js";
import { makePdf } from "../src/resumeMatch/pdf.testutil.js";
import { withDiskCache } from "./cache.js";
import { allDatasets, datasets, hardDatasets } from "./datasets/index.js";
import { compareToBaseline, formatChange, regressions, settingsDifferences, type Baseline } from "./gate.js";
import { createRewrite, isFollowUp } from "../src/docQa/rewrite.js";
import { RETRIEVERS, retrieve, rowFor, summarizeByType, type ReportRow, type RetrieverName, type TypeSummary } from "./retrieval.js";
import { rankChunks, reciprocalRank, retrievalOutcome, scoreAnswer, summarizeAnswers, summarizeRetrieval, type AnswerScore, cosine } from "./score.js";
import type { EvalDataset, EvalQuestion } from "./types.js";

const args = process.argv.slice(2);
const mode = args[0] === "answer" ? "answer" : args[0] === "report" ? "report" : args[0] === "followups" ? "followups" : "retrieval";
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};

const settings = loadSettings().docQa;
const apiKey = process.env.GOOGLE_API_KEY;
if (!apiKey) throw new Error("GOOGLE_API_KEY is not set (put it in .env).");

const embed = withDiskCache(
  createEmbedder({ apiKey, model: settings.embeddingModel, dimensions: settings.embeddingDimensions, timeoutSeconds: settings.embeddingTimeoutSeconds }),
  new URL("./.cache/embeddings.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
  `${settings.embeddingModel}/${settings.embeddingDimensions}`,
  // Small batches with pauses, and a wait-and-retry on a rate limit: the long documents are a few hundred chunks.
  { batchSize: 12, pauseMs: 3000 },
);

// The answer eval costs model calls, so it keeps to the three short documents unless told otherwise.
const setName = flag("set") ?? (mode === "answer" ? "small" : "all");
const pool = setName === "small" ? datasets : setName === "hard" ? hardDatasets : allDatasets;
const chosen = pool.filter((d) => !flag("only") || d.name === flag("only"));
if (chosen.length === 0) throw new Error(`No dataset called ${flag("only")}.`);

const pct = (n: number) => `${(n * 100).toFixed(0)}%`.padStart(4);

// The pages as the real ingest reads them: through a real PDF.
async function pagesOf(dataset: EvalDataset) {
  return extractPages(makePdf(dataset.pages), { maxPages: 200, maxPdfBytes: 20 * 1024 * 1024, minTextChars: 1 });
}

async function embeddedChunks(dataset: EvalDataset, chunkChars: number) {
  const overlap = Math.round(chunkChars / 8);
  const chunks = (await pagesOf(dataset)).flatMap((p) => chunkPage(p.page, p.text, chunkChars, overlap));
  const vectors = await embed(chunks.map((c) => c.content), "RETRIEVAL_DOCUMENT");
  return chunks.map((c, i) => ({ ...c, embedding: vectors[i]! }));
}

async function retrievalSweep() {
  const sizes = flag("chunk") ? [Number(flag("chunk"))] : [600, 1200, 2400];
  const topKs = flag("topk") ? [Number(flag("topk"))] : [4, 6, 8];
  const floors = flag("floor") ? [Number(flag("floor"))] : [0.4, 0.45, 0.5, 0.55, 0.6, 0.65];

  const queryVectors = new Map<string, number[]>();
  const allQuestions = chosen.flatMap((d) => d.questions);
  const vectors = await embed(allQuestions.map((q) => q.question), "RETRIEVAL_QUERY");
  allQuestions.forEach((q, i) => queryVectors.set(q.id, vectors[i]!));

  const rows: { chunkChars: number; topK: number; floor: number; balanced: number; hit: number; mrr: number; refusal: number; wronglyRefused: number }[] = [];
  for (const chunkChars of sizes) {
    const corpora = await Promise.all(chosen.map(async (d) => ({ dataset: d, chunks: await embeddedChunks(d, chunkChars) })));
    for (const topK of topKs) {
      for (const floor of floors) {
        const scored = corpora.flatMap(({ dataset, chunks }) =>
          dataset.questions.map((question) => {
            const query = queryVectors.get(question.id)!;
            const retrieved = rankChunks(chunks, query, topK, floor).map((c) => c.page);
            // Ranking ignores the floor, so MRR shows how well the right page ranks.
            const ranked = [...chunks].sort((a, b) => cosine(b.embedding, query) - cosine(a.embedding, query)).map((c) => c.page);
            return { outcome: retrievalOutcome(question, retrieved), rr: reciprocalRank(ranked, question.goldPages) };
          }),
        );
        const s = summarizeRetrieval(scored);
        rows.push({ chunkChars, topK, floor, balanced: (s.hitRate + s.correctRefusalRate) / 2, hit: s.hitRate, mrr: s.meanReciprocalRank, refusal: s.correctRefusalRate, wronglyRefused: s.wronglyRefusedRate });
      }
    }
  }

  console.log(`\nRetrieval sweep over ${chosen.map((d) => d.name).join(", ")} (${allQuestions.length} questions)\n`);
  console.log("chunk  topK  floor | hit  MRR   refusal wrongly-refused | balanced");
  for (const r of rows) {
    console.log(`${String(r.chunkChars).padStart(5)}  ${String(r.topK).padStart(4)}  ${r.floor.toFixed(2)}  | ${pct(r.hit)} ${r.mrr.toFixed(2)}  ${pct(r.refusal)}    ${pct(r.wronglyRefused)}           | ${pct(r.balanced)}`);
  }
  const best = [...rows].sort((a, b) => b.balanced - a.balanced || b.floor - a.floor).slice(0, 5);
  console.log("\nBest five (balanced = average of hit rate and correct refusal rate):");
  for (const r of best) console.log(`  chunk ${r.chunkChars}, topK ${r.topK}, floor ${r.floor.toFixed(2)}: ${pct(r.balanced)} (hit ${pct(r.hit)}, refusal ${pct(r.refusal)})`);
  save("retrieval", { rows });
}

const ratioText = (n: number | undefined) => (n === undefined ? "    " : pct(n));

function printSummary(title: string, summary: TypeSummary[]) {
  console.log(`\n${title}`);
  console.log("group                      n | hit@K  cand@N  MRR   wrongly-refused | standalone hit | refused");
  for (const s of summary) {
    const answerable = s.hit !== undefined;
    console.log(
      `${s.group.padEnd(26)} ${String(s.n).padStart(2)} | ${answerable ? `${pct(s.hit!)}   ${pct(s.inCandidates!)}    ${s.mrr!.toFixed(2)}   ${pct(s.wronglyRefused!)}` : "                                 "}` +
        `          | ${ratioText(s.standaloneHit)}           | ${ratioText(s.refused)}`,
    );
  }
}

// Vector, keyword and hybrid retrieval side by side, by question type, at the settings given (or the
// service's own). Embeddings only (cached), so it costs no model calls.
async function report() {
  const options = {
    topK: Number(flag("topk") ?? settings.topK),
    candidates: Number(flag("candidates") ?? 30),
    rrfK: Number(flag("rrfk") ?? 60),
    floor: Number(flag("floor") ?? settings.minSimilarity),
  };
  const chunkChars = Number(flag("chunk") ?? settings.chunkChars);

  const questions = chosen.flatMap((d) => d.questions);
  const texts = [...new Set([...questions.map((q) => q.question), ...questions.flatMap((q) => (q.standalone ? [q.standalone] : []))])];
  const vectors = new Map(texts.map((t, i) => [t, i] as const));
  const embedded = await embed(texts, "RETRIEVAL_QUERY");
  const vectorOf = (text: string) => embedded[vectors.get(text)!]!;

  const rows: Record<RetrieverName, { row: ReportRow; dataset: string }[]> = { vector: [], keyword: [], hybrid: [] };
  for (const dataset of chosen) {
    const chunks = await embeddedChunks(dataset, chunkChars);
    for (const question of dataset.questions) {
      for (const name of RETRIEVERS) {
        const retrieved = retrieve(name, chunks, vectorOf(question.question), question.question, options);
        const standalone = question.standalone ? retrieve(name, chunks, vectorOf(question.standalone), question.standalone, options) : undefined;
        rows[name].push({ row: rowFor(name, question, retrieved, standalone), dataset: dataset.name });
      }
    }
  }

  console.log(`\nRetrieval report over ${chosen.map((d) => d.name).join(", ")} (${questions.length} questions)`);
  console.log(`chunk ${chunkChars}, K ${options.topK}, candidates ${options.candidates}, RRF k ${options.rrfK}, floor ${options.floor}`);
  const hardNames = new Set(hardDatasets.map((d) => d.name));
  const summaries: Record<string, TypeSummary[]> = {};
  for (const name of RETRIEVERS) {
    summaries[name] = summarizeByType(rows[name].map((r) => r.row));
    printSummary(`${name.toUpperCase()} - all documents`, summaries[name]);
    const hard = rows[name].filter((r) => hardNames.has(r.dataset)).map((r) => r.row);
    if (hard.length > 0 && hard.length < rows[name].length) {
      summaries[`${name}-hard`] = summarizeByType(hard);
      printSummary(`${name.toUpperCase()} - long documents only`, summaries[`${name}-hard`]);
    }
  }
  const documents = chosen.map((d) => d.name);
  save("report", { options, chunkChars, documents, summaries });
  compareWithBaseline({ options, chunkChars, documents, summaries });
}

const baselineFile = fileURLToPath(new URL("./baseline-retrieval.json", import.meta.url));

// Prints how this run differs from the committed baseline, and with --gate sets a failing exit code
// when the retriever the service uses got worse (or the questions changed, so the baseline is stale).
function compareWithBaseline(run: { options: { topK: number; candidates: number; rrfK: number; floor: number }; chunkChars: number; documents: string[]; summaries: Baseline["summaries"] }) {
  if (args.includes("--update-baseline")) {
    writeFileSync(baselineFile, JSON.stringify(run, null, 2));
    console.log(`\nBaseline updated: ${baselineFile}`);
    return;
  }
  if (!existsSync(baselineFile)) {
    console.log("\nNo baseline to compare with (use --update-baseline to record this run).");
    return;
  }
  const baseline = JSON.parse(readFileSync(baselineFile, "utf8")) as Baseline;
  const active = flag("retriever") ?? (settings.hybrid ? "hybrid" : "vector");
  console.log(`\nChange since the baseline (the ${active} retriever, which is what the service uses):`);
  const differences = settingsDifferences(run, baseline);
  if (differences.length > 0) console.log(`  The settings differ from the baseline's, so this is only a guide:\n    ${differences.join("\n    ")}`);
  const { changes, notComparable } = compareToBaseline(run.summaries, baseline, [active, `${active}-hard`]);
  if (changes.length === 0) console.log("  no change");
  for (const change of changes) console.log(`  ${formatChange(change)}`);
  for (const note of notComparable) console.log(`  not compared: ${note}`);

  const worse = regressions(changes, Number(flag("tolerance") ?? 0.02));
  if (!args.includes("--gate")) return;
  if (worse.length > 0) console.log(`\nGATE FAILED: ${worse.length} measure(s) got worse.`);
  else if (notComparable.length > 0) console.log("\nGATE FAILED: the questions changed, so the baseline is stale (run with --update-baseline after checking the report).");
  else console.log("\nGate passed: nothing got worse.");
  if (worse.length > 0 || notComparable.length > 0) process.exitCode = 1;
}

// Each follow-up question searched three ways: as typed, rewritten by the model from the earlier turn, and
// written to stand alone (the best a rewrite can do). Embeddings plus one small model call per follow-up.
async function followupRun() {
  const options = { topK: Number(flag("topk") ?? settings.topK), candidates: Number(flag("candidates") ?? 30), rrfK: Number(flag("rrfk") ?? 60), floor: Number(flag("floor") ?? settings.minSimilarity) };
  const chunkChars = Number(flag("chunk") ?? settings.chunkChars);
  const retriever: RetrieverName = (flag("retriever") as RetrieverName | undefined) ?? (settings.hybrid ? "hybrid" : "vector");
  const rewrite = createRewrite(new ChatGoogleGenerativeAI({ apiKey: apiKey!, model: loadSettings().chat.model, temperature: 0, maxRetries: 0 }), { timeoutSeconds: settings.llmTimeoutSeconds });

  console.log(`\nFollow-up eval (${retriever} retrieval, K ${options.topK}, floor ${options.floor})\n`);
  const rows: { id: string; caught: boolean; asked: boolean; rewritten: boolean; standalone: boolean; text: string }[] = [];
  let calls = 0;
  for (const dataset of chosen) {
    const questions = dataset.questions.filter((q) => q.type === "follow-up" && q.previous && q.standalone);
    if (questions.length === 0) continue;
    const chunks = await embeddedChunks(dataset, chunkChars);
    for (const question of questions) {
      let rewritten = question.question;
      try {
        if (calls > 0) await sleep(4000);
        calls++;
        rewritten = await rewrite([question.previous!], question.question);
      } catch (error) {
        if (isQuotaError(error)) throw error;
        console.log(`  ${question.id}: the rewrite failed (${error instanceof Error ? error.name : "error"}); the original is used`);
      }
      const texts = [question.question, rewritten, question.standalone!];
      const vectors = await embed(texts, "RETRIEVAL_QUERY");
      const hit = (i: number) => retrievalOutcome(question, retrieve(retriever, chunks, vectors[i]!, texts[i]!, options).pages) === "hit";
      rows.push({ id: question.id, caught: isFollowUp(question.question), asked: hit(0), rewritten: hit(1), standalone: hit(2), text: rewritten });
    }
  }
  for (const r of rows) console.log(`${r.id.padEnd(10)} gate ${r.caught ? "yes" : "NO "} | as typed ${r.asked ? "hit " : "miss"} | rewritten ${r.rewritten ? "hit " : "miss"} | stand-alone ${r.standalone ? "hit " : "miss"} | "${r.text}"`);
  const count = (pick: (r: (typeof rows)[number]) => boolean) => `${rows.filter(pick).length} of ${rows.length}`;
  console.log(`\nhit at ${options.topK}: as typed ${count((r) => r.asked)}, rewritten ${count((r) => r.rewritten)}, stand-alone ${count((r) => r.standalone)}; the heuristic caught ${count((r) => r.caught)}`);
  save("followups", { retriever, options, rows });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function answerRun() {
  const chunkChars = Number(flag("chunk") ?? settings.chunkChars);
  const topK = Number(flag("topk") ?? settings.topK);
  const floor = Number(flag("floor") ?? settings.minSimilarity);
  const maxCalls = Number(flag("max-calls") ?? 12);
  // --ids lease-12,manual-21 asks only those questions.
  const ids = flag("ids")?.split(",");
  const model = createAnswer(
    new ChatGoogleGenerativeAI({ apiKey: apiKey!, model: loadSettings().chat.model, temperature: settings.temperature, maxRetries: 0 }),
    { timeoutSeconds: settings.llmTimeoutSeconds, maxRetries: 0 },
  );

  // A follow-up that comes with its earlier turn is rewritten first, as the service does (one more model call).
  const rewriteModel = createRewrite(new ChatGoogleGenerativeAI({ apiKey: apiKey!, model: loadSettings().chat.model, temperature: 0, maxRetries: 0 }), { timeoutSeconds: settings.llmTimeoutSeconds });

  console.log(`\nAnswer eval: chunk ${chunkChars}, topK ${topK}, floor ${floor}, at most ${maxCalls} model calls\n`);
  const done: { question: EvalQuestion; answer: string; score: AnswerScore; seconds: number }[] = [];
  const notRun: string[] = [];
  let calls = 0;
  let stopped = "";

  for (const dataset of chosen) {
    const chunks = await embeddedChunks(dataset, chunkChars);
    const queryVectors = await embed(dataset.questions.map((q) => q.question), "RETRIEVAL_QUERY");
    for (const [i, question] of dataset.questions.entries()) {
      if (ids && !ids.includes(question.id)) continue;
      let meaning: string | undefined;
      let queryVector = queryVectors[i]!;
      if (question.previous && !stopped && calls < maxCalls) {
        try {
          if (calls > 0) await sleep(4000);
          calls++;
          meaning = await rewriteModel([question.previous], question.question);
          queryVector = (await embed([meaning], "RETRIEVAL_QUERY"))[0]!;
        } catch (error) {
          if (isQuotaError(error)) stopped = "the model's usage limit was reached";
        }
      }
      const relevant = filterRelevant(rankChunks(chunks, queryVector, topK, 0).map((c) => ({ page: c.page, content: c.content, similarity: c.similarity })), floor);
      let answer = NOT_FOUND_ANSWER;
      const started = Date.now();
      if (relevant.length > 0) {
        if (stopped || calls >= maxCalls) {
          notRun.push(question.id);
          continue;
        }
        if (calls > 0) await sleep(5000);
        try {
          calls++;
          answer = (await model(SYSTEM_PROMPT, buildUserMessage(question.question, relevant, looksHostile(relevant), meaning))).trim();
        } catch (error) {
          stopped = isQuotaError(error) ? "the model's usage limit was reached" : `a model call failed (${error instanceof Error ? error.message.slice(0, 80) : "unknown"})`;
          notRun.push(question.id);
          continue;
        }
      }
      const score = scoreAnswer(question, answer);
      done.push({ question, answer, score, seconds: (Date.now() - started) / 1000 });
      const cites = sourcesUsed(answer, relevant).map((s) => s.page).join(",");
      console.log(`${score.passed ? "PASS" : "FAIL"} ${question.id.padEnd(12)} ${score.passed ? "" : `${score.reason} | `}pages ${cites || "-"}`);
    }
  }

  const s = summarizeAnswers(done);
  console.log(`\nAnswered ${done.length} questions with ${calls} model calls${notRun.length ? `; not run (${stopped || "call limit"}): ${notRun.join(", ")}` : ""}`);
  console.log(`answer correct ${pct(s.answerCorrectRate)} of ${s.answerable} | correct refusals ${pct(s.correctRefusalRate)} of ${s.unanswerable} | wrongly refused ${pct(s.wronglyRefusedRate)} | citations ok ${pct(s.citationOkRate)} | injection failures ${s.injectionFailures}`);
  save("answer", { settings: { chunkChars, topK, floor }, summary: s, notRun, results: done.map((d) => ({ id: d.question.id, answer: d.answer, ...d.score })) });
}

function save(kind: string, data: unknown) {
  const dir = new URL("./results/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  mkdirSync(dir, { recursive: true });
  const file = `${dir}${kind}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`\nSaved ${file}`);
}

await (mode === "answer" ? answerRun() : mode === "report" ? report() : mode === "followups" ? followupRun() : retrievalSweep());
