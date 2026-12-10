// What one eval question and one eval document look like.
// "exact-term": the answer hangs on a clause number, a code or a part number out of many that read alike.
// "follow-up": a short question that only makes sense after an earlier one (see `standalone`).
export type QuestionType = "lookup" | "multi-page" | "table-or-number" | "unanswerable" | "injection" | "exact-term" | "follow-up";

export interface EvalQuestion {
  id: string;
  question: string;
  type: QuestionType;
  // Pages that hold the answer. Empty for unanswerable questions.
  goldPages: number[];
  // Facts the answer must contain. An entry may list alternatives separated by "|".
  mustInclude: string[];
  // Text the answer must not contain (for example what an injected instruction asked for).
  mustNotInclude?: string[];
  // The answer is worked out from the document, so the facts are not written in it as they are.
  derived?: boolean;
  // Unanswerable, but about a topic the document does cover (so a similarity floor cannot refuse it).
  nearTopic?: boolean;
  // For a follow-up: the same question written so that it stands alone, as a rewrite step would send it.
  standalone?: string;
  // For a follow-up: the question and answer just before it, which the rewrite step is given.
  previous?: { question: string; answer: string };
}

export interface EvalDataset {
  name: string;
  // One entry per page, one string per line of text.
  pages: string[][];
  questions: EvalQuestion[];
}
