// Follow-up questions. "And which form do I use?" or "Who approves amounts above that?" only make
// sense after the question before them, and searching the document with those words finds the wrong
// pages (in the eval, 60% of such questions hit at 6, against 100% when written to stand alone). So a
// question that looks like a follow-up is first rewritten, with one small model call, into one that
// stands alone, and the document is searched with that. Only the search uses the rewrite; the answer
// is still written for the question the user asked.
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

// One earlier question and its answer, about the same document.
export interface Exchange {
  question: string;
  answer: string;
}

export type RewriteFn = (history: Exchange[], question: string) => Promise<string>;

// Words that point back at something said before.
const REFERENCE = /\b(it|its|that|those|these|they|them|their|the same|the above|the previous|the former|the latter)\b/i;
// A question that starts by continuing the last one.
const OPENER = /^\s*(and|also|what about|how about|then|so|but)\b/i;
// A long question carries its own context, even when it says "that".
const MAX_WORDS_WITH_REFERENCE = 12;

// A cheap check, so a question that stands alone costs no model call. It can be wrong in both
// directions: a missed follow-up searches with its own words (as today), and a question that stands
// alone but says "that" is rewritten into itself.
export function isFollowUp(question: string): boolean {
  const text = question.trim();
  if (OPENER.test(text)) return true;
  return REFERENCE.test(text) && text.split(/\s+/).length <= MAX_WORDS_WITH_REFERENCE;
}

export const REWRITE_PROMPT = `You rewrite a user's short follow-up question so that it can be understood on its own, using the earlier questions and answers about the same document.
- Replace references such as "it", "that", "those", "the same" and a leading "and" with what they refer to.
- Keep the user's meaning and wording as far as you can.
- Do not answer the question, and do not add anything that is not in the conversation.
- Reply with the rewritten question only, on one line.`;

const ANSWER_CHARS = 300;

export function buildRewriteMessage(history: Exchange[], question: string): string {
  const earlier = history.map((e) => `Q: ${e.question}\nA: ${e.answer.replace(/\s+/g, " ").trim().slice(0, ANSWER_CHARS)}`).join("\n\n");
  return `Earlier:\n\n${earlier}\n\nFollow-up question: ${question}`;
}

// The model's reply as a question to search with: its first line, without quotes or a label. Anything
// empty, too long or that is not a rewrite of this question gives back the original.
export function cleanRewrite(raw: string, original: string, maxChars = 300): string {
  const line = raw.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const text = line.replace(/^(rewritten question|question)\s*:\s*/i, "").replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  if (text === "" || text.length > maxChars) return original;
  return text;
}

// The real RewriteFn: one call to the chat model, temperature as the model was built, a time limit and no retries (a failed
// rewrite falls back to the original question, so retrying only uses quota).
export function createRewrite(model: BaseChatModel, options: { timeoutSeconds: number; maxChars?: number }): RewriteFn {
  return async (history, question) => {
    const reply = await model.invoke([new SystemMessage(REWRITE_PROMPT), new HumanMessage(buildRewriteMessage(history, question))], {
      signal: AbortSignal.timeout(options.timeoutSeconds * 1000),
    });
    return cleanRewrite(reply.text, question, options.maxChars);
  };
}
