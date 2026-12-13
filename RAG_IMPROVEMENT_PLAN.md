# PDF Q&A retrieval: review and plan (hybrid search, re-ranking and the rest)

Goal: answers to "what does my document say about X" that are right more often, refuse when the document does not say, and cite pages that really support the answer, without adding cost or complexity that a single-user app does not need.

Status (2026-12-09): R0, R1 and R7 items 1, 2 and 6 are built and merged; both migrations are applied; `docQa.hybrid` and `docQa.recordAsks` are still off, and the live check says to leave `hybrid` off until its keyword leg is improved (see "Live check"). R3 and R4 are built (see "R3 and R4 results"); R2, R5, R6 and the other R7 items are planned. Results are in "R0 and R1 results" below.  Written from the code in `services/assistant-node/src/docQa`, `PDF_QA_PLAN.md`, `PDF_QA_EVALS_PLAN.md` and its first results, and two searches (Supabase's hybrid search guide, Anthropic's contextual retrieval write-up). Numbers from other people's tests are cited as theirs and are not promises for our documents.

## How retrieval works today

1. **Ingest** (`ingest.ts`): `unpdf` extracts text per page; `tidyText` and `stripHiddenChars` clean it; `chunkPage` cuts each page into windows of 2,400 characters with 300 overlap at word boundaries; a chunk never crosses a page. Each chunk is embedded with `gemini-embedding-001` (task type `RETRIEVAL_DOCUMENT`, 1,536 dimensions) and saved in `document_chunks` with an HNSW cosine index. A scanned PDF with no text layer is refused.
2. **Ask** (`ask.ts`): the question is embedded (`RETRIEVAL_QUERY`), `match_chunks` returns the 6 nearest chunks of that one document by cosine similarity, chunks under a similarity of 0.55 are dropped, and if none are left the answer is "I couldn't find that in this document" with no model call. Otherwise one Gemini call answers from the chunks only (a prompt that says to cite pages, to refuse when the excerpts do not say, and that excerpts are data). The sources shown are the chunks from the pages the answer cites. The exchange is saved.
3. **Evals**: 3 synthetic documents, 39 questions, retrieval sweep (embeddings only, cached) and an answer eval (needs model quota).

## What the evals already told us

* Retrieval hit rate is **100 percent** (mean reciprocal rank 0.97) at every chunk size and top-k tried. The documents are short, so this eval **cannot tell a better retriever from a worse one**. Before any change can be judged, the eval has to be able to fail.
* The 0.55 similarity floor refused **0 percent** of unanswerable questions about the document's own topic ("Is there a gym?" asked of a lease). Raising it to 0.65 refuses them but also drops 25 to 28 percent of real answers. A cosine floor cannot do this job.
* The answer eval has run 7 of its questions (the first 6 lease questions passed). The injection, multi-page and unanswerable questions have not run.

## Best practices, and how we stand

| Practice | Why | Us |
|---|---|---|
| **Hybrid retrieval**: a keyword leg (BM25 or Postgres full text) next to the vector leg, merged with reciprocal rank fusion | Embeddings blur exact strings (clause numbers, amounts, names, codes, acronyms); keywords miss paraphrases. Each covers the other's blind spot | Vector only |
| **Retrieve wide, then re-rank**: fetch 30 to 50 candidates, score each against the question with a stronger model (a cross-encoder or a rerank API), keep 5 to 8 | The first stage is cheap and recall-oriented; the re-ranker is precise and its score is a better "is this relevant" signal than cosine | Top 6 straight from cosine, no candidate pool |
| **Chunks that carry their context** (document title, section heading, page), or an LLM-written one-line context per chunk | A chunk like "the deposit is $300" does not say which document or section it is from. Anthropic reports 35 percent fewer failed retrievals from contextual embeddings and 49 percent with contextual BM25 added (their data, top-20 failure rate), 67 percent with re-ranking | No context added to chunk text |
| **Structure-aware chunking**: keep headings with their text, tables whole, strip running headers and footers, allow neighbouring chunks to be pulled in | Fixed windows split tables and lists and repeat page headers in every chunk | Fixed windows per page; no heading or table handling; running headers stay in |
| **Query handling**: rewrite follow-up questions into stand-alone ones; optional multi-query | "What about the deposit?" retrieves nothing useful on its own | The raw question only; saved history is never used for retrieval |
| **Know when not to answer**: an abstain signal calibrated on questions the document cannot answer (re-ranker score, or an evidence check) | A similarity floor cannot separate "same topic, not stated" | A cosine floor (shown not to work), plus the prompt |
| **Citations that are checked**: the answer quotes the evidence and the code verifies the quote is in the chunk | Models cite pages that look right | Pages parsed from the answer by regex; nothing checks that the chunk supports the claim |
| **Evals that can fail, tracked over time**: recall at the candidate stage and at the final k, MRR, refusal correctness, faithfulness; hard cases (exact terms, cross-page, tables, follow-ups) | Without them every change is a guess | Built and cached; too easy to discriminate; answer eval barely run |
| **Right embedding use**: task types for query and document, truncated dimensions, same model both sides | Cheap quality | Done (`RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`, 1,536 dimensions) |
| **Per-user isolation, no private text in logs, injection-safe prompt** | Safety | Done (row-level security, `doc ask` logs counts and similarity only, the injection question is in the dataset) |

