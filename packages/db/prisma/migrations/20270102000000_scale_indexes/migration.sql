-- Indexes that keep lists, filters, search, the scheduler and the public API fast
-- with a million entries or more. Quick to build on a small site, slow on a huge one.
-- Every step can run again: a start cut off part way (a host's time limit) leaves
-- this marked as failed, and the entrypoints then repeat it.

-- Every list is read per type and status, in the order the screen asks for.
CREATE INDEX IF NOT EXISTS "ContentEntry_list_updated_idx" ON "ContentEntry" ("workspaceId", "contentTypeId", "status", "updatedAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "ContentEntry_list_published_idx" ON "ContentEntry" ("workspaceId", "contentTypeId", "status", "publishedAt" DESC, "id" DESC);
-- Walking a whole collection in id order: sitemaps and bulk jobs.
CREATE INDEX IF NOT EXISTS "ContentEntry_walk_idx" ON "ContentEntry" ("workspaceId", "contentTypeId", "status", "id");
-- Only the start of the title is indexed: Postgres refuses an index row past 2.7 KB.
CREATE INDEX IF NOT EXISTS "ContentEntry_list_title_idx" ON "ContentEntry" ("workspaceId", "contentTypeId", "status", lower(left(btrim("title"), 200)), "id");
CREATE INDEX IF NOT EXISTS "ContentEntry_list_score_idx" ON "ContentEntry" ("workspaceId", "contentTypeId", "status", (CASE WHEN jsonb_typeof("data" -> 'seoScore') = 'number' THEN ("data" ->> 'seoScore')::float8 END), "id");

-- Scheduled entries: the publisher looks every minute, the dashboard every visit.
CREATE INDEX IF NOT EXISTS "ContentEntry_scheduled_idx" ON "ContentEntry" ("workspaceId", "scheduledAt") WHERE "scheduledAt" IS NOT NULL;
-- The calendar: scheduled date, else publish date.
CREATE INDEX IF NOT EXISTS "ContentEntry_calendar_idx" ON "ContentEntry" ("workspaceId", (COALESCE("scheduledAt", "publishedAt")), "id" DESC) WHERE COALESCE("scheduledAt", "publishedAt") IS NOT NULL;
-- Live pages with edits waiting.
CREATE INDEX IF NOT EXISTS "ContentEntry_pending_draft_idx" ON "ContentEntry" ("workspaceId", "id") WHERE "draftData" IS NOT NULL;
-- One person's entries, for each way a workspace decides the author (content/author.ts).
CREATE INDEX IF NOT EXISTS "ContentEntry_author_creator_idx" ON "ContentEntry" ("workspaceId", (COALESCE("authorOverrideId", "authorId")), "updatedAt" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "ContentEntry_author_editor_idx" ON "ContentEntry" ("workspaceId", (COALESCE("authorOverrideId", "lastEditorId", "authorId")), "updatedAt" DESC, "id" DESC);

-- What an entry's body names, so "where is this used" and filters on a reference do
-- not read every body: the "/name.ext" part of its links, the ids of linked
-- templates, and the ids of the entries it points at. Longer names are left out:
-- Postgres refuses an index key past 2.7 KB, which would fail the save. The limits in
-- common/entry-uses.ts and content/public-query.service.ts must stay below this one.
CREATE OR REPLACE FUNCTION flowcms_entry_uses(live jsonb, draft jsonb) RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT COALESCE(array_agg(DISTINCT COALESCE(m[1], 'template:' || m[2], m[3])), '{}')
    FROM regexp_matches(live::text || ' ' || COALESCE(draft::text, ''), '/([A-Za-z0-9_-]+\.[A-Za-z0-9]{2,5})|data-template=\\"([A-Za-z0-9_-]+)|"(c[a-z0-9]{20,})"', 'g') AS m
    WHERE length(COALESCE(m[1], m[2], m[3])) <= 220
$$;
CREATE INDEX IF NOT EXISTS "ContentEntry_uses_idx" ON "ContentEntry" USING gin (flowcms_entry_uses("data", "draftData"));

-- Search by part of a title or slug. A host that does not offer pg_trgm still
-- upgrades; its searches just read every title, as before.
DO $$
BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
    CREATE INDEX IF NOT EXISTS "ContentEntry_title_search_idx" ON "ContentEntry" USING gin ("title" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "ContentEntry_slug_search_idx" ON "ContentEntry" USING gin ("slug" gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Search indexes skipped: %', SQLERRM;
END $$;

-- So the first lists after the upgrade already know how the rows are spread.
ANALYZE "ContentEntry";

-- Covered by ContentEntry_list_updated_idx. Last, because it locks out every read of
-- the table until this migration ends: anywhere earlier, a live site would hang.
DROP INDEX IF EXISTS "ContentEntry_workspaceId_contentTypeId_status_idx";
