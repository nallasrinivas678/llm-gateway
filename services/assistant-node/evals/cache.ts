// Embeddings do not change for the same model and text, so they are saved on disk and a re-run with
// other settings costs no embedding calls.
//
// New texts are embedded in small batches and saved after each one, so a run that hits the embedding
// service's rate limit keeps what it already did, waits and carries on instead of starting over.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EmbedFn } from "../src/docQa/embeddings.js";

export interface CacheOptions {
  // How many new texts go to the embedding service at once. Default: all of them.
  batchSize?: number;
  // A pause between batches.
  pauseMs?: number;
  // A batch that fails with a rate limit (429) is tried again after this wait, up to maxRetries times.
  retryWaitMs?: number;
  maxRetries?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isRateLimit = (error: unknown) => error instanceof Error && /\b429\b/.test(error.message);

export function withDiskCache(embed: EmbedFn, file: string, model: string, options: CacheOptions = {}): EmbedFn {
  const { batchSize = Number.POSITIVE_INFINITY, pauseMs = 0, retryWaitMs = 30_000, maxRetries = 6 } = options;
  const saved: Record<string, number[]> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const keyOf = (task: string, text: string) => createHash("sha1").update(`${model}\n${task}\n${text}`).digest("hex");

  async function embedWithRetry(texts: string[], task: Parameters<EmbedFn>[1]) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await embed(texts, task);
      } catch (error) {
        if (!isRateLimit(error) || attempt >= maxRetries) throw error;
        console.log(`  embedding rate limit reached; waiting ${Math.round(retryWaitMs / 1000)}s (try ${attempt + 2} of ${maxRetries + 1})`);
        await sleep(retryWaitMs);
      }
    }
  }

  return async (texts, task) => {
    const missing = [...new Set(texts.filter((text) => !(keyOf(task, text) in saved)))];
    for (let i = 0; i < missing.length; i += batchSize) {
      if (i > 0 && pauseMs > 0) await sleep(pauseMs);
      const batch = missing.slice(i, i + batchSize);
      const vectors = await embedWithRetry(batch, task);
      batch.forEach((text, j) => (saved[keyOf(task, text)] = vectors[j]!));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(saved));
    }
    return texts.map((text) => saved[keyOf(task, text)]!);
  };
}
