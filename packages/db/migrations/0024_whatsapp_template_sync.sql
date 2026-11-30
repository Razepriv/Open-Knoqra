ALTER TABLE "message_template" DROP CONSTRAINT "message_template_approval_status_check";--> statement-breakpoint
ALTER TABLE "channel_connection" ADD COLUMN "templates_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "provider_template_id" text;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "whatsapp_waba_id" text;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "whatsapp_category" text;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "whatsapp_status" text;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "whatsapp_rejection_reason" text;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "whatsapp_quality" text;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "whatsapp_components" jsonb;--> statement-breakpoint
ALTER TABLE "message_template" ADD COLUMN "whatsapp_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "phone_number" ADD COLUMN "whatsapp_waba_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "message_template_provider_template_unique" ON "message_template" USING btree ("organization_id","provider_template_id") WHERE "message_template"."provider_template_id" is not null;--> statement-breakpoint
ALTER TABLE "message_template" ADD CONSTRAINT "message_template_approval_status_check" CHECK ("message_template"."approval_status" in ('pending', 'approved', 'rejected', 'paused', 'disabled'));