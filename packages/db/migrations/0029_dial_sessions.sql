CREATE TABLE "dial_session" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"source" text DEFAULT 'desk' NOT NULL,
	"agent_client_id" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dial_session_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "dial_session_status_check" CHECK ("dial_session"."status" in ('ready', 'running', 'done', 'cancelled')),
	CONSTRAINT "dial_session_source_check" CHECK ("dial_session"."source" in ('desk', 'agent')),
	CONSTRAINT "dial_session_organization_id_not_empty" CHECK ("dial_session"."organization_id" <> '')
);
--> statement-breakpoint
CREATE TABLE "dial_session_item" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"session_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"position" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"call_id" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dial_session_item_session_contact_unique" UNIQUE("session_id","contact_id"),
	CONSTRAINT "dial_session_item_status_check" CHECK ("dial_session_item"."status" in ('pending', 'calling', 'done', 'skipped')),
	CONSTRAINT "dial_session_item_organization_id_not_empty" CHECK ("dial_session_item"."organization_id" <> '')
);
--> statement-breakpoint
ALTER TABLE "dial_session" ADD CONSTRAINT "dial_session_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dial_session" ADD CONSTRAINT "dial_session_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dial_session_item" ADD CONSTRAINT "dial_session_item_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dial_session_item" ADD CONSTRAINT "dial_session_item_session_fk" FOREIGN KEY ("organization_id","session_id") REFERENCES "public"."dial_session"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dial_session_item" ADD CONSTRAINT "dial_session_item_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "public"."contact"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dial_session_owner_recent_idx" ON "dial_session" USING btree ("organization_id","owner_user_id","created_at","id");--> statement-breakpoint
CREATE INDEX "dial_session_item_order_idx" ON "dial_session_item" USING btree ("organization_id","session_id","position");