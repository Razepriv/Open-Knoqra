-- Message text search (GET /api/v1/messages/search, through knoqra_search_messages in sql/rls.sql).
-- pg_trgm indexes substrings of the body; btree_gin lets one GIN index start with the workspace's
-- id, so a search reads only its own workspace's entries. Both are trusted extensions: the
-- database owner may create them.
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gin;--> statement-breakpoint
CREATE INDEX "message_body_search_idx" ON "message" USING gin ("organization_id","body" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "message_organization_recent_idx" ON "message" USING btree ("organization_id","occurred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
