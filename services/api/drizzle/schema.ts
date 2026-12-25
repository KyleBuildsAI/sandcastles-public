import { pgTable, index, foreignKey, uuid, text, timestamp, jsonb, boolean, unique, check, uniqueIndex, integer, numeric, pgSequence, pgEnum } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"

export const lifecyclePhase = pgEnum("lifecycle_phase", ['intake', 'clarify', 'plan', 'approve', 'execute', 'deliver', 'failed', 'cancelled', 'blocked'])
export const planCardStatus = pgEnum("plan_card_status", ['pending_approval', 'approved', 'edited', 'rejected', 'superseded'])
export const trustDimension = pgEnum("trust_dimension", ['source', 'tool', 'action'])
export const trustEffect = pgEnum("trust_effect", ['allow', 'deny', 'deny_block'])
export const trustEventType = pgEnum("trust_event_type", ['grant', 'revoke', 'use', 'hard_limit_block'])
export const trustScope = pgEnum("trust_scope", ['once', 'task', 'project', 'always'])

export const sandEventsIdSeq = pgSequence("sand_events_id_seq", {  startWith: "1", increment: "1", minValue: "1", maxValue: "9223372036854775807", cache: "1", cycle: false })

export const conversations = pgTable("conversations", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	title: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	metadata: jsonb().default({}),
	projectId: uuid("project_id"),
	privacyTier: text("privacy_tier").default('cloud').notNull(),
	starred: boolean().default(false).notNull(),
	starredAt: timestamp("starred_at", { withTimezone: true, mode: 'string' }),
	archived: boolean().default(false).notNull(),
	archivedAt: timestamp("archived_at", { withTimezone: true, mode: 'string' }),
	contextScope: text("context_scope").default('private').notNull(),
}, (table) => [
	index("conversations_archived_idx").using("btree", table.archivedAt.desc().nullsFirst().op("timestamptz_ops")).where(sql`(archived = true)`),
	index("idx_conversations_privacy").using("btree", table.privacyTier.asc().nullsLast().op("text_ops")),
	index("idx_conversations_project").using("btree", table.projectId.asc().nullsLast().op("uuid_ops")),
	index("idx_conversations_starred").using("btree", table.starredAt.desc().nullsFirst().op("timestamptz_ops")).where(sql`(starred = true)`),
	foreignKey({
			columns: [table.projectId],
			foreignColumns: [projects.id],
			name: "conversations_project_id_fkey"
		}),
]);

export const projects = pgTable("projects", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: text().notNull(),
	slug: text().notNull(),
	description: text(),
	memoryScope: text("memory_scope").default('isolated').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	folderPath: text("folder_path"),
	color: text(),
	archived: boolean().default(false).notNull(),
}, (table) => [
	index("idx_projects_archived").using("btree", table.archived.asc().nullsLast().op("bool_ops")),
	index("idx_projects_slug").using("btree", table.slug.asc().nullsLast().op("text_ops")),
	unique("projects_name_key").on(table.name),
	unique("projects_slug_key").on(table.slug),
	check("projects_memory_scope_check", sql`memory_scope = ANY (ARRAY['isolated'::text, 'shared'::text])`),
]);

export const schedules = pgTable("schedules", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	name: text().notNull(),
	description: text(),
	cron: text().notNull(),
	timezone: text().default('America/Los_Angeles').notNull(),
	prompt: text(),
	assistantId: uuid("assistant_id"),
	projectId: uuid("project_id"),
	conversationId: uuid("conversation_id"),
	enabled: boolean().default(true).notNull(),
	lastRunAt: timestamp("last_run_at", { withTimezone: true, mode: 'string' }),
	nextRunAt: timestamp("next_run_at", { withTimezone: true, mode: 'string' }),
	runCount: integer("run_count").default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	workflowId: uuid("workflow_id"),
	widgetId: uuid("widget_id"),
}, (table) => [
	index("idx_schedules_enabled").using("btree", table.enabled.asc().nullsLast().op("bool_ops")).where(sql`(enabled = true)`),
	index("idx_schedules_next_run").using("btree", table.nextRunAt.asc().nullsLast().op("timestamptz_ops")).where(sql`(enabled = true)`),
	index("idx_schedules_widget_id").using("btree", table.widgetId.asc().nullsLast().op("uuid_ops")).where(sql`(widget_id IS NOT NULL)`),
	uniqueIndex("idx_schedules_workflow_id").using("btree", table.workflowId.asc().nullsLast().op("uuid_ops")).where(sql`(workflow_id IS NOT NULL)`),
	foreignKey({
			columns: [table.assistantId],
			foreignColumns: [assistants.id],
			name: "schedules_assistant_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.conversationId],
			foreignColumns: [conversations.id],
			name: "schedules_conversation_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.projectId],
			foreignColumns: [projects.id],
			name: "schedules_project_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.widgetId],
			foreignColumns: [widgets.id],
			name: "schedules_widget_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.workflowId],
			foreignColumns: [workflows.id],
			name: "schedules_workflow_id_fkey"
		}).onDelete("cascade"),
	check("schedules_target_check", sql`((((prompt IS NOT NULL))::integer + ((workflow_id IS NOT NULL))::integer) + ((widget_id IS NOT NULL))::integer) = 1`),
]);

export const curatorConfig = pgTable("curator_config", {
	id: integer().default(1).primaryKey().notNull(),
	enabled: boolean().default(false).notNull(),
	autoApply: boolean("auto_apply").default(false).notNull(),
	confidenceThreshold: numeric("confidence_threshold", { precision: 3, scale:  2 }).default('0.75').notNull(),
	intervalHours: integer("interval_hours").default(6).notNull(),
	lastScanAt: timestamp("last_scan_at", { withTimezone: true, mode: 'string' }),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	check("curator_config_singleton", sql`id = 1`),
]);

export const curatorLog = pgTable("curator_log", {
	id: uuid().defaultRandom().primaryKey().notNull(),
	conversationId: uuid("conversation_id"),
	conversationTitle: text("conversation_title"),
	fromProjectId: uuid("from_project_id"),
	toProjectId: uuid("to_project_id"),
	toProjectName: text("to_project_name"),
	confidence: numeric({ precision: 3, scale:  2 }),
	reason: text(),
	auto: boolean().default(false).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("idx_curator_log_created").using("btree", table.createdAt.desc().nullsFirst().op("timestamptz_ops")),
	foreignKey({
			columns: [table.conversationId],
			foreignColumns: [conversations.id],
			name: "curator_log_conversation_id_fkey"
		}).onDelete("cascade"),
]);
