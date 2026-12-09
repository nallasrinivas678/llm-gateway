-- Hybrid search for PDF Q&A (RAG_IMPROVEMENT_PLAN.md, step R1): a keyword leg next to the vector leg,
-- merged with reciprocal rank fusion, so a question that names a clause number, a code or a part
-- number finds the chunk that holds it even when its meaning is not the closest.
--
-- Nothing changes until the service setting docQa.hybrid is switched on: match_chunks stays as it is
-- and is what the service calls today. Existing rows get their keyword index automatically (the new
-- column is generated from content).

alter table public.document_chunks
    add column if not exists content_tsv tsvector
    generated always as (to_tsvector('english', content)) stored;

create index if not exists idx_document_chunks_content_tsv
    on public.document_chunks using gin (content_tsv);

-- match_chunks_hybrid: the best chunks of one document by reciprocal rank fusion of
--   * the nearest candidate_count chunks by cosine distance, and
--   * the best candidate_count chunks by full text rank (ts_rank_cd) for the question's words.
-- Each list adds 1 / (rrf_k + rank) to a chunk; one in both lists rises. A question becomes an OR of
-- its words (plainto_tsquery joins them with "&", and an AND of every word of a question rarely matches).
-- similarity is the chunk's cosine similarity (for every returned chunk, not only the vector leg's), so
-- the service can keep applying its similarity floor; via_keyword says the chunk was in the keyword leg.
-- security invoker (the default), so the caller's RLS applies, and the explicit user_id filter is a
-- second guard, as in match_chunks.
create or replace function public.match_chunks_hybrid(
    query_embedding extensions.vector(1536),
    query_text text,
    doc_id uuid,
    match_count int default 6,
    candidate_count int default 30,
    rrf_k int default 60
)
returns table (
    id uuid,
    chunk_index int,
    page int,
    content text,
    similarity double precision,
    via_keyword boolean,
    score double precision
)
language sql
stable
set search_path = public, extensions
as $$
    with q as (
        select replace(plainto_tsquery('english', coalesce(query_text, ''))::text, '&', '|')::tsquery as tsq
    ),
    semantic as (
        select c.id, row_number() over (order by c.embedding <=> query_embedding) as rank
        from public.document_chunks c
        where c.document_id = doc_id
          and c.user_id = (select auth.uid())
        order by c.embedding <=> query_embedding
        limit least(greatest(coalesce(candidate_count, 30), 1), 100)
    ),
    keyword as (
        select c.id, row_number() over (order by ts_rank_cd(c.content_tsv, q.tsq) desc, c.chunk_index) as rank
        from public.document_chunks c, q
        where c.document_id = doc_id
          and c.user_id = (select auth.uid())
          and numnode(q.tsq) > 0
          and c.content_tsv @@ q.tsq
        order by ts_rank_cd(c.content_tsv, q.tsq) desc, c.chunk_index
        limit least(greatest(coalesce(candidate_count, 30), 1), 100)
    ),
    fused as (
        select
            coalesce(s.id, k.id) as id,
            coalesce(1.0 / (rrf_k + s.rank), 0) + coalesce(1.0 / (rrf_k + k.rank), 0) as score,
            (k.id is not null) as via_keyword
        from semantic s
        full outer join keyword k on k.id = s.id
    )
    select
        c.id,
        c.chunk_index,
        c.page,
        c.content,
        1 - (c.embedding <=> query_embedding) as similarity,
        f.via_keyword,
        f.score::double precision
    from fused f
    join public.document_chunks c on c.id = f.id
    order by f.score desc, c.chunk_index
    limit least(greatest(coalesce(match_count, 6), 1), 50);
$$;

revoke execute on function public.match_chunks_hybrid(extensions.vector, text, uuid, int, int, int) from public, anon;
grant execute on function public.match_chunks_hybrid(extensions.vector, text, uuid, int, int, int) to authenticated;
