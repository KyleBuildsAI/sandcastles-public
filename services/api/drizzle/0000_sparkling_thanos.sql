-- Current sql file was generated after introspecting the database
-- If you want to run this migration please uncomment this code before executing migrations
/*
CREATE TYPE "public"."lifecycle_phase" AS ENUM('intake', 'clarify', 'plan', 'approve', 'execute', 'deliver', 'failed', 'cancelled', 'blocked');--> statement-breakpoint
CREATE TYPE "public"."plan_card_status" AS ENUM('pending_approval', 'approved', 'edited', 'rejected', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."trust_dimension" AS ENUM('source', 'tool', 'action');--> statement-breakpoint
CREATE TYPE "public"."trust_effect" AS ENUM('allow', 'deny', 'deny_block');--> statement-breakpoint
CREATE TYPE "public"."trust_event_type" AS ENUM('grant', 'revoke', 'use', 'hard_limit_block');--> statement-breakpoint
CREATE TYPE "public"."trust_scope" AS ENUM('once', 'task', 'project', 'always');--> statement-breakpoint
CREATE SEQUENCE "public"."sand_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb,
	"project_id" uuid,
	"privacy_tier" text DEFAULT 'cloud' NOT NULL,
	"starred" boolean DEFAULT false NOT NULL,
	"starred_at" timestamp with time zone,
	"archived" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"context_scope" text DEFAULT 'private' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"memory_scope" text DEFAULT 'isolated' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"folder_path" text,
	"color" text,
	"archived" boolean DEFAULT false NOT NULL,
	CONSTRAINT "projects_name_key" UNIQUE("name"),
	CONSTRAINT "projects_slug_key" UNIQUE("slug"),
	CONSTRAINT "projects_memory_scope_check" CHECK (memory_scope = ANY (ARRAY['isolated'::text, 'shared'::text]))
);
--> statement-breakpoint
CREATE TABLE "schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"cron" text NOT NULL,
	"timezone" text DEFAULT 'America/Los_Angeles' NOT NULL,
	"prompt" text,
	"assistant_id" uuid,
	"project_id" uuid,
	"conversation_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"run_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workflow_id" uuid,
	"widget_id" uuid,
	CONSTRAINT "schedules_target_check" CHECK (((((prompt IS NOT NULL))::integer + ((workflow_id IS NOT NULL))::integer) + ((widget_id IS NOT NULL))::integer) = 1)
);
--> statement-breakpoint
CREATE TABLE "curator_config" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"auto_apply" boolean DEFAULT false NOT NULL,
	"confidence_threshold" numeric(3, 2) DEFAULT '0.75' NOT NULL,
	"interval_hours" integer DEFAULT 6 NOT NULL,
	"last_scan_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "curator_config_singleton" CHECK (id = 1)
);
--> statement-breakpoint
CREATE TABLE "curator_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid,
	"conversation_title" text,
	"from_project_id" uuid,
	"to_project_id" uuid,
	"to_project_name" text,
	"confidence" numeric(3, 2),
	"reason" text,
	"auto" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_assistant_id_fkey" FOREIGN KEY ("assistant_id") REFERENCES "public"."assistants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_widget_id_fkey" FOREIGN KEY ("widget_id") REFERENCES "public"."widgets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curator_log" ADD CONSTRAINT "curator_log_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_archived_idx" ON "conversations" USING btree ("archived_at" timestamptz_ops) WHERE (archived = true);--> statement-breakpoint
CREATE INDEX "idx_conversations_privacy" ON "conversations" USING btree ("privacy_tier" text_ops);--> statement-breakpoint
CREATE INDEX "idx_conversations_project" ON "conversations" USING btree ("project_id" uuid_ops);--> statement-breakpoint
CREATE INDEX "idx_conversations_starred" ON "conversations" USING btree ("starred_at" timestamptz_ops) WHERE (starred = true);--> statement-breakpoint
CREATE INDEX "idx_projects_archived" ON "projects" USING btree ("archived" bool_ops);--> statement-breakpoint
CREATE INDEX "idx_projects_slug" ON "projects" USING btree ("slug" text_ops);--> statement-breakpoint
CREATE INDEX "idx_schedules_enabled" ON "schedules" USING btree ("enabled" bool_ops) WHERE (enabled = true);--> statement-breakpoint
CREATE INDEX "idx_schedules_next_run" ON "schedules" USING btree ("next_run_at" timestamptz_ops) WHERE (enabled = true);--> statement-breakpoint
CREATE INDEX "idx_schedules_widget_id" ON "schedules" USING btree ("widget_id" uuid_ops) WHERE (widget_id IS NOT NULL);--> statement-breakpoint
CREATE UNIQUE INDEX "idx_schedules_workflow_id" ON "schedules" USING btree ("workflow_id" uuid_ops) WHERE (workflow_id IS NOT NULL);--> statement-breakpoint
CREATE INDEX "idx_curator_log_created" ON "curator_log" USING btree ("created_at" timestamptz_ops);
*/