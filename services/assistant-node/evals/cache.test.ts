import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withDiskCache } from "./cache.js";

describe("withDiskCache", () => {
  it("embeds each text once, keeps the order, and remembers across runs", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "evals-cache-")), "sub", "embeddings.json");
    const embed = vi.fn(async (texts: string[]) => texts.map((t) => [t.length]));

    const first = withDiskCache(embed, file, "m/3");
    expect(await first(["aa", "b", "aa"], "RETRIEVAL_DOCUMENT")).toEqual([[2], [1], [2]]);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0]![0]).toEqual(["aa", "b"]);

    // Same texts again: no new call. A later run reads the saved file.
    await first(["b"], "RETRIEVAL_DOCUMENT");
    expect(embed).toHaveBeenCalledTimes(1);
    const second = withDiskCache(embed, file, "m/3");
    expect(await second(["aa"], "RETRIEVAL_DOCUMENT")).toEqual([[2]]);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toHaveLength(2);
  });

  it("embeds new texts in small batches and saves after each, so a failure keeps the earlier batches", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "evals-cache-")), "e.json");
    const calls: string[][] = [];
    const embed = vi.fn(async (texts: string[]) => {
      calls.push(texts);
      if (texts.includes("d")) throw new Error("Gemini embeddings failed with status 500.");
      return texts.map((t) => [t.length]);
    });
    await expect(withDiskCache(embed, file, "m/3", { batchSize: 2 })(["a", "b", "c", "d"], "RETRIEVAL_DOCUMENT")).rejects.toThrow("500");
    expect(calls).toEqual([["a", "b"], ["c", "d"]]);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toHaveLength(2);

    // A later run only asks for what is missing.
    embed.mockClear();
    await withDiskCache(async (texts) => texts.map(() => [9]), file, "m/3", { batchSize: 2 })(["a", "b"], "RETRIEVAL_DOCUMENT");
    expect(embed).not.toHaveBeenCalled();
  });

  it("waits and tries a batch again after a rate limit, and gives up after the limit of tries", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "evals-cache-")), "e.json");
    let failures = 2;
    const embed = vi.fn(async (texts: string[]) => {
      if (failures-- > 0) throw new Error("Gemini embeddings failed with status 429.");
      return texts.map(() => [1]);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await withDiskCache(embed, file, "m/3", { retryWaitMs: 0, maxRetries: 3 })(["x"], "RETRIEVAL_QUERY")).toEqual([[1]]);
    expect(embed).toHaveBeenCalledTimes(3);

    const always = vi.fn(async () => Promise.reject(new Error("Gemini embeddings failed with status 429.")));
    await expect(withDiskCache(always, join(mkdtempSync(join(tmpdir(), "evals-cache-")), "f.json"), "m/3", { retryWaitMs: 0, maxRetries: 2 })(["y"], "RETRIEVAL_QUERY")).rejects.toThrow("429");
    expect(always).toHaveBeenCalledTimes(3);
    log.mockRestore();
  });

  it("pauses between batches", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "evals-cache-")), "e.json");
    const started = Date.now();
    await withDiskCache(async (texts) => texts.map(() => [1]), file, "m/3", { batchSize: 1, pauseMs: 30 })(["p", "q", "r"], "RETRIEVAL_QUERY");
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
  });

  it("keeps different tasks and models apart", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "evals-cache-")), "e.json");
    const embed = vi.fn(async (texts: string[]) => texts.map(() => [1]));

    await withDiskCache(embed, file, "m/3")(["x"], "RETRIEVAL_DOCUMENT");
    await withDiskCache(embed, file, "m/3")(["x"], "RETRIEVAL_QUERY");
    await withDiskCache(embed, file, "other/3")(["x"], "RETRIEVAL_DOCUMENT");
    expect(embed).toHaveBeenCalledTimes(3);
  });
});
