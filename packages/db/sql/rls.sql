-- Applied by scripts/migrate.ts after every drizzle migration run. Must stay idempotent.
-- Tenant-owned tables: ENABLE + FORCE row-level security. A missing app.org_id means no rows.
-- NULLIF: after a transaction-local set_config commits, the setting reverts to '' (not NULL) for
-- the rest of the session, so '' must also match nothing (fail closed).
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['contact','audit_event','contact_permission_event','timeline_event','contact_duplicate_dismissal','task','notification','otto_draft','usage_event','provider_credential','call','call_event','voicemail','wallet','ledger_entry','phone_number','provider_balance_snapshot','provider_usage_record','reconciliation_report','setup_progress','number_quote','number_order','ai_credential','dial_session','dial_session_item'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (organization_id = NULLIF(current_setting('app.org_id', true), ''))
      WITH CHECK (organization_id = NULLIF(current_setting('app.org_id', true), ''))$p$, t);
  END LOOP; END $$;

-- Runtime role. Superusers and BYPASSRLS roles ignore RLS, so the app connects as knoqra_app
-- (created by docker/postgres/init locally; created by hand in hosted Postgres, see deploy docs).
-- Only the public schema is granted: the drizzle migrations schema stays owner-only.
GRANT USAGE ON SCHEMA public TO knoqra_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO knoqra_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO knoqra_app;
-- Tables and sequences created later by the migrating role get the same privileges.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO knoqra_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO knoqra_app;

-- Append-only history: the app may only insert and read these tables. The single allowed update is
-- merge re-pointing contact_id. Must come AFTER the blanket GRANT above (which re-runs every time).
-- FK cascade deletes still work: referential actions run as the table owner.
REVOKE UPDATE, DELETE ON contact_permission_event, timeline_event, audit_event FROM knoqra_app;
GRANT UPDATE (contact_id) ON contact_permission_event, timeline_event TO knoqra_app;

-- M5: Otto drafts and usage events are append-only. Notifications are append-only except read_at.
REVOKE UPDATE, DELETE ON otto_draft, usage_event FROM knoqra_app;
REVOKE UPDATE, DELETE ON notification FROM knoqra_app;
GRANT UPDATE (read_at) ON notification TO knoqra_app;

-- M3 inbox: tenant tables, same ENABLE + FORCE + tenant_isolation policy as above.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['channel_connection','channel_route','conversation','message','message_status_event','message_template'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (organization_id = NULLIF(current_setting('app.org_id', true), ''))
      WITH CHECK (organization_id = NULLIF(current_setting('app.org_id', true), ''))$p$, t);
  END LOOP; END $$;

-- The inbound consumer resolves an address to a tenant before it knows the tenant, so routes are
-- readable by everyone (no secrets in them). Writes stay tenant-checked by tenant_isolation.
DROP POLICY IF EXISTS route_lookup ON channel_route;
CREATE POLICY route_lookup ON channel_route FOR SELECT USING (true);

-- Messages are never deleted by the app; delivery events and routes are append-only.
-- Must come AFTER the blanket GRANT above (which re-runs every time).
REVOKE DELETE ON message FROM knoqra_app;
REVOKE UPDATE, DELETE ON message_status_event, channel_route FROM knoqra_app;

-- M2: call_event and ledger_entry are insert/read only. voicemail is never deleted and its only
-- allowed update is listened_at (the column grant must come after the table-level revoke).
REVOKE UPDATE, DELETE ON call_event, ledger_entry FROM knoqra_app;
REVOKE UPDATE, DELETE ON voicemail FROM knoqra_app;
GRANT UPDATE (listened_at) ON voicemail TO knoqra_app;

