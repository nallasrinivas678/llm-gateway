import { readFileSync } from "node:fs";
import { z } from "zod";

// Two sources, one rule: config/default.json holds the non-secret settings that are the same in
// every environment (API URLs, limits, defaults). Environment variables hold secrets and anything
// that differs per environment, and win over the file where both exist.

const httpsUrl = z.string().url().refine((value) => value.startsWith("https://"), "must start with https://");
const positiveInt = z.number().int().positive();

export const settingsSchema = z.object({
  server: z.object({ port: positiveInt }),
  chat: z.object({
    model: z.string().min(1),
    temperature: z.number().min(0).max(2),
    // How many times the model may call tools in one turn (the .NET service allowed 5).
    maxToolRounds: positiveInt,
    maxMessageLength: positiveInt,
    // Chat messages per user per minute.
    requestsPerMinute: positiveInt,
    // How many saved messages are sent to the model on a long conversation (the rest stay saved).
    maxHistoryMessages: positiveInt,
    // A whole chat run, and one tool call, must finish within these.
    runTimeoutSeconds: positiveInt,
    toolTimeoutSeconds: positiveInt,
    // Web search tool (Gemini Google Search grounding): time limit, answer size, links returned.
    webSearch: z.object({ timeoutSeconds: positiveInt, maxChars: positiveInt, maxSources: positiveInt }),
    // Weather tool (Open-Meteo, no key): the place lookup and forecast addresses, a time limit, how many days ahead.
    weather: z.object({ geocodingUrl: httpsUrl, forecastUrl: httpsUrl, timeoutSeconds: positiveInt, maxDays: z.number().int().min(1).max(16) }),
    // Research mode: reading tools only, with more steps and time than a normal turn, and its own limit per user.
    research: z.object({ maxToolRounds: positiveInt, runTimeoutSeconds: positiveInt, requestsPerHour: positiveInt }),
  }),
  cors: z.object({ allowedOrigins: z.array(z.string().url()).min(1) }),
  dailySummary: z.object({
    // Gmail searches behind the summary: Gmail's own search syntax, one entry per category.
    emailQueries: z.array(z.object({ category: z.string().min(1), query: z.string().min(1) })).min(1),
    maxEmailsPerCategory: positiveInt,
    maxTotalEmails: positiveInt,
    maxCalendarEvents: positiveInt,
    llmTimeoutSeconds: positiveInt,
    // Extra tries after the first one, for the non-streaming call only.
    llmMaxRetries: z.number().int().min(0),
    cacheTtlSeconds: positiveInt,
    // Optional: how many tokens Gemini may spend thinking before it answers. 0 switches thinking
    // off (faster, about a third of the time on a sample summary); leave it out for the model's default.
    thinkingBudget: z.number().int().min(0).optional(),
  }),
  // Resume match: score a resume against a job description (uses chat.model).
  resumeMatch: z
    .object({
      temperature: z.number().min(0).max(2),
      maxPdfBytes: positiveInt,
      maxPdfPages: positiveInt,
      minResumeChars: positiveInt,
      maxResumeChars: positiveInt,
      minJobChars: positiveInt,
      maxJobChars: positiveInt,
      maxRequirements: positiveInt,
      targetScore: z.number().int().min(1).max(100),
      // How many accepted rewrites one match may have (so version 1 plus this many).
      maxRewrites: positiveInt,
      // The user's own words about where they used a skill (required before it can be added).
      minDetailChars: positiveInt,
      maxDetailChars: positiveInt,
      llmTimeoutSeconds: positiveInt,
      llmMaxRetries: z.number().int().min(0),
      // Model-backed requests per user per minute.
      requestsPerMinute: positiveInt,
      jobFetch: z.object({ timeoutSeconds: positiveInt, maxBytes: positiveInt, maxRedirects: z.number().int().min(0) }),
    })
    .refine(
      (r) => r.minResumeChars < r.maxResumeChars && r.minJobChars < r.maxJobChars && r.minDetailChars < r.maxDetailChars,
      "min lengths must be below max lengths",
    ),
  // PDF Q&A: ingest a PDF into searchable chunks and answer questions from them (uses chat.model).
  docQa: z.object({
    embeddingModel: z.string().min(1),
    // Must match document_chunks.embedding (vector(1536)) in the database.
    embeddingDimensions: positiveInt,
    embeddingTimeoutSeconds: positiveInt,
    chunkChars: positiveInt,
    chunkOverlapChars: z.number().int().min(0),
    maxPages: positiveInt,
    maxPdfBytes: positiveInt,
    // Below this much text in total we assume a scan with no text layer.
    minTextChars: positiveInt,
    maxQuestionChars: positiveInt,
    // How many chunks to retrieve, and the cosine similarity below which a chunk is not used.
    topK: positiveInt,
    minSimilarity: z.number().min(0).max(1),
    // Hybrid search: also search by the question's words and merge the two lists (reciprocal rank
    // fusion). Needs migration 20261209000000_hybrid_search.sql. `candidates` is how many chunks each
    // search contributes before merging; `rrfK` is the fusion constant.
    hybrid: z.boolean(),
    candidates: positiveInt,
    rrfK: positiveInt,
    // Keep a record of each question (table doc_asks, numbers only: times, counts, how it ended). Needs
    // migration 20261209000100_doc_asks.sql.
    recordAsks: z.boolean(),
    // Rewrite a follow-up question ("and which form?") into one that stands alone before searching, with
    // one small model call, only when the document already has an earlier question.
    rewriteFollowUps: z.boolean(),
    temperature: z.number().min(0).max(2),
    llmTimeoutSeconds: positiveInt,
    llmMaxRetries: z.number().int().min(0),
    questionsPerMinute: positiveInt,
  }),
  google: z.object({
    urls: z.object({
      calendarEvents: httpsUrl,
      gmailMessages: httpsUrl,
      gmailDrafts: httpsUrl,
      docsDocuments: httpsUrl,
      oauthToken: httpsUrl,
    }),
    // Every call to Google, and every database query for tokens, must finish within this.
    requestTimeoutSeconds: positiveInt,
    tokens: z.object({ refreshMarginSeconds: positiveInt }),
    // The first-time "Connect Google" flow. Scopes are the least this service needs: Gmail
    // drafts need gmail.compose (gmail.send alone cannot create a draft), and nothing here sends mail.
    oauth: z.object({
      authorizationUrl: httpsUrl,
      scopes: z.array(z.string().min(1)).min(1),
      stateTtlSeconds: positiveInt,
    }),
    limits: z.object({
      calendar: z
        .object({ defaultEvents: positiveInt, maxEvents: positiveInt, maxSummaryLength: positiveInt, maxDescriptionLength: positiveInt })
        .refine((c) => c.defaultEvents <= c.maxEvents, "defaultEvents must not exceed maxEvents"),
      gmail: z
        .object({ defaultResults: positiveInt, maxResults: positiveInt, maxQueryLength: positiveInt, maxSubjectLength: positiveInt, maxBodyLength: positiveInt, maxReadChars: positiveInt })
        .refine((g) => g.defaultResults <= g.maxResults, "defaultResults must not exceed maxResults"),
      docs: z.object({ maxReadChars: positiveInt, maxAppendChars: positiveInt }),
    }),
  }),
});