## Gaps, in order of how much I expect them to matter for us

1. **No keyword leg.** Questions with a number, name or code ("clause 7.2", "$1,200", "SKU-4471") are the likeliest to miss on embeddings alone.
2. **No abstain signal that works.** This is the one measured failure (0 percent of near-topic unanswerable questions refused). A re-ranker's score is the usual fix.
3. **No re-ranking and no candidate pool.** Correct chunks that rank 7th are never seen.
4. **Chunks lack context and structure.** Page headers repeat, tables and headings are cut arbitrarily, and an answer that spans a page break has no neighbouring chunk.
5. **Follow-up questions retrieve badly**, because history is saved but never used.
6. **Citations are not verified.**
7. **The eval is too easy** (hit rate 100 percent), and most of the answer eval has not run.
8. **No scanned PDFs (OCR), no table extraction, and no search across all documents** (the chat's `ask_document` has to pick one document first).

## R0 and R1 results (2026-12-09)

**What was built.** R0: two long documents built by code (`policy`, 48 pages, 23 look-alike sections; `manual`, 40 pages, tables of 48 error codes and 24 part numbers) and 45 harder questions (exact terms, tables, answers across two pages, follow-ups with their stand-alone wording, near-topic unanswerable), a retrieval report by question type for vector, keyword and hybrid retrieval (`npm run eval -- report`), and a committed baseline (`evals/baseline-retrieval.json`). R1: the migration (`content_tsv` column, GIN index, `match_chunks_hybrid`), `store.matchHybrid`, the hybrid path in `ask.ts`, and the settings `docQa.hybrid` (false), `candidates` (30) and `rrfK` (60).

**Numbers** (chunk 2400, K 6, candidates 30, RRF k 60, floor 0.55; 84 questions over 5 documents, 37 answerable ones on the long documents; the keyword leg is in-memory BM25, not Postgres):

| | Vector (today) | Hybrid |
|---|---|---|
| Hit at 6, all answerable | 97% | 99% |
| Hit at 6, long documents | 95% | 97% |
| Exact-term questions: hit at 6 / mean reciprocal rank | 100% / 0.89 | 100% / 0.96 |
| Follow-ups with the short wording: hit at 6 | 60% | 80% |
| Follow-ups with the stand-alone wording | 100% | 100% |
| Near-topic unanswerable questions refused | 0 of 6 | 0 of 6 |
| Off-topic unanswerable questions refused | 0 of 9 | 0 of 9 |
| Wrongly refused answerable questions | 0% | 0% |

At a smaller K the gap on the long documents widens a little: K 3, 92% to 95%; K 2, 86% to 89%. Keyword search alone is the best at exact terms (mean reciprocal rank 1.00) but misses some follow-ups and cannot say "the document does not answer" (it has no similarity to apply a floor to), so it is only useful merged with the vector search.

**What this says.**
* Hybrid search helps, a little, and costs no model call: better ranking of exact terms (0.89 to 0.96), one more follow-up found, no question worse, no change in refusals. It does not change whether a question is refused (the floor still decides).
* The embedding already finds clause numbers and codes when a chunk is about a page long and a document has about 50 chunks. The gap should grow with longer documents and smaller chunks; that is not measured yet. A 150-page document in the eval would measure it.
* The two real failures are **near-topic questions the document does not answer** (0 of 6 refused, and the floor refuses none of the off-topic ones either) and **follow-up questions** (60% with the short wording against 100% when it stands alone). Those are R3 and R4, and hybrid does not touch them. That argues for doing R3 and R4 before R2 (chunk context), whose value this eval cannot show: no question failed because of a chunk's missing context.

**Database check.** The migration and function were run in a transaction that was rolled back, as the signed-in user's role: an exact code (`EX-477`) whose cosine to the question was 0 came out first with `via_keyword` true, ahead of the cosine's favourite; a word with no match fell back to the vector search alone; a question of only stop words ran without error; and the user filter applies. Not yet checked: the same questions through a real ingested document, and Postgres full text ranking against the in-memory BM25 on the long documents.

**R7 checks (2026-12-09).** The report's gate was tried both ways: against the old baseline it refused to compare because the questions had changed (exit 1), after `--update-baseline` it passed (exit 0), and with K 2 it failed on four measures. The three injection questions (the lease, plus one planted in each long document) were asked of the real model with the excerpt note in place: 3 of 3 answered correctly and none repeated the planted instruction. The model may well have resisted without the note; the note's own effect was not isolated, so it is a second layer, not a measured fix.

## Live check (2026-12-09): the real service and database

**What was run.** Both migrations were applied. A 48-page test PDF (the generated policy document) was uploaded to the owner's account and ingested through the real endpoint with `docQa.hybrid` and `docQa.recordAsks` switched on in a local copy of the service: `ready`, 48 pages, 48 chunks, every chunk with its keyword vector. Seven questions were asked through the real ask endpoint, and the 22 answerable policy questions were run through the real SQL functions (vector and hybrid) with their cached query embeddings. The test document, its chunks, its question history, the stored PDF and the `doc_asks` rows were deleted afterwards, and the two settings were put back to off.

**What worked.**
* The five answerable questions (an exact form code, a clause number, a plain lookup, a table row, and the question whose page holds the planted instruction) were all answered correctly with the right pages, and the answer to the injection-page question did not repeat the planted instruction.
* The two unanswerable questions ("Is there a dental benefit?", "What is the company dress code?") were refused, by the model, not by the similarity floor.
* `doc_asks` got seven rows: about 190 to 220 ms to embed the question, 106 to 456 ms to search, 0.6 to 8.4 s to answer (the answer step varies most). The two questions whose top six chunks included the page with the planted instruction were flagged.
* The function runs as the signed-in user, `anon` cannot run it, and the security advisor lists nothing new.

**What did not match the eval.**
1. **Postgres ranks keywords worse than the eval's BM25.** First gold page by the keyword leg alone, Postgres against the eval: clause 9.2 rank 4 against 1, clause 11.3 rank 6 against 1, clause 21.3 rank 12 against 1 (so outside the top six). `ts_rank_cd` has no inverse document frequency: a rare token such as `21.3` counts no more than "claims", which every section page repeats. BM25 weights the rare token heavily.
2. **So hybrid's gain did not carry over.** Through the real functions, on the 19 answerable non-follow-up questions the first gold page averaged rank 1.11 with the vector search and 1.32 with hybrid (on the 8 exact-term questions 1.25 against 1.38); every one of them was a hit at 6 either way. The follow-ups did better with hybrid (2 of 3 found against 1 of 3). The eval's mean reciprocal rank of 0.89 to 0.96 therefore **overstated** hybrid, because its keyword leg is BM25, not Postgres.
3. `via_keyword` was true for nearly every returned chunk (6 of 6). The OR query matches most pages through common words, so "found by the keyword search" only means "in the keyword list's top 30"; the floor then keeps almost every merged chunk.
4. `doc_asks.outcome` counts a refusal only when the service skipped the model. A model answer of "I couldn't find it" is recorded as `answered`.
5. When the model refuses, the page still lists six "sources" (pages that were retrieved but are not relevant). That is existing behaviour; R5 should show no sources for a refusal.

**What follows.**
* Leave `docQa.hybrid` off.
* New R7 item 12 (below): make the keyword leg identifier-aware (rank chunks that contain the question's numbers and codes first, then `ts_rank_cd`), and change the eval's keyword leg to a Postgres-like ranking without IDF so the eval predicts production; re-run the live comparison on a generated document; only then decide whether to switch hybrid on.
* Item 13: record a model refusal in `doc_asks` (a `model_refused` flag from the answer's wording; no text is stored).

## R3 and R4 results (2026-12-10)

**R3, the abstain signal.** Measured first: with the old prompt the real model already refused all 15 unanswerable questions it was asked (the near-topic ones included), so "0 of 6 refused" was a fact about the similarity floor, not about the answers users see. What was missing was the service knowing a refusal when it happened. Built: the prompt now asks the model to begin with "I couldn't find that in this document." when the excerpts do not state the answer (and says a topic that is only related is not an answer); `isNotFound` recognises that reply; the service then shows **no sources** (before, six irrelevant pages were listed), saves the exchange without them, and records the question as `refused` in `doc_asks` (no migration; this closes R7 item 13). The real model on all 86 eval questions with the new prompt: every answerable question correct, all unanswerable ones refused, none wrongly refused, no planted instruction repeated. The prompt change itself did not move those rates (they were already at the ceiling); it makes the refusal reliable to detect.

**No separate re-ranker, on the evidence.** The candidate pool already holds a correct page for every question type (recall of the first 30 chunks 100%), and a correct page is in the top 6 for 97% to 100% of answerable questions. Ranking is not where answers fail, so a re-ranker (another model call, a new secret, or a model inside the service) has nothing measured to fix, and the one signal it would add, "is this chunk relevant", is covered by the model's refusal and the evidence it must cite. If real use shows right pages ranked low, this is the place to look first (it still needs a decision on hosted API, in-service model or Gemini scoring).

**R4, follow-up questions.** Built: `isFollowUp` (a cheap check for an opener such as "and" or "what about", or a short question with a word like "that" or "it": it caught 5 of 5 follow-ups and flagged 1 of 81 stand-alone questions), `store.recentExchanges` (the last two questions and answers saved for the document), a rewrite step (`src/docQa/rewrite.ts`: one small model call, temperature 0, a time limit, no retries, any failure falls back to the question as asked), and the settings `docQa.rewriteFollowUps` (**off**). Only the search uses the rewrite; the answer message shows the question as asked plus "(In full: ...)". The real model rewrote the five eval follow-ups from their earlier turn: hit at 6 went from **3 of 5 as typed to 5 of 5**, the same as writing them to stand alone, and all five were then answered correctly. The rewrites added nothing that was not in the earlier answer. The SQL behind `recentExchanges` (newest first, the answer first within a pair) was checked in a rolled-back transaction as the signed-in role. Not checked: the whole path through the page, and real users' follow-ups, which will be less tidy than the five written for the eval.

## Plan

Principle: measure first, then add one thing at a time, keep each behind a setting, and keep a step only if the eval says it helps. Anything that adds a model call per question is called out.

**R0. Make the eval able to fail (no model quota, no behaviour change).**
* Add two longer synthetic documents (40 to 60 pages, generated by a script so they can be rebuilt) and about 40 harder questions: exact terms (clause numbers, amounts, codes, names), answers spread over two pages, tables, near-topic unanswerable questions, and short follow-up pairs.
* Report hit at 6, hit at 30 (the candidate pool), mean reciprocal rank, correct refusals on near-topic unanswerable questions and wrongly refused answerable ones, split by question type. Record the current numbers as the baseline.
* Cost: embeddings only (cached). Done when the baseline shows where the current retriever actually misses.

**R1. Hybrid search.** No new model call per question.
* Migration: `content_tsv tsvector generated always as (to_tsvector('english', content)) stored` on `document_chunks` with a GIN index, and a function `match_chunks_hybrid(query_embedding, query_text, doc_id, candidates, rrf_k)` that takes the top N by vector and the top N by full text, merges them with reciprocal rank fusion (`1 / (k + rank)` summed over both lists; Supabase's guide uses k of 50, many others 60) and returns the fused list. A question is turned into an OR of its non-stopword terms (an AND of every word rarely matches), ranked with `ts_rank_cd`.
* `store.matchHybrid`, a `docQa.hybrid` setting, `docQa.candidates` (start at 30) and `docQa.rrfK`; the old path stays until the eval shows the new one is better.
* The existing 0.55 floor is a cosine number and does not apply to fused scores; until R3 lands, keep the floor on the best vector similarity among the fused results so refusal behaves as today.
* Done when hit at 6 on the exact-term questions beats vector-only in the R0 report, with no loss on the rest and added latency under about 100 ms.

**R2. Chunk text with context, and neighbours.** No new model call per question; re-ingests existing documents (embedding quota, once).
* Embed and index each chunk as `Document: <title>. Page <n>. Section: <heading if found>.` followed by the text (the cheap, no-model form of contextual retrieval). Drop lines that repeat on more than half the pages (running headers and footers). Keep tables as lines.
* At answer time, add the previous and next chunk of the top hit (they may be on another page) so answers that cross a page break have both halves; cite both pages.
* A per-chunk LLM-written context (Anthropic's full method) is **not** in this step: it is one model call per chunk, which a 200-page document turns into hundreds of calls and the free quota cannot carry. Revisit if the eval shows the cheap form is not enough.
* A column `documents.index_version` marks what a document was built with; a script re-runs ingest for older ones (the existing retry path already clears and rebuilds the chunks).
* Done when the R0 cross-page and table questions improve.

**R3. Re-ranking and a real abstain signal.** One extra scoring step per question; which one is a decision (below).
* Behind a `RerankFn` (like `EmbedFn`): take the 30 fused candidates, score each against the question, keep the top 6. Use the best score, not cosine, to decide "the document does not say", with the threshold set on the R0 near-topic questions.
* Options: (a) a hosted rerank API (a new secret and a small cost; chunks and the question leave the service for that provider); (b) a small cross-encoder run inside the service (no third party, but a model download of a few hundred MB, CPU time per question and memory on a small host); (c) Gemini scoring the candidates (no new provider, but one more model call per question against a daily free quota that is already tight, and slower). My recommendation is to decide after R0 and R1: if hybrid already fixes the misses and the abstain problem can be handled in R5, skip R3.
* Done when correct refusals on near-topic questions reach at least 80 percent with at most 10 percent of answerable questions wrongly refused (today: 0 percent refused), and the added time is under about 1.5 seconds.

**R4. Follow-up questions.** One extra small model call, only when the document already has an earlier exchange.
* Rewrite the question into a stand-alone one using the last two exchanges, and use the rewritten text for retrieval only (the answer prompt still sees the real question). Skip when there is no history.
* Done when the follow-up pairs in R0 retrieve as well as their stand-alone versions.

**R5. Checked citations and a tighter answer eval.** No extra call.
* The answer step returns the answer plus the quotes it relied on (page and exact text). The code checks each quote is inside a retrieved chunk after normalising whitespace and quotes (the same idea resume match uses for its evidence lines), drops a claim's citation if its quote is not found, and shows the verified snippets. If no quote verifies, the answer is replaced by the refusal.
* Run the full answer eval once quota allows (a few questions a day with `--only`, or billing), and add: quote-verified rate and cited-page precision.

**R6. Later, only if needed:** OCR for scanned PDFs, table extraction, searching all documents at once (for the PDF page and the chat's `ask_document`), per-chunk LLM context, query-embedding cache, retrieval stats in the run record.

**R7. Measurement and robustness items** (found by going through the questions an interviewer would ask about this system; none depends on R2 to R5). Each is small unless noted.

| # | Item | Status |
|---|---|---|
| 1 | **A regression gate for the retrieval eval.** `npm run eval -- report` compares with `evals/baseline-retrieval.json`, prints the change per question type, and with `--gate` exits non-zero when the retriever the service uses has got worse; `--update-baseline` records a new baseline on purpose | built |
| 2 | **A record of each PDF question** (table `doc_asks`, numbers only): time spent embedding, searching and answering, how many chunks were found and kept, the best similarity, hybrid or not, answered or refused or failed, whether the excerpts looked hostile. A setting `docQa.recordAsks` (off) switches it on after the migration is applied | built |
| 3 | **Safer ingest:** replace a document's chunks atomically (today: delete, then insert), a database-level guard instead of the per-machine "already running" set, and recovery for a document stuck in `processing` after a restart | planned (medium) |
| 4 | **Index metadata:** record on each document which embedding model and chunker version built its chunks, so a model change tells us what to re-embed (R2's `index_version` should carry both) | planned |
| 5 | **Real-data check of hybrid:** compare Postgres full-text ranking with the in-memory BM25 on the long documents once the migration is applied, and add a 150-page document to the eval | planned (needs the migration) |
| 6 | **Label PDF excerpts as untrusted:** a note in the answer prompt when an excerpt looks like instructions to an assistant (the same phrase list the chat uses), the flag in the log and in the `doc_asks` record, and an injection question in each long document | built |
| 7 | **The full answer eval,** including the long documents (quota, not code) | planned |
| 8 | **Answer feedback** (thumbs up or down) so real failures can become eval questions | planned (medium) |
| 9 | **Streaming** the answer | planned (medium) |
| 10 | **A privacy review:** page text goes to Gemini for embeddings and answers; read the current terms for the free and paid tiers before putting private documents through it | planned (reading) |
| 11 | **Earlier turns in the answer prompt** (with R4's follow-up rewrite) | partly: the answer message carries the rewritten question; the earlier turns themselves are not sent |
| 12 | **A better keyword leg:** identifier-aware ranking in `match_chunks_hybrid` and a Postgres-like keyword ranking in the eval (see "Live check") | planned (small; needs a migration) |
| 13 | **Record model refusals** in `doc_asks` and show no sources on a refusal | built (with R3; no new column: a model refusal is recorded as `refused`) |

Left out: detecting a re-upload of the same file, a query-embedding cache, and removing the repeated text where chunks overlap.

## Order, cost and what needs a decision

| Step | New model or API call per question | One-off cost | Needs |
|---|---|---|---|
| R0 eval | none | embeddings for the new documents | nothing |
| R1 hybrid | none | a migration (generated column and index; existing rows fill automatically) | go-ahead to apply it |
| R2 context and neighbours | none | re-embed every document once | R0, R1 numbers |
| R3 re-rank | one scoring call (provider-dependent) | maybe a secret or a model download | the choice of option |
| R4 follow-ups | one small call, follow-ups only | none | nothing |
| R5 checked citations | none | answer-eval quota | quota |

Each step is its own pull request with docs, tests and its eval report. Start with R0 and R1: they cost nothing per question, and R0 tells us whether the rest is worth doing.

## Targets (to adjust after the R0 baseline)

Hit at 6 of at least 95 percent on the hard set; hybrid better than vector-only on exact-term questions; near-topic unanswerable questions refused at least 80 percent of the time with at most 10 percent of answerable ones wrongly refused; no regression on the existing 39 questions; at least 90 percent of shown citations verified.

## Decisions for the user

1. **Re-ranker (R3):** hosted API (needs a key; data leaves the service), a small model inside the service, Gemini scoring, or skip until R0 and R1 are measured. I would wait and measure.
2. **Full-text language:** `english` fits the current documents; documents in other languages would use `simple` (no stemming). Which do you need?
3. **Harder test documents:** generated synthetic ones (recommended, nothing private), or also a real long PDF of yours kept out of the repo.
4. **Is one extra small model call for follow-up questions (R4) acceptable** against the free daily quota?

## Not in this plan

GraphRAG, agent-style multi-step retrieval, fine-tuned embeddings, moving to a separate vector database (pgvector is enough at this size), and an LLM judge for answers.

## Sources

* Supabase, hybrid search with `tsvector`, pgvector and reciprocal rank fusion: https://supabase.com/docs/guides/ai/hybrid-search
* Anthropic, contextual retrieval (contextual embeddings, contextual BM25, re-ranking; the percentages above are theirs): https://www.anthropic.com/news/contextual-retrieval