-- Migration status for the deep health check. The drizzle schema stays owner-only; this function is
-- the only window into it and returns counts only.
CREATE OR REPLACE FUNCTION public.knoqra_migration_status()
  RETURNS TABLE(applied int, last_created_at bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ select count(*)::int, max(created_at)::bigint from drizzle.__drizzle_migrations $$;
REVOKE ALL ON FUNCTION public.knoqra_migration_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knoqra_migration_status() TO knoqra_app;

-- M4: balance snapshots, usage records and reconciliation reports are insert/read only.
REVOKE UPDATE, DELETE ON provider_balance_snapshot, provider_usage_record, reconciliation_report FROM knoqra_app;

-- M4b: quotes are insert/read only. Orders are never deleted and only their outcome columns change
-- (the column grant must come after the table-level revoke).
REVOKE UPDATE, DELETE ON number_quote FROM knoqra_app;
REVOKE UPDATE, DELETE ON number_order FROM knoqra_app;
GRANT UPDATE (status, provider_order_id, failure_code, updated_at) ON number_order TO knoqra_app;

-- Self-host licensing: instance_license is a one-row system table with no RLS (the blanket grant
-- above covers it); the key may be replaced but never deleted.
REVOKE DELETE ON instance_license FROM knoqra_app;

-- Messaging upgrade: attachments, reactions and US texting registrations are tenant tables with the
-- same ENABLE + FORCE + tenant_isolation policy. Attachments and registrations are never deleted by
-- the app, except unsent uploads through knoqra_delete_stale_drafts below and a closed workspace's
-- through knoqra_close_workspace; a removed reaction deletes its row. Deleting a conversation would
-- cascade to its attachments, so a contact merge moves them to the kept thread first.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['message_attachment','message_reaction','sms_registration'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (organization_id = NULLIF(current_setting('app.org_id', true), ''))
      WITH CHECK (organization_id = NULLIF(current_setting('app.org_id', true), ''))$p$, t);
  END LOOP; END $$;
REVOKE DELETE ON message_attachment, sms_registration FROM knoqra_app;

-- Unsent uploads (the media-draft-sweep cron job, apps/api/src/messaging/drafts.ts): deletes up to
-- batch_size outbound files that were never attached to a message and are more than 24 hours old,
-- oldest first, and returns their ids so the caller removes the stored files before it commits.
-- SECURITY DEFINER because the app role cannot delete attachments. A sent file (message_id set) or
-- an inbound one is never touched, and a draft that a send has locked right now is skipped. The
-- 24 hours are fixed here, so no caller can remove a fresh draft. Callable only inside the
-- workspace's tenant transaction (withTenant sets app.org_id). pg_temp is searched last and the
-- table is named with its schema, so a temporary table the caller made cannot stand in for it.
CREATE OR REPLACE FUNCTION public.knoqra_delete_stale_drafts(org text, batch_size int)
  RETURNS TABLE(attachment_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF org IS NULL OR current_setting('app.org_id', true) IS DISTINCT FROM org THEN
    RAISE EXCEPTION 'knoqra_delete_stale_drafts: call it inside the workspace''s tenant transaction';
  END IF;
  RETURN QUERY
    DELETE FROM public.message_attachment a
    WHERE a.id IN (
        SELECT d.id FROM public.message_attachment d
        WHERE d.organization_id = org
          AND d.direction = 'outbound'
          AND d.message_id IS NULL
          AND d.created_at < now() - interval '24 hours'
        ORDER BY d.created_at
        LIMIT least(greatest(coalesce(batch_size, 1), 1), 1000)
        FOR UPDATE SKIP LOCKED)
      AND a.organization_id = org
      AND a.direction = 'outbound'
      AND a.message_id IS NULL
    RETURNING a.id;
END $$;
REVOKE ALL ON FUNCTION public.knoqra_delete_stale_drafts(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knoqra_delete_stale_drafts(text, int) TO knoqra_app;

-- Account deletion (DELETE /api/v1/me): closes a workspace whose only member deletes their account.
-- SECURITY DEFINER because the app role cannot delete from the append-only tables. It removes the
-- workspace's data and keeps what tax and accounting law requires: the wallet and ledger (notes
-- cleared), number quotes and orders, provider usage, balance and reconciliation records, usage
-- events, and the audit log. Those hang from the organization row, so it stays as an anonymised
-- "Closed workspace" instead of being deleted. Callable only inside that workspace's tenant
-- transaction (withTenant sets app.org_id) and only while the closing user is its sole member.
-- keep_provider_access keeps the provider credential (with the numbers, which carry no personal
-- data) for an edition that still has to release rented numbers; inbound routing always goes, so
-- nothing new arrives in the closed workspace.
CREATE OR REPLACE FUNCTION public.knoqra_close_workspace(org text, keep_provider_access boolean)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_catalog, pg_temp
  AS $$
BEGIN
  IF org IS NULL OR current_setting('app.org_id', true) IS DISTINCT FROM org THEN
    RAISE EXCEPTION 'knoqra_close_workspace: call it inside the workspace''s tenant transaction';
  END IF;
  IF (SELECT count(*) FROM member WHERE organization_id = org) > 1 THEN
    RAISE EXCEPTION 'knoqra_close_workspace: the workspace has other members';
  END IF;

  -- Conversations and everything under them, calls and voicemail, then the contacts' own records.
  DELETE FROM message_reaction WHERE organization_id = org;
  DELETE FROM message_attachment WHERE organization_id = org;
  DELETE FROM message_status_event WHERE organization_id = org;
  DELETE FROM message WHERE organization_id = org;
  DELETE FROM conversation WHERE organization_id = org;
  DELETE FROM voicemail WHERE organization_id = org;
  DELETE FROM call_event WHERE organization_id = org;
  DELETE FROM call WHERE organization_id = org;
  DELETE FROM timeline_event WHERE organization_id = org;
  DELETE FROM contact_permission_event WHERE organization_id = org;
  DELETE FROM contact_duplicate_dismissal WHERE organization_id = org;
  DELETE FROM otto_draft WHERE organization_id = org;
  DELETE FROM dial_session_item WHERE organization_id = org;
  DELETE FROM dial_session WHERE organization_id = org;
  DELETE FROM task WHERE organization_id = org;
  DELETE FROM notification WHERE organization_id = org;
  DELETE FROM contact WHERE organization_id = org;

  -- Workspace set-up: templates, channels, US texting registrations, setup progress, invitations,
  -- raw provider events (they hold message text and numbers) and inbound routing.
  DELETE FROM message_template WHERE organization_id = org;
  DELETE FROM channel_route WHERE organization_id = org;
  DELETE FROM channel_connection WHERE organization_id = org;
  DELETE FROM sms_registration WHERE organization_id = org;
  DELETE FROM setup_progress WHERE organization_id = org;
  DELETE FROM invitation WHERE organization_id = org;
  DELETE FROM provider_event_raw WHERE organization_id = org;
  DELETE FROM call_route WHERE organization_id = org;
  DELETE FROM provider_number_route WHERE organization_id = org;
  -- Otto's model connection: the workspace's own OpenAI key or ChatGPT sign-in.
  DELETE FROM ai_credential WHERE organization_id = org;
  IF NOT keep_provider_access THEN
    DELETE FROM provider_credential WHERE organization_id = org;
  END IF;

  -- Kept records, anonymised: free-text ledger notes, and the workspace's name and slug (both were
  -- made from the owner's name and user id).
  UPDATE ledger_entry SET note = NULL WHERE organization_id = org AND note IS NOT NULL;
  UPDATE organization
    SET name = 'Closed workspace',
        slug = 'closed-' || lower(id),
        logo = NULL,
        metadata = json_build_object('closedAt', now())::text
    WHERE id = org;
END $$;
REVOKE ALL ON FUNCTION public.knoqra_close_workspace(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knoqra_close_workspace(text, boolean) TO knoqra_app;

-- Inbound routing follows a number's current owner (apps/api/src/messaging/routing.ts). Whether
-- `org` holds the number now: it is an active synced number of the workspace, and either the
-- workspace's sync listed it within the last day or no other workspace's sync has listed it more
-- recently. A workspace whose syncs keep failing (a provider outage, or a revoked key) still
-- receives its texts while nobody else lists the number, and loses them to a workspace whose
-- provider account lists it now. When two workspaces on one provider account both list it, both
-- hold it and the first route stands.
-- Reads numbers across workspaces, so SECURITY DEFINER; it answers yes or no only. That works only
-- when the function's owner (the migrating role) is a superuser or has BYPASSRLS: forced row-level
-- security hides every workspace's numbers from any other owner. Then it answers NULL (cannot
-- tell), and callers keep the routing as it was without this check, never dropping a message.
CREATE OR REPLACE FUNCTION public.knoqra_holds_number(org text, number_provider text, number_e164 text)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ select case
          when not coalesce((select r.rolsuper or r.rolbypassrls from pg_catalog.pg_roles r
                             where r.rolname = current_user), false) then null
          else exists (
            select 1 from public.phone_number mine
            where mine.organization_id = org
              and mine.provider = number_provider
              and mine.e164 = number_e164
              and mine.status = 'active'
              and (mine.last_synced_at > now() - interval '24 hours'
                   or not exists (
                     select 1 from public.phone_number other
                     where other.organization_id <> org
                       and other.provider = number_provider
                       and other.e164 = number_e164
                       and other.status = 'active'
                       and other.last_synced_at > coalesce(mine.last_synced_at, '-infinity'::timestamptz))))
        end $$;
REVOKE ALL ON FUNCTION public.knoqra_holds_number(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knoqra_holds_number(text, text, text) TO knoqra_app;

-- A workspace that makes a number its sender (PUT /api/v1/messaging/senders/{channel}, or the
-- sender a number sync picks) takes over the number's route from another workspace that no longer
-- holds it (knoqra_holds_number) while the claimant does. The other workspace's sender for the
-- number is deleted, and its route with it by the FK cascade: what that workspace's own sync does
-- once it can list its numbers again. A route that is not its sender's own number (a receive-only
-- SMS sender routes every number of its workspace) is deleted on its own: the sender keeps its
-- number and its other routes. SECURITY DEFINER because the app role cannot delete routes
-- and the sender belongs to another workspace. Callable only inside the claimant's tenant
-- transaction. Returns whether the address is the claimant's to route now: no route, its own, or
-- taken over; false while another workspace still holds the number, and false whenever
-- knoqra_holds_number cannot tell (an owner without BYPASSRLS): a route held elsewhere then stays
-- where it is, as it did before this function existed.
CREATE OR REPLACE FUNCTION public.knoqra_take_over_route(org text, route_provider text, route_channel text, route_address text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  holder_org text;
  holder_connection text;
  holder_address text;
BEGIN
  IF org IS NULL OR current_setting('app.org_id', true) IS DISTINCT FROM org THEN
    RAISE EXCEPTION 'knoqra_take_over_route: call it inside the workspace''s tenant transaction';
  END IF;
  SELECT r.organization_id, r.connection_id INTO holder_org, holder_connection
    FROM public.channel_route r
    WHERE r.provider = route_provider AND r.channel = route_channel AND r.address = route_address;
  IF NOT FOUND OR holder_org = org THEN
    RETURN true;
  END IF;
  IF public.knoqra_holds_number(org, route_provider, route_address) IS NOT TRUE
     OR public.knoqra_holds_number(holder_org, route_provider, route_address) IS NOT FALSE THEN
    RETURN false;
  END IF;
  SELECT c.address INTO holder_address FROM public.channel_connection c
    WHERE c.organization_id = holder_org AND c.id = holder_connection;
  IF holder_address IS DISTINCT FROM route_address THEN
    DELETE FROM public.channel_route r
      WHERE r.organization_id = holder_org AND r.provider = route_provider
        AND r.channel = route_channel AND r.address = route_address;
  ELSE
    DELETE FROM public.channel_connection c
      WHERE c.organization_id = holder_org AND c.id = holder_connection;
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.knoqra_take_over_route(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knoqra_take_over_route(text, text, text, text) TO knoqra_app;

-- Routes are append-only for the app role, so a workspace drops the route of a number it no longer
-- holds (knoqra_holds_number is false) through this function. Only its own route, only one that is
-- not its sender's own number (a sender's own route goes with the sender), and never while the
-- workspace holds the number or the database cannot tell. Callable only inside that workspace's
-- tenant transaction. Returns whether a route was dropped.
CREATE OR REPLACE FUNCTION public.knoqra_drop_released_route(org text, route_provider text, route_channel text, route_address text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
BEGIN
  IF org IS NULL OR current_setting('app.org_id', true) IS DISTINCT FROM org THEN
    RAISE EXCEPTION 'knoqra_drop_released_route: call it inside the workspace''s tenant transaction';
  END IF;
  IF public.knoqra_holds_number(org, route_provider, route_address) IS NOT FALSE THEN
    RETURN false;
  END IF;
  DELETE FROM public.channel_route r
    WHERE r.organization_id = org AND r.provider = route_provider
      AND r.channel = route_channel AND r.address = route_address
      AND NOT EXISTS (
        SELECT 1 FROM public.channel_connection c
        WHERE c.organization_id = org AND c.id = r.connection_id AND c.address = r.address);
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.knoqra_drop_released_route(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knoqra_drop_released_route(text, text, text, text) TO knoqra_app;

-- Message text search (GET /api/v1/messages/search). Under row-level security Postgres uses a
-- condition as an index condition only when its operator is LEAKPROOF, and ILIKE is not, so a
-- search through the policy would read every message of the workspace. This function reads only
-- the calling workspace's messages (the workspace from app.org_id, as the policy reads it, and
-- nothing when it is unset or empty), so it can use message_body_search_idx, or
-- message_organization_recent_idx for a word most messages hold; it plans each call with the
-- words searched for. It finds a substring of the body, case-insensitively, with the term's own %,
-- _ and \ taken literally, newest first after the (before_at, before_id) keyset, and returns ids
-- and times only: the caller reads the messages themselves through row-level security. A term
-- shorter than 3 characters finds nothing (a trigram needs three). SECURITY DEFINER so its owner
-- (the migrating role, a superuser or BYPASSRLS) reads past the policy; an owner without either
-- still gets the workspace's own rows, through the policy, only slower.
CREATE OR REPLACE FUNCTION public.knoqra_search_messages(term text, before_at timestamptz, before_id text, max_rows integer)
  RETURNS TABLE(id text, occurred_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  org text := NULLIF(current_setting('app.org_id', true), '');
  pattern text;
BEGIN
  IF org IS NULL OR term IS NULL OR length(btrim(term)) < 3 THEN
    RETURN;
  END IF;
  pattern := '%' || replace(replace(replace(term, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  RETURN QUERY EXECUTE
    'select m.id, m.occurred_at from public.message m
      where m.organization_id = $1 and m.body ilike $2
        and ($3::timestamptz is null or (m.occurred_at, m.id) < ($3, $4))
      order by m.occurred_at desc, m.id desc
      limit $5'
    USING org, pattern, before_at, before_id, least(greatest(coalesce(max_rows, 1), 1), 101);
END $$;
REVOKE ALL ON FUNCTION public.knoqra_search_messages(text, timestamptz, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.knoqra_search_messages(text, timestamptz, text, integer) TO knoqra_app;
