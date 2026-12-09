-- A record of each PDF Q&A question (RAG_IMPROVEMENT_PLAN.md, R7 item 2): how long each stage took, how
-- many chunks were found and kept, the best similarity, hybrid or not, and how it ended. Numbers and
-- flags only: no question, no answer and no document text, so it holds nothing personal. It answers
-- "how slow is it", "how often does it refuse" and "how often does hybrid search find something the
-- vector search did not".
--
-- assistant-node writes a row as the signed-in user (row-level security), only when the service setting
-- docQa.recordAsks is on, and only reads it back with SQL. A row cannot be changed afterwards.
create table if not exists public.doc_asks (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  -- Kept (as null) when the document is deleted: the row holds nothing about its content.
  document_id    uuid references public.documents (id) on delete set null,
  started_at     timestamptz not null default now(),
  duration_ms    int not null check (duration_ms >= 0),
  embed_ms       int not null default 0 check (embed_ms >= 0),
  search_ms      int not null default 0 check (search_ms >= 0),
  answer_ms      int not null default 0 check (answer_ms >= 0),
  retrieved      int not null default 0 check (retrieved >= 0),
  relevant       int not null default 0 check (relevant >= 0),
  -- The best cosine similarity among the chunks found; null when none were found.
  top_similarity double precision,
  -- Chunks that came from the keyword search (hybrid search only).
  via_keyword    int not null default 0 check (via_keyword >= 0),
  hybrid         boolean not null,
  outcome        text not null check (outcome in ('answered', 'refused', 'error')),
  -- An excerpt that went to the model looked like instructions to an assistant.
  flagged        boolean not null default false
);

create index if not exists doc_asks_user_idx on public.doc_asks (user_id, started_at desc);

alter table public.doc_asks enable row level security;

drop policy if exists "own doc asks read" on public.doc_asks;
create policy "own doc asks read" on public.doc_asks
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- A row may only point at a document of the same user. No update or delete policy.
drop policy if exists "own doc asks insert" on public.doc_asks;
create policy "own doc asks insert" on public.doc_asks
  for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and (document_id is null or exists (select 1 from public.documents d where d.id = document_id and d.user_id = (select auth.uid())))
  );
