-- A member row is unique per (workspace, user) from here on. Repeats from before (a double click on
-- a hand-made invite) keep one row per pair: the most privileged role first, then the oldest.
DELETE FROM "member" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "organization_id", "user_id"
      ORDER BY ('owner' = ANY(string_to_array(replace("role", ' ', ''), ','))) DESC,
               ('admin' = ANY(string_to_array(replace("role", ' ', ''), ','))) DESC,
               "created_at", "id"
    ) AS "n" FROM "member"
  ) "ranked" WHERE "n" > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "member_organization_id_user_id_unique" ON "member" USING btree ("organization_id","user_id");--> statement-breakpoint
-- Safe to run again (a database that ran this file under an earlier journal slot).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_permission_event_organization_id_id_unique') THEN
    ALTER TABLE "contact_permission_event" ADD CONSTRAINT "contact_permission_event_organization_id_id_unique" UNIQUE("organization_id","id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_organization_id_id_unique') THEN
    ALTER TABLE "task" ADD CONSTRAINT "task_organization_id_id_unique" UNIQUE("organization_id","id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'timeline_event_organization_id_id_unique') THEN
    ALTER TABLE "timeline_event" ADD CONSTRAINT "timeline_event_organization_id_id_unique" UNIQUE("organization_id","id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'voicemail_organization_id_id_unique') THEN
    ALTER TABLE "voicemail" ADD CONSTRAINT "voicemail_organization_id_id_unique" UNIQUE("organization_id","id");
  END IF;
END $$;
