import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createSupabaseDocStore } from "./store.js";

interface Call {
  table: string;
  op: "select" | "update" | "insert" | "delete";
  payload?: unknown;
  filters: Record<string, unknown>;
  orders?: [string, boolean][];
  limit?: number;
}

type Answer = { data: unknown; error: { code: string } | null };

// A stand-in for the supabase-js query builder, storage and rpc: records each call, answers from `respond`.
function fakeSupabase(respond: (call: Call) => Answer, extra: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const client = {
    from(table: string) {
      const call: Call = { table, op: "select", filters: {} };
      calls.push(call);
      const run = () => Promise.resolve(respond(call));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain: any = {
        select: () => chain,
        update: (payload: unknown) => ((call.op = "update"), (call.payload = payload), chain),
        insert: (payload: unknown) => ((call.op = "insert"), (call.payload = payload), chain),
        delete: () => ((call.op = "delete"), chain),
        eq: (key: string, value: unknown) => ((call.filters[key] = value), chain),
        order: (key: string, options: { ascending: boolean }) => ((call.orders = [...(call.orders ?? []), [key, options.ascending]]), chain),
        limit: (n: number) => ((call.limit = n), chain),
        maybeSingle: run,
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => run().then(resolve, reject),
      };
      return chain;
    },
    ...extra,
  };
  return { client: client as unknown as SupabaseClient, calls };
}

const ok = (data: unknown = null): Answer => ({ data, error: null });
const bad: Answer = { data: null, error: { code: "42501" } };

