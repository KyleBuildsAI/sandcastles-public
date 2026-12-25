import { relations } from "drizzle-orm/relations";
import { projects, conversations, assistants, schedules, widgets, workflows, curatorLog } from "./schema";

export const conversationsRelations = relations(conversations, ({one, many}) => ({
	project: one(projects, {
		fields: [conversations.projectId],
		references: [projects.id]
	}),
	schedules: many(schedules),
	curatorLogs: many(curatorLog),
}));

export const projectsRelations = relations(projects, ({many}) => ({
	conversations: many(conversations),
	schedules: many(schedules),
}));

export const schedulesRelations = relations(schedules, ({one}) => ({
	assistant: one(assistants, {
		fields: [schedules.assistantId],
		references: [assistants.id]
	}),
	conversation: one(conversations, {
		fields: [schedules.conversationId],
		references: [conversations.id]
	}),
	project: one(projects, {
		fields: [schedules.projectId],
		references: [projects.id]
	}),
	widget: one(widgets, {
		fields: [schedules.widgetId],
		references: [widgets.id]
	}),
	workflow: one(workflows, {
		fields: [schedules.workflowId],
		references: [workflows.id]
	}),
}));

export const assistantsRelations = relations(assistants, ({many}) => ({
	schedules: many(schedules),
}));

export const widgetsRelations = relations(widgets, ({many}) => ({
	schedules: many(schedules),
}));

export const workflowsRelations = relations(workflows, ({many}) => ({
	schedules: many(schedules),
}));

export const curatorLogRelations = relations(curatorLog, ({one}) => ({
	conversation: one(conversations, {
		fields: [curatorLog.conversationId],
		references: [conversations.id]
	}),
}));