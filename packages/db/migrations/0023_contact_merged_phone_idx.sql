CREATE INDEX IF NOT EXISTS "contact_merged_phone_idx" ON "contact" USING btree ("organization_id","phone_e164") WHERE merged_into_id is not null;