export type Settings = z.infer<typeof settingsSchema>;
export type GoogleSettings = Settings["google"];

export function parseSettings(raw: unknown): Settings {
  return settingsSchema.parse(raw);
}

// The file sits next to `src` (and next to `dist` once built), so the same path works for both.
export function loadSettings(file: URL = new URL("../config/default.json", import.meta.url)): Settings {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read settings file ${file.pathname}: ${(error as Error).message}`);
  }
  return parseSettings(raw);
}

// A blank line like `PORT=` in a .env file means "not set", not "zero".
const blankIsUnset = (value: unknown) => (typeof value === "string" && value.trim() === "" ? undefined : value);

const envSchema = z.object({
  PORT: z.preprocess(blankIsUnset, z.coerce.number().int().positive().optional()),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  // Supabase JWT validation (same as SupabaseAuth:Issuer / SupabaseAuth:JwtSecret in .NET).
  SUPABASE_JWT_ISSUER: z.string().url(),
  SUPABASE_JWT_SECRET: z.string().optional(),
  // Chat: the user's own token talks to Supabase (row-level security applies), so only the public
  // project URL and public anon/publishable key are needed. The URL defaults to the JWT issuer's host.
  SUPABASE_URL: z.preprocess(blankIsUnset, z.string().url().optional()),
  SUPABASE_ANON_KEY: z.preprocess(blankIsUnset, z.string().min(1).optional()),
  GOOGLE_API_KEY: z.preprocess(blankIsUnset, z.string().min(1).optional()),
  // Needed only by the Google token service (reading and refreshing each user's token).
  // node-postgres needs the URL form. The .NET gateway's `Host=...;Username=...` form does not work here.
  SUPABASE_DB_URL: z.preprocess(
    blankIsUnset,
    z
      .string()
      .refine((v) => /^postgres(ql)?:\/\//.test(v), "SUPABASE_DB_URL must be a URL like postgresql://user:password@host:6543/postgres, not the .NET Key=Value form")
      .optional(),
  ),
  GOOGLE_CLIENT_ID: z.preprocess(blankIsUnset, z.string().min(1).optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess(blankIsUnset, z.string().min(1).optional()),
  // Where Google sends the browser after consent: a page of the web app, e.g.
  // https://tasktide.app/app/google/callback. Must also be listed in the Google Cloud console.
  GOOGLE_REDIRECT_URI: z.preprocess(blankIsUnset, z.string().url().optional()),
});

const splitList = (value?: string) => {
  const items = (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
};

// Fails fast at startup on a missing or invalid setting.
export function loadConfig(env: NodeJS.ProcessEnv = process.env, settings: Settings = loadSettings()) {
  const parsed = envSchema.parse(env);
  return {
    PORT: parsed.PORT ?? settings.server.port,
    CORS_ALLOWED_ORIGINS: splitList(parsed.CORS_ALLOWED_ORIGINS) ?? settings.cors.allowedOrigins,
    SUPABASE_JWT_ISSUER: parsed.SUPABASE_JWT_ISSUER,
    SUPABASE_JWT_SECRET: parsed.SUPABASE_JWT_SECRET,
    SUPABASE_URL: parsed.SUPABASE_URL ?? parsed.SUPABASE_JWT_ISSUER.replace(/\/auth\/v1\/?$/, ""),
    SUPABASE_ANON_KEY: parsed.SUPABASE_ANON_KEY,
    GOOGLE_API_KEY: parsed.GOOGLE_API_KEY,
    SUPABASE_DB_URL: parsed.SUPABASE_DB_URL,
    GOOGLE_CLIENT_ID: parsed.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: parsed.GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI: parsed.GOOGLE_REDIRECT_URI,
    settings,
  };
}

export type Config = ReturnType<typeof loadConfig>;