describe("Supabase doc store", () => {
  it("begin marks the document processing and returns its path, or null when it is not the caller's", async () => {
    const found = fakeSupabase(() => ok({ storage_path: "u1/d1.pdf" }));
    expect(await createSupabaseDocStore(found.client, "u1").begin("d1")).toBe("u1/d1.pdf");
    expect(found.calls[0]).toMatchObject({ table: "documents", op: "update", payload: { status: "processing", error: null }, filters: { id: "d1" } });

    expect(await createSupabaseDocStore(fakeSupabase(() => ok(null)).client, "u1").begin("d1")).toBeNull();
    await expect(createSupabaseDocStore(fakeSupabase(() => bad).client, "u1").begin("d1")).rejects.toThrow("42501");
  });

  it("status returns the status, or null", async () => {
    expect(await createSupabaseDocStore(fakeSupabase(() => ok({ status: "ready" })).client, "u1").status("d1")).toBe("ready");
    expect(await createSupabaseDocStore(fakeSupabase(() => ok(null)).client, "u1").status("d1")).toBeNull();
    await expect(createSupabaseDocStore(fakeSupabase(() => bad).client, "u1").status("d1")).rejects.toThrow("42501");
  });

  it("download reads the file as the user", async () => {
    const download = async (path: string) => ({ data: new Blob([path]), error: null });
    const { client } = fakeSupabase(() => ok(), { storage: { from: () => ({ download }) } });
    expect(new TextDecoder().decode(await createSupabaseDocStore(client, "u1").download("u1/d1.pdf"))).toBe("u1/d1.pdf");

    const failing = fakeSupabase(() => ok(), { storage: { from: () => ({ download: async () => ({ data: null, error: { code: "404" } }) }) } });
    await expect(createSupabaseDocStore(failing.client, "u1").download("x")).rejects.toThrow("download the file");
  });

  it("replaceChunks clears the old chunks, inserts in batches with vectors as text, then marks ready", async () => {
    const { client, calls } = fakeSupabase(() => ok());
    const chunks = Array.from({ length: 120 }, (_, i) => ({ chunkIndex: i, page: 1 + (i % 3), content: `c${i}`, embedding: [0.5, 1] }));

    await createSupabaseDocStore(client, "u1").replaceChunks("d1", chunks, 3);

    expect(calls[0]).toMatchObject({ table: "document_chunks", op: "delete", filters: { document_id: "d1" } });
    const inserts = calls.filter((c) => c.op === "insert");
    expect(inserts).toHaveLength(3);
    expect((inserts[0]!.payload as unknown[]).length).toBe(50);
    expect((inserts[0]!.payload as Record<string, unknown>[])[0]).toEqual({ document_id: "d1", user_id: "u1", chunk_index: 0, page: 1, content: "c0", embedding: "[0.5,1]" });
    expect(calls.at(-1)).toMatchObject({ table: "documents", op: "update", payload: { status: "ready", error: null, page_count: 3 }, filters: { id: "d1" } });
  });

  it("replaceChunks stops when a step fails", async () => {
    const chunk = [{ chunkIndex: 0, page: 1, content: "c", embedding: [1] }];
    await expect(createSupabaseDocStore(fakeSupabase((c) => (c.op === "delete" ? bad : ok())).client, "u1").replaceChunks("d1", chunk, 1)).rejects.toThrow("clear the old chunks");
    await expect(createSupabaseDocStore(fakeSupabase((c) => (c.op === "insert" ? bad : ok())).client, "u1").replaceChunks("d1", chunk, 1)).rejects.toThrow("save the chunks");
    await expect(createSupabaseDocStore(fakeSupabase((c) => (c.op === "update" ? bad : ok())).client, "u1").replaceChunks("d1", chunk, 1)).rejects.toThrow("update the document");
  });

  it("fail saves the message on the document", async () => {
    const { client, calls } = fakeSupabase(() => ok());
    await createSupabaseDocStore(client, "u1").fail("d1", "No text layer found; OCR is not supported yet.");
    expect(calls[0]).toMatchObject({ op: "update", payload: { status: "failed", error: "No text layer found; OCR is not supported yet." }, filters: { id: "d1" } });
  });

  it("match calls match_chunks with the vector as text and maps the rows", async () => {
    const rpc = async (name: string, args: Record<string, unknown>) => {
      expect(name).toBe("match_chunks");
      expect(args).toEqual({ query_embedding: "[1,2]", doc_id: "d1", match_count: 6 });
      return { data: [{ id: "x", chunk_index: 0, page: 2, content: "text", similarity: 0.8 }], error: null };
    };
    const { client } = fakeSupabase(() => ok(), { rpc });
    expect(await createSupabaseDocStore(client, "u1").match("d1", [1, 2], 6)).toEqual([{ page: 2, content: "text", similarity: 0.8 }]);

    const empty = fakeSupabase(() => ok(), { rpc: async () => ({ data: null, error: null }) });
    expect(await createSupabaseDocStore(empty.client, "u1").match("d1", [1], 6)).toEqual([]);
    const failing = fakeSupabase(() => ok(), { rpc: async () => ({ data: null, error: { message: "boom" } }) });
    await expect(createSupabaseDocStore(failing.client, "u1").match("d1", [1], 6)).rejects.toThrow("boom");
  });

  it("matchHybrid calls match_chunks_hybrid with the question text and the search settings, and maps the rows", async () => {
    const rpc = async (name: string, args: Record<string, unknown>) => {
      expect(name).toBe("match_chunks_hybrid");
      expect(args).toEqual({ query_embedding: "[1,2]", query_text: "Which form is EX-477?", doc_id: "d1", match_count: 6, candidate_count: 30, rrf_k: 60 });
      return {
        data: [
          { id: "x", chunk_index: 0, page: 7, content: "Form EX-477", similarity: 0.2, via_keyword: true, score: 0.03 },
          { id: "y", chunk_index: 1, page: 3, content: "other", similarity: 0.8, via_keyword: false, score: 0.016 },
        ],
        error: null,
      };
    };
    const { client } = fakeSupabase(() => ok(), { rpc });
    const options = { count: 6, candidates: 30, rrfK: 60 };
    expect(await createSupabaseDocStore(client, "u1").matchHybrid("d1", [1, 2], "Which form is EX-477?", options)).toEqual([
      { page: 7, content: "Form EX-477", similarity: 0.2, viaKeyword: true },
      { page: 3, content: "other", similarity: 0.8, viaKeyword: false },
    ]);

    const empty = fakeSupabase(() => ok(), { rpc: async () => ({ data: null, error: null }) });
    expect(await createSupabaseDocStore(empty.client, "u1").matchHybrid("d1", [1], "q", options)).toEqual([]);
    const failing = fakeSupabase(() => ok(), { rpc: async () => ({ data: null, error: { message: "boom" } }) });
    await expect(createSupabaseDocStore(failing.client, "u1").matchHybrid("d1", [1], "q", options)).rejects.toThrow("boom");
  });

  it("recordAsk inserts one row of numbers and flags for this user, and reports a failure with its code", async () => {
    const { client, calls } = fakeSupabase(() => ok());
    const record = {
      documentId: "d1",
      startedAt: "2026-12-09T10:00:00.000Z",
      durationMs: 1200,
      embedMs: 200,
      searchMs: 30,
      answerMs: 900,
      retrieved: 6,
      relevant: 4,
      topSimilarity: 0.81,
      viaKeyword: 2,
      hybrid: true,
      outcome: "answered" as const,
      flagged: false,
    };
    await createSupabaseDocStore(client, "u1").recordAsk(record);
    expect(calls[0]).toMatchObject({
      table: "doc_asks",
      op: "insert",
      payload: {
        user_id: "u1", document_id: "d1", started_at: "2026-12-09T10:00:00.000Z", duration_ms: 1200, embed_ms: 200, search_ms: 30, answer_ms: 900,
        retrieved: 6, relevant: 4, top_similarity: 0.81, via_keyword: 2, hybrid: true, outcome: "answered", flagged: false,
      },
    });

    const failing = fakeSupabase(() => ({ data: null, error: { code: "42P01" } }));
    await expect(createSupabaseDocStore(failing.client, "u1").recordAsk(record)).rejects.toThrow("Could not record the question (42P01)");
  });

  it("recentExchanges reads the newest messages of the document, and pairs each question with its answer, oldest first", async () => {
    // Newest first, and within one time the answer comes first (a question and its answer are saved together).
    const rows = [
      { role: "assistant", content: "Sixty days." },
      { role: "user", content: "How much notice?" },
      { role: "assistant", content: "Pets are allowed." },
      { role: "user", content: "Are pets allowed?" },
    ];
    const { client, calls } = fakeSupabase(() => ok(rows));
    expect(await createSupabaseDocStore(client, "u1").recentExchanges("d1", 2)).toEqual([
      { question: "Are pets allowed?", answer: "Pets are allowed." },
      { question: "How much notice?", answer: "Sixty days." },
    ]);
    expect(calls[0]).toMatchObject({ table: "doc_messages", filters: { document_id: "d1" }, orders: [["created_at", false], ["role", true]], limit: 4 });
  });

  it("recentExchanges skips a lone message (the other half was cut off by the limit), and returns nothing for none", async () => {
    // Newest first: the oldest question was cut off by the limit, so its answer is left on its own.
    const cut = fakeSupabase(() => ok([{ role: "assistant", content: "New answer." }, { role: "user", content: "New question?" }, { role: "assistant", content: "Older answer." }]));
    expect(await createSupabaseDocStore(cut.client, "u1").recentExchanges("d1", 2)).toEqual([{ question: "New question?", answer: "New answer." }]);
    expect(await createSupabaseDocStore(fakeSupabase(() => ok([{ role: "assistant", content: "Only an answer." }])).client, "u1").recentExchanges("d1", 2)).toEqual([]);
    expect(await createSupabaseDocStore(fakeSupabase(() => ok(null)).client, "u1").recentExchanges("d1", 2)).toEqual([]);
    await expect(createSupabaseDocStore(fakeSupabase(() => bad).client, "u1").recentExchanges("d1", 2)).rejects.toThrow("Could not read the earlier questions (42501)");
  });

  it("saveExchange stores the question and the answer with its sources", async () => {
    const { client, calls } = fakeSupabase(() => ok());
    await createSupabaseDocStore(client, "u1").saveExchange("d1", "Q?", "A (p. 2)", [{ page: 2, snippet: "s" }]);
    expect(calls[0]).toMatchObject({
      table: "doc_messages",
      op: "insert",
      payload: [
        { document_id: "d1", user_id: "u1", role: "user", content: "Q?", sources: null },
        { document_id: "d1", user_id: "u1", role: "assistant", content: "A (p. 2)", sources: [{ page: 2, snippet: "s" }] },
      ],
    });
    await expect(createSupabaseDocStore(fakeSupabase(() => bad).client, "u1").saveExchange("d1", "Q", "A", [])).rejects.toThrow("save the conversation");
  });
});
