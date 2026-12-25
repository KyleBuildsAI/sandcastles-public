/**
 * Per-node parameter spec registry. Drives NodeInspector rendering.
 *
 * Each spec is a list of fields with display + validation metadata.
 * The inspector renders fields in order; fields with `required: true`
 * show a red asterisk and turn the node card border red while empty.
 *
 * Field types beyond the basics (text/number/json) include structured
 * UI primitives - `select`, `entity`, `multi-entity`, `kv` (key-value
 * rows), `string-list`, `operator-builder` (condition node), `model`,
 * `credential` (integration picker), `secret` - so each node renders
 * as a real configuration block instead of a wall of textareas.
 *
 * Sections: `required` (always expanded, top), `inputs`, `outputs`,
 * `advanced` (collapsed by default). The inspector groups by section.
 *
 * Inputs / outputs are DECLARATIONS the inspector renders read-only
 * for documentation + variable picker; the executor doesn't read them.
 *
 * Mirrors the per-field form pattern used by Schedules.tsx - one
 * typed shape, no new form library.
 */

export type FieldType =
  | "text"           // single-line text
  | "multiline"      // textarea
  | "select"         // dropdown over a static option list
  | "entity"         // dropdown over /v1/{assistants|agents|tools|mcp|skills}
  | "multi-entity"   // multi-select against the same lists
  | "credential"     // dropdown over connected integrations (gmail/calendar/...)
  | "secret"         // password-style input (won't show in chat logs)
  | "number"
  | "boolean"
  | "json"           // textarea, JSON-validated on blur
  | "model"          // dropdown over enabled+favorited models
  | "kv"             // key-value rows (Headers, Args, Mappings)
  | "string-list"    // chip-style list of strings
  | "operator-builder" // condition: left + operator + right (writes back to `expression`)
  | "schedule-builder" // trigger: visual date+time+timezone+repeat+preview (writes back to `schedule` cron)
  | "inputs-builder"   // trigger: friendly Workflow Inputs builder - name, type, required, default, example, description (replaces raw JSON Schema)
  | "source-picker"    // visual upstream-node + output-field picker; writes a {{...}} template behind the scenes so users never see the syntax

export type FieldSection = "required" | "inputs" | "outputs" | "advanced" | "behavior" | "developer"

export interface FieldSpec {
  key: string
  label: string
  type: FieldType
  required?: boolean
  /** Defaults to "advanced" for non-required fields, "required" for required. */
  section?: FieldSection
  help?: string
  placeholder?: string
  default?: unknown
  /** For type='select' / 'multi-entity'. */
  options?: Array<{ value: string; label: string }>
  /** For type='entity' / 'multi-entity'. Picks the API list to fetch. */
  entityKind?: "assistants" | "agents" | "tools" | "mcp" | "skills" | "models" | "workflows"
  /** For type='credential'. Filters integrations. */
  credentialKind?: "gmail" | "calendar" | "drive" | "telegram" | "discord" | "any"
  /** For type='kv'. Hint shown above the rows. */
  kvHint?: { keyLabel: string; valueLabel: string }
  /** For type='kv'. When present and the kv value is empty on first
   *  render, the renderer parses `data[hydrateFromJson]` as a JSON
   *  object and seeds each top-level key/value as a row (values
   *  stringified). Used to migrate legacy nodes that stored arguments
   *  in a raw JSON textarea so users see their existing args as
   *  structured fields the next time they open the node. */
  hydrateFromJson?: string
  /** Condition that must hold for this field to render. Lets a parent
   *  field (mode = 'webhook') gate child fields without tracking
   *  visibility in component state. */
  visibleIf?: (data: Record<string, unknown>) => boolean
}

/** Friendly per-row shape stored at trigger.data.inputs by the
 *  inputs-builder UI. Keeps users away from raw JSON Schema while
 *  preserving everything an executor would need to validate / coerce
 *  the inbound payload. */
export type WorkflowInputType = "text" | "number" | "boolean" | "date" | "file" | "json" | "list"
export interface WorkflowInput {
  name: string
  type: WorkflowInputType
  required: boolean
  default?: string
  example?: string
  description?: string
}

/** Declared shape for a node's INPUT or OUTPUT slot. The variable
 *  picker (PR B) reads `outputs` from upstream nodes; the inspector
 *  shows both as a documentation block. */
export interface IOSlot {
  key: string
  label: string
  type: "string" | "number" | "boolean" | "object" | "array" | "any"
  description?: string
}

export interface NodeSpec {
  /** Display label for the inspector heading. */
  title: string
  /** One-line description shown above the form. */
  description?: string
  /** Field list, rendered in order, grouped by section. */
  fields: FieldSpec[]
  /** Declared inputs the executor expects to receive (rendered read-only). */
  inputs?: IOSlot[]
  /** Declared outputs the executor will produce (rendered read-only). */
  outputs?: IOSlot[]
  /** Connection rules string - short prose for the inspector. */
  connectionRules?: string
  /** When true, the "Test this node" button is enabled. Standalone-
   *  capable nodes (trigger / standalone tool / http / postgres) can
   *  be tested without upstream data. */
  testable?: boolean
}

// ── Common reusable fields ──────────────────────────────────────────

const labelField: FieldSpec = {
  key: "label", label: "Label", type: "text", required: true, section: "required",
  placeholder: "Display name", help: "Shown on the node card.",
}
// Notes are NEVER a primary field on any node - they belong in
// Developer mode if anywhere. Existing description text on a node
// stays on data.description; users with Developer Mode on can still
// read/edit it. Default users never see it.
const notesField: FieldSpec = {
  key: "description", label: "Notes", type: "multiline", section: "developer",
  placeholder: "Optional notes about this step.",
}

// ── Specs ───────────────────────────────────────────────────────────
// Keys are bare type or "type:subtype". Subtype discriminates the
// logic / IO families.

export const NODE_SPECS: Record<string, NodeSpec> = {

  // ── Trigger ──────────────────────────────────────────────────────
  // Designed to feel like Zapier / Make / n8n - friendly mode picker +
  // visual schedule + Workflow Inputs builder. Raw cron and any other
  // power-user knobs live behind the global Developer Mode toggle.
  trigger: {
    title: "Trigger",
    description: "Choose what starts this workflow.",
    testable: true,
    connectionRules: "0 inputs, 1 output. Must be the first node in the graph.",
    fields: [
      labelField,

      // ── How this workflow starts ────────────────────────────────
      { key: "mode", label: "Trigger type", type: "select", required: true, section: "required",
        default: "manual",
        options: [
          { value: "manual",        label: "Manual run" },
          { value: "schedule",      label: "Schedule" },
          { value: "webhook",       label: "Webhook (inbound POST)" },
          { value: "chat_message",  label: "Chat message" },
          { value: "file_uploaded", label: "File uploaded" },
          { value: "project_event", label: "Project event" },
        ],
        help: "What kicks off this workflow." },

      // ── Schedule mode ───────────────────────────────────────────
      // Visual date/time/repeat picker. Writes the structured shape to
      // `schedule_builder` AND propagates a generated cron string to
      // `schedule` so the executor / cron-parser path stays unchanged.
      { key: "schedule_builder", label: "Schedule", type: "schedule-builder", section: "required",
        help: "Pick when this workflow should run.",
        visibleIf: (d) => d.mode === "schedule" },

      // ── Webhook mode ────────────────────────────────────────────
      { key: "webhook_path", label: "URL path", type: "text", required: true, section: "required",
        placeholder: "my-trigger",
        help: "Final URL: /v1/webhooks/<path>. Must be unique.",
        visibleIf: (d) => d.mode === "webhook" },
      // Shared secret is a legitimate user-facing webhook setting. It
      // belongs inline with the other webhook fields, not buried in an
      // Advanced bucket. Visibility gates it to webhook mode anyway.
      { key: "webhook_secret", label: "Shared secret (optional)", type: "secret", section: "required",
        help: "If set, inbound calls must send X-SC-Webhook-Secret with this value.",
        visibleIf: (d) => d.mode === "webhook" },

      // ── Chat-message mode ───────────────────────────────────────
      { key: "chat_assistant_slug", label: "Listen on assistant", type: "entity", entityKind: "assistants",
        section: "required",
        help: "Fires when this assistant receives a new user message. Leave blank for any assistant.",
        visibleIf: (d) => d.mode === "chat_message" },

      // ── File-uploaded mode ──────────────────────────────────────
      { key: "file_path_glob", label: "File path filter", type: "text", section: "required",
        placeholder: "uploads/*.pdf",
        help: "Glob pattern. Fires when an upload matches. Leave blank for any file.",
        visibleIf: (d) => d.mode === "file_uploaded" },

      // ── Project-event mode ──────────────────────────────────────
      { key: "event_source", label: "Project event", type: "select", required: true, section: "required",
        options: [
          { value: "task_completed",      label: "Task completed" },
          { value: "agent_run_failed",    label: "Agent run failed" },
          { value: "wallet_alert",        label: "Wallet alert" },
          { value: "schedule_fired",      label: "Schedule fired" },
          { value: "memory_changed",      label: "Memory changed" },
          { value: "workflow_run_failed", label: "Workflow run failed" },
        ],
        help: "Internal event that fires this trigger. Use 'Workflow run failed' to build an alerter that pings Discord/Telegram on any failure.",
        visibleIf: (d) => d.mode === "project_event" },

      // ── Workflow inputs (always visible, all modes) ─────────────
      // Friendly per-field builder. Replaces the raw JSON Schema
      // textarea. Stored as an array of {name, type, required, default,
      // example, description}. The executor can derive a JSON Schema
      // from this when needed.
      { key: "inputs", label: "Workflow inputs", type: "inputs-builder", section: "required",
        help: "Define the data your workflow expects. Reference downstream as {{trigger.payload.<name>}}." },

      // ── Developer mode (hidden unless toggle on) ────────────────
      { key: "schedule", label: "Generated cron expression", type: "text", section: "developer",
        placeholder: "0 9 * * 1",
        help: "Auto-generated from the Schedule picker. Edit here only for shapes the picker can't express.",
        visibleIf: (d) => d.mode === "schedule" },
    ],
    outputs: [
      { key: "type",       label: "trigger.type",       type: "string", description: "manual / schedule / webhook / chat_message / file_uploaded / project_event" },
      { key: "timestamp",  label: "trigger.timestamp",  type: "string", description: "ISO 8601 timestamp of when the trigger fired." },
      { key: "payload",    label: "trigger.payload",    type: "object", description: "Inbound data - keyed by the names defined in Workflow inputs." },
      { key: "source",     label: "trigger.source",     type: "string", description: "Where the trigger came from (URL, event source, assistant slug, file path)." },
      { key: "user",       label: "trigger.user",       type: "object", description: "Acting user (id, email) when known." },
      { key: "project_id", label: "trigger.project_id", type: "string", description: "Originating project id when applicable." },
      { key: "file",       label: "trigger.file",       type: "object", description: "File metadata for file_uploaded triggers (path, size, mime)." },
    ],
  },

  // ── Output ───────────────────────────────────────────────────────
  // The last node in a workflow when used at the end, but not strictly
  // terminal - Output now has a right-side port so its emitted shape
  // (`{ file, format, value }`) can flow into a downstream Viewer or
  // any other node. Generates the final artifact - documents
  // (TXT/MD/HTML/DOCX/PDF), data (CSV/TSV/JSON/YAML/XML/XLSX),
  // images/audio/video (passthrough from upstream nodes), or archives
  // (ZIP) - and persists it as a real file in /workspace/files. All
  // file generation routes through the shared lib/files/generators
  // module so Chat artifacts and Workflow Output produce byte-identical
  // files.
  //
  // The user picks a category first, then a format inside it. Format-
  // specific fields appear only when relevant. Conversions that
  // require heavy native deps (image transcoding via sharp, audio/video
  // via ffmpeg) are NOT in this version - those formats are passthrough
  // only.
  output: {
    title: "Output",
    description: "What the workflow produces. Pick a category, pick a format, point at the source data, save it where you need. Can be chained - its output ({file, value}) flows downstream.",
    connectionRules: "1+ inputs, 1 output (the file metadata + passthrough value).",
    fields: [
      labelField,

      // ── Output category ─────────────────────────────────────────
      { key: "output_kind", label: "Output type", type: "select", required: true, section: "required", default: "document",
        options: [
          { value: "document",    label: "Document (TXT, MD, HTML, DOCX, PDF)" },
          { value: "data",        label: "Spreadsheet / Data (XLSX, CSV, TSV, JSON, YAML, XML)" },
          { value: "image",       label: "Image (PNG, JPG, WebP, SVG, GIF - passthrough)" },
          { value: "audio",       label: "Audio (MP3, WAV, M4A - passthrough)" },
          { value: "video",       label: "Video (MP4, MOV, WebM - passthrough)" },
          { value: "archive",     label: "Archive (ZIP)" },
          { value: "run_result",  label: "Run result only (no file)" },
        ],
        help: "Picks the family of formats available below. 'Passthrough' means an upstream node already produced the bytes - the Output node just persists them with the chosen filename." },

      // ── Format dropdowns per category ───────────────────────────
      { key: "format", label: "File format", type: "select", required: true, section: "required", default: "txt",
        options: [
          { value: "txt",  label: "Plain text (.txt)" },
          { value: "md",   label: "Markdown (.md)" },
          { value: "html", label: "HTML (.html)" },
          { value: "docx", label: "Word document (.docx)" },
          { value: "pdf",  label: "PDF (.pdf)" },
        ],
        visibleIf: (d) => d.output_kind === "document" },

      { key: "format", label: "File format", type: "select", required: true, section: "required", default: "csv",
        options: [
          { value: "xlsx", label: "Excel spreadsheet (.xlsx)" },
          { value: "csv",  label: "CSV (.csv)" },
          { value: "tsv",  label: "TSV (.tsv)" },
          { value: "json", label: "JSON (.json)" },
          { value: "yaml", label: "YAML (.yaml)" },
          { value: "xml",  label: "XML (.xml)" },
        ],
        visibleIf: (d) => d.output_kind === "data" },

      { key: "format", label: "File format", type: "select", required: true, section: "required", default: "png",
        options: [
          { value: "png",  label: "PNG (.png)" },
          { value: "jpg",  label: "JPEG (.jpg)" },
          { value: "webp", label: "WebP (.webp)" },
          { value: "svg",  label: "SVG (.svg)" },
          { value: "gif",  label: "GIF (.gif)" },
        ],
        help: "Format conversion (PNG→JPG etc.) coming soon - for now the upstream node decides the actual format.",
        visibleIf: (d) => d.output_kind === "image" },

      { key: "format", label: "File format", type: "select", required: true, section: "required", default: "mp3",
        options: [
          { value: "mp3", label: "MP3 (.mp3)" },
          { value: "wav", label: "WAV (.wav)" },
          { value: "m4a", label: "M4A (.m4a)" },
        ],
        help: "Format conversion coming soon - the upstream tool decides the actual encoding.",
        visibleIf: (d) => d.output_kind === "audio" },

      { key: "format", label: "File format", type: "select", required: true, section: "required", default: "mp4",
        options: [
          { value: "mp4",  label: "MP4 (.mp4)" },
          { value: "mov",  label: "MOV (.mov)" },
          { value: "webm", label: "WebM (.webm)" },
        ],
        help: "Format conversion coming soon - the upstream tool decides the actual encoding.",
        visibleIf: (d) => d.output_kind === "video" },

      { key: "format", label: "File format", type: "select", required: true, section: "required", default: "zip",
        options: [
          { value: "zip", label: "ZIP archive (.zip)" },
        ],
        visibleIf: (d) => d.output_kind === "archive" },

      // ── Document source fields ──────────────────────────────────
      { key: "document_title", label: "Document title", type: "text", section: "required",
        placeholder: "Weekly Research Report",
        help: "Heading shown at the top of the document. Required for DOCX and PDF.",
        visibleIf: (d) => d.output_kind === "document" && ["docx", "pdf"].includes(String(d.format ?? "")) },
      { key: "source_content", label: "Source content", type: "source-picker", required: true, section: "required",
        help: "Pick which upstream node's output becomes the document body.",
        visibleIf: (d) => d.output_kind === "document" },
      { key: "orientation", label: "Page orientation", type: "select", section: "behavior", default: "portrait",
        options: [
          { value: "portrait",  label: "Portrait" },
          { value: "landscape", label: "Landscape" },
        ],
        visibleIf: (d) => d.output_kind === "document" && ["docx", "pdf"].includes(String(d.format ?? "")) },
      { key: "page_size", label: "Page size", type: "select", section: "behavior", default: "letter",
        options: [
          { value: "letter",  label: "Letter" },
          { value: "a4",      label: "A4" },
          { value: "legal",   label: "Legal" },
          { value: "tabloid", label: "Tabloid" },
        ],
        visibleIf: (d) => d.output_kind === "document" && d.format === "pdf" },
      { key: "include_headings", label: "Render markdown headings as document styles", type: "boolean", section: "behavior", default: true,
        visibleIf: (d) => d.output_kind === "document" && ["docx", "pdf"].includes(String(d.format ?? "")) },

      // ── Spreadsheet/data source fields ─────────────────────────
      { key: "sheet_name", label: "Sheet name", type: "text", required: true, section: "required", default: "Sheet1",
        placeholder: "Results",
        help: "Tab name inside the .xlsx workbook.",
        visibleIf: (d) => d.output_kind === "data" && d.format === "xlsx" },
      { key: "source_data", label: "Source data", type: "source-picker", required: true, section: "required",
        help: "Pick which upstream node's output becomes the spreadsheet rows / JSON value.",
        visibleIf: (d) => d.output_kind === "data" },
      { key: "columns", label: "Columns (optional)", type: "kv", section: "required",
        kvHint: { keyLabel: "Column header", valueLabel: "Source field (e.g. user.email)" },
        help: "One row per spreadsheet column. Leave empty to use every field from the source as a column.",
        visibleIf: (d) => d.output_kind === "data" && ["xlsx", "csv", "tsv"].includes(String(d.format ?? "")) },
      { key: "include_header_row", label: "Include header row", type: "boolean", section: "behavior", default: true,
        visibleIf: (d) => d.output_kind === "data" && ["xlsx", "csv", "tsv"].includes(String(d.format ?? "")) },
      { key: "freeze_header", label: "Freeze header row when scrolling", type: "boolean", section: "behavior", default: true,
        visibleIf: (d) => d.output_kind === "data" && d.format === "xlsx" },
      { key: "auto_size", label: "Auto-size columns to content", type: "boolean", section: "behavior", default: true,
        visibleIf: (d) => d.output_kind === "data" && d.format === "xlsx" },
      { key: "xml_root", label: "XML root element name", type: "text", section: "behavior", default: "root",
        placeholder: "report",
        visibleIf: (d) => d.output_kind === "data" && d.format === "xml" },

      // ── Media passthrough fields (image/audio/video) ───────────
      { key: "source_data", label: "Source media", type: "source-picker", required: true, section: "required",
        help: "Pick the upstream node that produces the image / audio / video file.",
        visibleIf: (d) => ["image", "audio", "video"].includes(String(d.output_kind ?? "")) },

      // ── Archive (ZIP) fields ────────────────────────────────────
      { key: "zip_files", label: "Files in archive", type: "kv", required: true, section: "required",
        kvHint: { keyLabel: "Path inside ZIP", valueLabel: "Source ({{nodeId.file}} or text)" },
        help: "One row per file. The value can reference an upstream file ({{nodeId.file}}) or be literal text - text values are written as text/plain into the archive at the given path.",
        visibleIf: (d) => d.output_kind === "archive" && d.format === "zip" },
      { key: "zip_include_run_files", label: "Also include every file produced this run", type: "boolean", section: "behavior", default: false,
        visibleIf: (d) => d.output_kind === "archive" && d.format === "zip" },

      // ── Universal file destination fields ──────────────────────
      { key: "file_name", label: "File name", type: "text", required: true, section: "required",
        placeholder: "weekly-report",
        help: "The extension is added automatically based on the chosen format.",
        visibleIf: (d) => Boolean(d.output_kind) && d.output_kind !== "run_result" },
      { key: "project_id", label: "Save to project (optional)", type: "text", section: "behavior",
        placeholder: "project UUID - leave blank for chat-scoped",
        help: "When set, the generated file is scoped to this project and shows in /v1/projects/:id/files.",
        visibleIf: (d) => Boolean(d.output_kind) && d.output_kind !== "run_result" },

      { key: "destination", label: "Send output to", type: "select", section: "behavior", default: "file",
        options: [
          { value: "file",            label: "Save as a file (default)" },
          { value: "run_result_only", label: "Run result only - don't write a file" },
        ],
        help: "Whether to actually write the bytes to disk. 'Run result only' returns the file metadata without persisting.",
        visibleIf: (d) => Boolean(d.output_kind) && d.output_kind !== "run_result" },

      { key: "notify", label: "Send a completion notification", type: "boolean", section: "behavior", default: false },
      notesField,
    ],
    inputs: [
      { key: "value", label: "value", type: "any", description: "Whatever the upstream node emitted; rendered/saved per Format." },
    ],
    outputs: [
      { key: "file",    label: "file",    type: "object", description: "When a file format is chosen: { id, filename, mime_type, size_bytes, storage_path, serve_url }." },
      { key: "format",  label: "format",  type: "string", description: "The chosen format extension (docx, xlsx, pdf, csv, json, etc.)." },
      { key: "value",   label: "value",   type: "any",    description: "The upstream input, passed through verbatim." },
    ],
  },
  // `workflowOutput` is the canvas-side type for the Output node - the
  // dashboard remaps `output` ↔ `workflowOutput` so React Flow doesn't
  // collide with its built-in `output` type. There is no separate spec:
  // specFor() canonicalizes `workflowOutput` to `output` so both
  // resolve to the same single source of truth above.

  // ── Assistant ────────────────────────────────────────────────────
  assistant: {
    title: "Assistant",
    description: "Send a message through a SandCastles assistant. Conversation memory + skills + tool grants come from the assistant's configuration.",
    connectionRules: "1+ inputs (merged), 1 output (the model reply).",
    fields: [
      labelField,
      { key: "entitySlug", label: "Bound assistant", type: "entity", entityKind: "assistants", required: true, section: "required",
        help: "Pick from /assistants. The assistant's system prompt + grants apply to this step." },
      { key: "input", label: "User message", type: "source-picker", required: true, section: "required",
        help: "Pick which upstream node's text becomes the assistant's user message." },
      { key: "model", label: "Model override", type: "model", section: "behavior",
        help: "Optional. Leave blank to use the assistant's default." },
      { key: "temperature", label: "Temperature", type: "number", section: "behavior", default: 0.7,
        help: "0.0 - 2.0. Lower = more deterministic." },
      { key: "max_tokens", label: "Max tokens", type: "number", section: "behavior", default: 4096,
        help: "Cap on the reply length." },
      { key: "output_format", label: "Output format", type: "select", section: "behavior", default: "text",
        options: [
          { value: "text",     label: "Text (default)" },
          { value: "json",     label: "JSON object" },
          { value: "markdown", label: "Markdown" },
        ],
        help: "Hints the model with response_format / prefill where supported." },
      { key: "memory_scope", label: "Memory scope", type: "select", section: "behavior", default: "conversation",
        options: [
          { value: "none",         label: "None (stateless)" },
          { value: "conversation", label: "Conversation memory" },
          { value: "global",       label: "Global memory" },
        ],
        help: "What persistent memory the assistant sees on this turn." },
      notesField,
    ],
    inputs: [
      { key: "input", label: "input", type: "any", description: "Available in `{{var}}` templates as the upstream payload." },
    ],
    outputs: [
      { key: "text",      label: "text",      type: "string", description: "The model's textual reply." },
      { key: "model",     label: "model",     type: "string", description: "Resolved model name." },
      { key: "cost_usd",  label: "cost_usd",  type: "number", description: "USD spent on this call." },
    ],
  },

  // ── Model ────────────────────────────────────────────────────────
  // Direct model invocation - no Assistant binding, no skills, no
  // memory. Just: pick a model, give it a system prompt + user
  // message, get text back. Lighter than the Assistant node when
  // all you want is one-shot generation.
  model: {
    title: "AI Model",
    description: "Send a prompt straight to a model. Lighter than an Assistant - no memory, no tool grants, no system-prompt template - just one-shot text generation.",
    connectionRules: "1+ inputs (merged), 1 output (the model reply).",
    fields: [
      labelField,
      { key: "entitySlug", label: "Model", type: "entity", entityKind: "models", required: true, section: "required",
        help: "Pick from your enabled + healthy models. Drag-and-drop from the AI Models palette pre-fills this." },
      { key: "system", label: "System prompt (optional)", type: "multiline", section: "required",
        placeholder: "You are a concise summarizer.",
        help: "Sets the model's role for this turn. Leave blank if you only want a user-message → reply round-trip." },
      { key: "input", label: "User message", type: "source-picker", required: true, section: "required",
        help: "Pick which upstream node's text becomes the model's user message." },
      { key: "temperature", label: "Temperature", type: "number", section: "behavior", default: 0.7,
        help: "0.0 - 2.0. Lower = more deterministic." },
      { key: "max_tokens", label: "Max tokens", type: "number", section: "behavior", default: 4096,
        help: "Cap on the reply length." },
      notesField,
    ],
    inputs: [
      { key: "input", label: "input", type: "any", description: "The chosen upstream value goes here." },
    ],
    outputs: [
      { key: "text",     label: "text",     type: "string", description: "The model's textual reply." },
      { key: "model",    label: "model",    type: "string", description: "Resolved model name." },
      { key: "cost_usd", label: "cost_usd", type: "number", description: "USD spent on this call." },
    ],
  },

  // ── Agent ────────────────────────────────────────────────────────
  agent: {
    title: "Agent",
    description: "Spawn an autonomous agent run. Multi-step, tool-using, can take minutes. Sync executor defers - see hint.",
    connectionRules: "1+ inputs (merged), 2 outputs (success / failure).",
    fields: [
      labelField,
      { key: "entitySlug", label: "Bound agent", type: "entity", entityKind: "agents", required: true, section: "required" },
      { key: "goal", label: "Objective", type: "source-picker", required: true, section: "required",
        help: "Pick the upstream node whose text describes what the agent should accomplish." },
      { key: "tool_permissions", label: "Allowed tools", type: "multi-entity", entityKind: "tools", section: "behavior",
        help: "Restrict which tools this agent can call from this step. Empty = use the agent's defaults." },
      { key: "max_iterations", label: "Max iterations", type: "number", section: "behavior", default: 50 },
      { key: "max_duration_seconds", label: "Max duration (seconds)", type: "number", section: "behavior", default: 1800,
        help: "Wallclock cap. 5 min - 4 hr." },
      { key: "max_cost_usd", label: "Max cost (USD)", type: "number", section: "behavior", default: 5 },
      { key: "retry_on_failure", label: "Retry once on failure", type: "boolean", section: "behavior", default: false },
      { key: "memory_scope", label: "Memory scope", type: "select", section: "behavior", default: "agent",
        options: [
          { value: "none",   label: "None (stateless run)" },
          { value: "agent",  label: "Agent memory" },
          { value: "global", label: "Global memory" },
        ] },
      // Branch label rename - power-user only.
      { key: "on_success_branch", label: "Success branch label", type: "text", section: "developer", default: "success" },
      { key: "on_failure_branch", label: "Failure branch label", type: "text", section: "developer", default: "failure" },
      notesField,
    ],
    inputs: [
      { key: "input", label: "input", type: "any" },
    ],
    outputs: [
      { key: "result",  label: "result",  type: "any",     description: "Final assembled agent result (success branch)." },
      { key: "error",   label: "error",   type: "string",  description: "Error message (failure branch)." },
      { key: "run_id",  label: "run_id",  type: "string",  description: "ID of the spawned agent_run row." },
    ],
  },

  // ── Tool ─────────────────────────────────────────────────────────
  tool: {
    title: "Tool",
    description: "Call a registered SandCastles tool. Each argument is a friendly field; the raw JSON sits behind Developer mode.",
    testable: true,
    connectionRules: "1+ inputs (merged), 2 outputs (success / failure).",
    fields: [
      labelField,
      { key: "entitySlug", label: "Bound tool", type: "entity", entityKind: "tools", required: true, section: "required",
        help: "image_generate / doc_create / web_search / file_* / email_* / calendar_* / get_current_datetime / etc." },
      // Arguments are entered as friendly per-row fields, NOT as a raw
      // JSON textarea. Each row is one tool argument; values can be
      // literals or {{trigger.payload.x}} / {{nodeId.field}} templates.
      // Legacy nodes that had a JSON `config` blob auto-populate this
      // field on first open via hydrateFromJson - see Field.tsx.
      { key: "input_mapping", label: "Arguments", type: "kv", section: "required",
        kvHint: { keyLabel: "Argument", valueLabel: "Value or {{var}}" },
        hydrateFromJson: "config",
        help: "One row per tool argument. Use {{trigger.payload.x}} or {{nodeId.field}} to pipe data from upstream nodes." },
      { key: "output_key", label: "Output name (optional)", type: "text", section: "developer",
        placeholder: "result",
        help: "Alias for this tool's output when downstream nodes reference it. Defaults to the node id." },
      { key: "on_error", label: "On error", type: "select", section: "behavior", default: "fail",
        options: [
          { value: "fail",     label: "Fail the run (default)" },
          { value: "continue", label: "Continue with null output" },
          { value: "branch",   label: "Take the failure branch" },
        ] },
      { key: "retry_count", label: "Retries on failure", type: "number", section: "behavior", default: 0 },
      // Developer-only escape hatch. Visible only when Developer Mode
      // is on. Kept on the spec so the executor can still merge a raw
      // JSON blob with the structured Arguments above (mapping wins on
      // key collision - see executor.ts).
      { key: "config", label: "Raw arguments (JSON)", type: "json", section: "developer",
        placeholder: "{\"prompt\": \"a sandcastle\"}",
        help: "Power-user override. Merged with the Arguments above; structured Arguments win on key collisions." },
      notesField,
    ],
    inputs: [
      { key: "input", label: "input", type: "any" },
    ],
    outputs: [
      { key: "result", label: "result", type: "any", description: "Whatever the tool returned (auto-parsed as JSON when possible)." },
      { key: "error",  label: "error",  type: "string", description: "Error message on the failure branch." },
    ],
  },

  // ── MCP ──────────────────────────────────────────────────────────
  mcp: {
    title: "MCP server",
    description: "Invoke a capability hosted by a connected MCP server.",
    connectionRules: "1+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "entitySlug", label: "Bound MCP server", type: "entity", entityKind: "mcp", required: true, section: "required" },
      { key: "tool_name", label: "MCP capability", type: "text", required: true, section: "required",
        placeholder: "memory.search",
        help: "Capability exposed by the MCP server." },
      // Friendly per-argument fields - same pattern as the Tool node.
      // Legacy raw JSON in `config` is hydrated into this on first open.
      { key: "argument_mapping", label: "Arguments", type: "kv", section: "required",
        kvHint: { keyLabel: "Argument", valueLabel: "Value or {{var}}" },
        hydrateFromJson: "config",
        help: "One row per MCP argument. Use {{var}} to pipe data from upstream nodes." },
      // Developer-only escape hatch. Same merge semantics as Tool.config.
      { key: "config", label: "Raw arguments (JSON)", type: "json", section: "developer",
        help: "Power-user override. Merged with Arguments above; structured Arguments win on key collisions." },
      notesField,
    ],
    outputs: [
      { key: "result", label: "result", type: "any" },
    ],
  },

  // ── Skill ────────────────────────────────────────────────────────
  skill: {
    title: "Skill",
    description: "Run a SandCastles skill against the upstream payload.",
    connectionRules: "1+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "entitySlug", label: "Bound skill", type: "entity", entityKind: "skills", required: true, section: "required" },
      { key: "input", label: "Prompt", type: "source-picker", section: "required",
        help: "Pick which upstream node's text becomes the skill's prompt." },
      { key: "input_mapping", label: "Skill inputs", type: "kv", section: "required",
        kvHint: { keyLabel: "Skill input", valueLabel: "Value or {{var}}" },
        help: "One row per declared skill input. Use {{var}} to pipe data from upstream nodes." },
      { key: "output_type", label: "Output type", type: "select", section: "behavior", default: "text",
        options: [
          { value: "text",     label: "Text" },
          { value: "json",     label: "JSON" },
          { value: "markdown", label: "Markdown" },
        ] },
      { key: "chain_mode", label: "Chain mode", type: "select", section: "behavior", default: "once",
        options: [
          { value: "once", label: "Run once (default)" },
          { value: "chain", label: "Chain through downstream skills" },
        ] },
      notesField,
    ],
    outputs: [
      { key: "output", label: "output", type: "any" },
    ],
  },

  // ── Logic family (data.subtype discriminates) ────────────────────
  "logic:condition": {
    title: "Condition",
    description: "Branches the flow. Truthy → 'true' output handle; falsy → 'false'. Build the test with the operator picker, OR drop into a raw expression.",
    testable: true,
    connectionRules: "1 input, 2 outputs (true / false).",
    fields: [
      labelField,
      { key: "expression_builder", label: "Condition", type: "operator-builder", required: true, section: "required",
        help: "Builds a JS expression. The result writes to `expression`." },
      // Raw expression is a power-user override. Belongs in Developer
      // mode, not Advanced - it's the same flavor as raw cron / raw
      // schemas (a literal config string the builder would normally
      // own).
      { key: "expression", label: "Raw expression (overrides builder)", type: "text", section: "developer",
        placeholder: "input.score > 0.5",
        help: "Takes precedence over the builder when set. `input` is upstream payload, `vars` is the workflow context." },
      notesField,
    ],
    inputs: [
      { key: "input", label: "input", type: "any" },
    ],
    outputs: [
      { key: "branch", label: "branch", type: "string", description: "'true' or 'false'." },
      { key: "input",  label: "input",  type: "any",    description: "The upstream value, passed through." },
    ],
  },
  "logic:loop": {
    title: "Loop",
    description: "Iterate over an array from upstream. The downstream subgraph runs once per item. Not yet wired in v1 executor.",
    connectionRules: "1 input, 1 output (per-item).",
    fields: [
      labelField,
      { key: "items_path", label: "Items path", type: "text", required: true, section: "required",
        placeholder: "input.results", help: "Expression resolving to an array." },
      { key: "item_var", label: "Item variable", type: "text", section: "required", default: "item",
        help: "Name to bind each item to inside the loop body." },
      { key: "max_iterations", label: "Max iterations", type: "number", section: "required", default: 100,
        help: "Hard cap. Prevents runaway loops." },
      { key: "parallel", label: "Run iterations in parallel", type: "boolean", section: "behavior", default: false },
      notesField,
    ],
  },
  "logic:wait": {
    title: "Wait",
    description: "Pause the workflow for a duration before continuing.",
    testable: true,
    connectionRules: "1 input, 1 output. Capped at 60s.",
    fields: [
      labelField,
      { key: "seconds", label: "Seconds", type: "number", required: true, section: "required", default: 5 },
      notesField,
    ],
    outputs: [
      { key: "waited_s", label: "waited_s", type: "number" },
      { key: "input",    label: "input",    type: "any" },
    ],
  },

  // ── IO family ────────────────────────────────────────────────────
  "io:http": {
    title: "HTTP request",
    description: "Make an outbound HTTP request. Body and headers are templated with {{var}}.",
    testable: true,
    connectionRules: "1+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "method", label: "Method", type: "select", required: true, section: "required", default: "GET",
        options: ["GET","POST","PUT","PATCH","DELETE"].map((m) => ({ value: m, label: m })) },
      { key: "url", label: "URL", type: "text", required: true, section: "required",
        placeholder: "https://api.example.com/v1/things" },
      { key: "headers", label: "Headers", type: "kv", section: "required",
        kvHint: { keyLabel: "Header", valueLabel: "Value" },
        help: "Templated with {{var}}." },
      { key: "body_format", label: "Body format", type: "select", section: "required", default: "json",
        options: [
          { value: "json",       label: "JSON" },
          { value: "form",       label: "Form-encoded" },
          { value: "raw",        label: "Raw text" },
        ],
        visibleIf: (d) => d.method !== "GET" },
      { key: "body", label: "Request body", type: "multiline", section: "required",
        help: "Sent as-is. Templated. Leave blank for GET.",
        visibleIf: (d) => d.method !== "GET" },
      { key: "auth_credential", label: "Auth (optional)", type: "credential", credentialKind: "any", section: "required",
        help: "Pulls the Authorization header from a connected integration." },
      { key: "timeout_seconds", label: "Timeout (seconds)", type: "number", section: "behavior", default: 30 },
      { key: "retry_count", label: "Retries on failure", type: "number", section: "behavior", default: 0 },
      notesField,
    ],
    outputs: [
      { key: "status", label: "status", type: "number" },
      { key: "ok",     label: "ok",     type: "boolean" },
      { key: "body",   label: "body",   type: "any" },
    ],
  },
  "io:postgres": {
    title: "Postgres query",
    description: "Run a read-only SQL query against the SandCastles database. Mutations rejected.",
    testable: true,
    connectionRules: "1+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "query", label: "SQL", type: "multiline", required: true, section: "required",
        placeholder: "SELECT name FROM agents LIMIT 10",
        help: "SELECT only. Templated with {{var}}; bind values via $1, $2, ..." },
      { key: "params", label: "Bind parameters", type: "string-list", section: "required",
        help: "Each entry maps to $1, $2, ... in the query." },
      notesField,
    ],
    outputs: [
      { key: "rows", label: "rows", type: "array" },
      { key: "row_count", label: "row_count", type: "number" },
    ],
  },
  "io:transform": {
    title: "Transform",
    description: "Map the input via a sandboxed JS expression. No network, no fs.",
    connectionRules: "1 input, 1 output.",
    fields: [
      labelField,
      { key: "input_var", label: "Input variable name", type: "text", section: "required", default: "input",
        help: "What to call the upstream value inside the expression." },
      { key: "expression", label: "Expression", type: "multiline", required: true, section: "required",
        placeholder: "({ score: input.results.length, top: input.results[0] })",
        help: "Returns the new payload." },
      notesField,
    ],
    inputs: [
      { key: "input", label: "input", type: "any" },
    ],
    outputs: [
      { key: "value", label: "value", type: "any", description: "Whatever the expression returned." },
    ],
  },
  "io:webhook": {
    title: "Webhook trigger",
    description: "Workflow entry point fired by an inbound HTTPS POST. Returns its incoming body as the trigger payload.",
    connectionRules: "0 inputs, 1 output. Must be the first node.",
    fields: [
      labelField,
      { key: "path", label: "URL path segment", type: "text", required: true, section: "required",
        placeholder: "my-webhook", help: "Final URL is /v1/webhooks/<path>." },
      { key: "secret", label: "Shared secret (optional)", type: "secret", section: "required",
        help: "If set, inbound calls must send X-SC-Webhook-Secret with this value." },
      // Raw JSON Schema is a developer artifact, not a user-facing field.
      { key: "payload_schema", label: "Expected payload (JSON Schema)", type: "json", section: "developer",
        help: "Optional. Future inbound payload validation will use this schema." },
      notesField,
    ],
    outputs: [
      { key: "payload", label: "payload", type: "object" },
      { key: "headers", label: "headers", type: "object" },
    ],
  },

  // ── File (Prompt B.1) ─────────────────────────────────────────────
  // Read or write files inside the per-run sandbox directory. Every
  // workflow run gets its own sandbox at <WORKSPACE_DIR>/workflow-runs/
  // <runId>/; the file node resolves user-supplied paths against it.
  // Paths are always relative; absolute and traversal paths are
  // rejected. Sandbox is removed on terminal run state (succeeded /
  // failed); paused runs keep their sandbox until they resume.
  "file:read": {
    title: "File read",
    description: "Read a file from the per-run sandbox. Path is relative to the sandbox root; absolute paths and ../ traversal are rejected. Returns the file contents plus byte count.",
    connectionRules: "1 input, 1 output. Upstream input is available for {{var}} templating in the path field.",
    fields: [
      labelField,
      { key: "path", label: "Path", type: "text", required: true, section: "required",
        placeholder: "output.json",
        help: "Relative to the run sandbox. Supports {{var}} templating against upstream input. Absolute paths and ../ traversal are rejected." },
      { key: "encoding", label: "Encoding", type: "select", section: "required",
        options: [
          { value: "utf8",   label: "UTF-8 (text)" },
          { value: "base64", label: "Base64 (binary)" },
        ],
        default: "utf8",
        help: "How to decode the on-disk bytes. base64 returns a base64-encoded string (suitable for piping to a downstream tool); utf8 returns the raw text." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "content", label: "content", type: "string", description: "File contents in the requested encoding." },
      { key: "path",    label: "path",    type: "string", description: "The path read (post-templating)." },
      { key: "bytes",   label: "bytes",   type: "number", description: "Byte length of the returned content. For utf8, equals on-disk file size. For base64, equals the size of the base64-encoded string (~4/3 of the underlying file)." },
    ],
  },
  "file:write": {
    title: "File write",
    description: "Write a file into the per-run sandbox. Path is relative to the sandbox root; absolute paths and ../ traversal are rejected. Parent directories are created as needed.",
    connectionRules: "1 input, 1 output. Content is the upstream input (or extracted via contentPath); the path is the destination.",
    fields: [
      labelField,
      { key: "path", label: "Path", type: "text", required: true, section: "required",
        placeholder: "output.json",
        help: "Relative to the run sandbox. Supports {{var}} templating against upstream input. Absolute paths and ../ traversal are rejected." },
      { key: "encoding", label: "Encoding", type: "select", section: "required",
        options: [
          { value: "utf8",   label: "UTF-8 (text)" },
          { value: "base64", label: "Base64 (binary)" },
        ],
        default: "utf8",
        help: "How to encode the content on disk. base64 expects a base64-encoded string input which is decoded to bytes; utf8 writes the string verbatim." },
      { key: "contentPath", label: "Content path (optional)", type: "text", section: "advanced",
        placeholder: "data.body",
        help: "Path into the upstream input to extract the content from (dot-notation). Leave blank to write the whole upstream input. Non-string values are JSON-stringified before write." },
      { key: "overwrite", label: "Overwrite if exists", type: "boolean", section: "required",
        default: false,
        help: "When false, the write fails if the file already exists. When true, the existing file is replaced." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "path",  label: "path",  type: "string", description: "The path written (post-templating)." },
      { key: "bytes", label: "bytes", type: "number", description: "Byte length of the content written." },
    ],
  },

  // ── Notify ───────────────────────────────────────────────────────
  // Send a Telegram, Discord, or push notification from inside a workflow.
  // Channels reach existing modules (lib/telegram-notify.ts, lib/discord.ts,
  // lib/push.ts).
  "notify:telegram": {
    title: "Telegram",
    description: "Send a message to your Telegram chat. Quiet pings for workflow milestones.",
    connectionRules: "1+ inputs, 1 output (the send acknowledgement).",
    fields: [
      labelField,
      { key: "message", label: "Message", type: "source-picker", required: true, section: "required",
        help: "Pick the upstream node whose text becomes the Telegram message." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "sent",    label: "sent",    type: "boolean", description: "true when Telegram accepted the send." },
      { key: "channel", label: "channel", type: "string",  description: "Always 'telegram' for this node." },
      { key: "message", label: "message", type: "string",  description: "The exact text that was sent." },
    ],
  },
  "notify:discord": {
    title: "Discord",
    description: "Send a message to a Discord channel via the SandCastles bot. The bot must be a member of the target channel.",
    connectionRules: "1+ inputs, 1 output (the send acknowledgement).",
    fields: [
      labelField,
      { key: "channel_id", label: "Channel ID", type: "text", required: true, section: "required",
        help: "The numeric Discord channel ID. Right-click a channel in Discord (with Developer Mode on) → Copy Channel ID." },
      { key: "message", label: "Message", type: "source-picker", required: true, section: "required",
        help: "Pick the upstream node whose text becomes the Discord message. Truncated to 2000 characters." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "sent",       label: "sent",       type: "boolean", description: "true when Discord accepted the send." },
      { key: "channel",    label: "channel",    type: "string",  description: "Always 'discord' for this node." },
      { key: "channel_id", label: "channel_id", type: "string",  description: "The Discord channel that received the message." },
      { key: "message",    label: "message",    type: "string",  description: "The exact text that was sent." },
    ],
  },
  "notify:push": {
    title: "Push notification",
    description: "Send a browser/PWA push notification to subscribed devices.",
    connectionRules: "1+ inputs, 1 output (the send acknowledgement).",
    fields: [
      labelField,
      { key: "title", label: "Title", type: "source-picker", required: true, section: "required",
        help: "The notification's title - pick from upstream or type a static message." },
      { key: "body", label: "Body", type: "source-picker", required: true, section: "required",
        help: "The notification's body text." },
      { key: "url", label: "Open URL (optional)", type: "source-picker", section: "required",
        help: "Where to send the user when they click the notification. Leave blank to do nothing." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "sent",    label: "sent",    type: "boolean", description: "true when the push fanout succeeded." },
      { key: "channel", label: "channel", type: "string",  description: "Always 'push' for this node." },
      { key: "title",   label: "title",   type: "string",  description: "The notification title that was sent." },
      { key: "body",    label: "body",    type: "string",  description: "The notification body that was sent." },
    ],
  },
  // notify:email and notify:dashboard (Prompt B). Soft-fail semantics:
  // unlike telegram/push/discord which throw on send failure, email and
  // dashboard return { sent: false, error } downstream so workflows can
  // branch on delivery rather than abort.
  "notify:email": {
    title: "Email",
    description: "Send an email via the configured SMTP transport. Soft-fails on delivery error: { sent: false, error } downstream.",
    connectionRules: "1+ inputs, 1 output (the send acknowledgement).",
    fields: [
      labelField,
      { key: "to", label: "To", type: "text", required: true, section: "required",
        placeholder: "alice@example.com",
        help: "Recipient email address. Supports {{var}} templating against the upstream input." },
      { key: "subject", label: "Subject", type: "text", required: true, section: "required",
        help: "Email subject line. Supports {{var}} templating." },
      { key: "body", label: "Body", type: "source-picker", required: true, section: "required",
        help: "Email body. Pick from upstream or type a static value. Plain text only." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "sent",        label: "sent",        type: "boolean", description: "true when SMTP accepted the send; false on validation or delivery failure." },
      { key: "channel",     label: "channel",     type: "string",  description: "Always 'email' for this node." },
      { key: "to",          label: "to",          type: "string",  description: "Recipient address used (post-templating)." },
      { key: "subject",     label: "subject",     type: "string",  description: "Subject sent (post-templating)." },
      { key: "deliveredAt", label: "deliveredAt", type: "string",  description: "ISO timestamp of successful send. Absent on failure." },
      { key: "error",       label: "error",       type: "string",  description: "Error message when sent=false. Absent on success." },
    ],
  },
  "notify:dashboard": {
    title: "Dashboard alert",
    description: "Publish an alert to the SandCastles in-app alerts feed via publishAlert. Severity drives sink fan-out (info/warn → dashboard, critical → dashboard + telegram).",
    connectionRules: "1+ inputs, 1 output (the publish acknowledgement).",
    fields: [
      labelField,
      { key: "title", label: "Title (optional)", type: "source-picker", required: false, section: "required",
        help: "Alert title. If omitted, defaults to 'Workflow notify (<node id>)' since the alerts table requires a non-null title." },
      { key: "body", label: "Body", type: "source-picker", required: true, section: "required",
        help: "Alert body text. Pick from upstream or type a static value." },
      { key: "severity", label: "Severity", type: "select", required: true, section: "required",
        options: [
          { value: "info",     label: "Info"     },
          { value: "warn",     label: "Warn"     },
          { value: "critical", label: "Critical (also fires Telegram)" },
        ],
        default: "info",
        help: "Drives sink fan-out per the alert_routes table. Critical also reaches Telegram by default." },
      { key: "dedupeKey", label: "Dedupe key (optional)", type: "text", required: false, section: "advanced",
        placeholder: "workflow-notify:<runId>:<nodeId> (auto)",
        help: "Stable key for 'this is the same alert as before'. Within the dedupe window (1h default), repeat firings bump the occurrence count instead of re-firing sinks. Defaults to a per-node-per-run key if blank." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "sent",        label: "sent",        type: "boolean", description: "true when publishAlert accepted; false on publish failure." },
      { key: "channel",     label: "channel",     type: "string",  description: "Always 'dashboard' for this node." },
      { key: "severity",    label: "severity",    type: "string",  description: "Severity actually used (after defaults)." },
      { key: "dedupeKey",   label: "dedupeKey",   type: "string",  description: "Dedupe key used - either the user value or the per-node-per-run fallback." },
      { key: "deliveredAt", label: "deliveredAt", type: "string",  description: "ISO timestamp of successful publish. Absent on failure." },
      { key: "error",       label: "error",       type: "string",  description: "Error message when sent=false. Absent on success." },
    ],
  },

  // ── Memory ───────────────────────────────────────────────────────
  // CRUD against core_memory + a semantic search over the facts table.
  // Each subtype is its own NodeSpec to keep field forms tight (the
  // canvas type is "memory"; data.subtype discriminates).
  "memory:core-read": {
    title: "Read core memory",
    description: "Read the user's core memory. Leave Key blank to read everything as a list.",
    connectionRules: "0+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "key", label: "Key (optional)", type: "text", section: "required",
        placeholder: "e.g. timezone",
        help: "Read a single key, or leave blank to return every entry." },
      notesField,
    ],
    outputs: [
      { key: "value",   label: "value",   type: "string",  description: "When reading a single key - the stored value, or null if missing." },
      { key: "entries", label: "entries", type: "array",   description: "When reading all - the full list of { key, value, category }." },
      { key: "found",   label: "found",   type: "boolean", description: "true when a single-key read hit something." },
    ],
  },
  "memory:core-write": {
    title: "Save to core memory",
    description: "Write a value into the user's core memory under a chosen key. Overwrites any existing value at that key.",
    connectionRules: "1+ inputs, 1 output (write acknowledgement).",
    fields: [
      labelField,
      { key: "key", label: "Key", type: "text", required: true, section: "required",
        placeholder: "e.g. preferred_genre",
        help: "Identifier for the memory entry. Treat keys like settings names." },
      { key: "value", label: "Value", type: "source-picker", required: true, section: "required",
        help: "Pick the upstream node whose text/value to store under this key." },
      { key: "category", label: "Category", type: "select", section: "required", default: "preference",
        options: [
          { value: "preference", label: "Preference" },
          { value: "fact",       label: "Fact" },
          { value: "task",       label: "Task" },
          { value: "context",    label: "Context" },
          { value: "other",      label: "Other" },
        ] },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "written",  label: "written",  type: "boolean" },
      { key: "key",      label: "key",      type: "string" },
      { key: "value",    label: "value",    type: "string" },
      { key: "category", label: "category", type: "string" },
    ],
  },
  "memory:core-delete": {
    title: "Delete core memory",
    description: "Remove a single core-memory key. Returns whether the key existed.",
    connectionRules: "0+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "key", label: "Key", type: "text", required: true, section: "required",
        placeholder: "e.g. preferred_genre" },
      notesField,
    ],
    outputs: [
      { key: "deleted", label: "deleted", type: "boolean", description: "true if the key existed and was removed." },
      { key: "key",     label: "key",     type: "string" },
    ],
  },
  "memory:facts-search": {
    title: "Search facts",
    description: "Semantic search over the facts table - pgvector + tsvector. Returns the top matches with confidence scores.",
    connectionRules: "1+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "query", label: "Search query", type: "source-picker", required: true, section: "required",
        help: "What to search for. Pick from upstream or type a static query." },
      { key: "limit", label: "Max results", type: "number", section: "behavior", default: 10,
        help: "Cap at 50." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "facts", label: "facts", type: "array",  description: "Array of { subject, predicate, object, confidence }." },
      { key: "count", label: "count", type: "number", description: "Number of facts returned." },
      { key: "query", label: "query", type: "string", description: "The resolved query string." },
    ],
  },

  // ── Image generation ─────────────────────────────────────────────
  // Calls the existing generateImage() helper. Returns a `file` block
  // identical to what the Output node passthrough recognizes - so an
  // Image → Output(image format) chain produces a real PNG/JPG/WebP
  // saved to /workspace/files.
  image: {
    title: "Image",
    description: "Generate an image from a text prompt. Output is a real file the Output node can save anywhere.",
    connectionRules: "0+ inputs, 1 output (the generated file).",
    fields: [
      labelField,
      { key: "prompt", label: "Prompt", type: "source-picker", required: true, section: "required",
        help: "What to draw. Pick from upstream or type a static prompt." },
      { key: "provider", label: "Provider", type: "select", section: "behavior", default: "auto",
        options: [
          { value: "auto",   label: "Auto (best available)" },
          { value: "openai", label: "OpenAI (DALL·E)" },
          { value: "gemini", label: "Gemini (Imagen)" },
        ],
        help: "auto picks whichever provider has credentials configured." },
      { key: "size", label: "Size", type: "select", section: "behavior", default: "1024x1024",
        options: [
          { value: "1024x1024", label: "Square (1024×1024)" },
          { value: "1792x1024", label: "Landscape (1792×1024)" },
          { value: "1024x1792", label: "Portrait (1024×1792)" },
        ] },
      { key: "project_id", label: "Save to project (optional)", type: "text", section: "behavior",
        placeholder: "project UUID - leave blank for chat-scoped",
        help: "When set, the generated image is registered under this project." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "file",     label: "file",     type: "object", description: "{ id, filename, mime_type, size_bytes, storage_path, serve_url }." },
      { key: "prompt",   label: "prompt",   type: "string" },
      { key: "provider", label: "provider", type: "string" },
      { key: "model",    label: "model",    type: "string" },
    ],
  },

  // ── Conversation ─────────────────────────────────────────────────
  // Subtype-discriminated. Append a message to an existing
  // conversation, or read its most recent N messages. Both are direct
  // DB ops on `messages` + `conversations` - no orchestrator turn.
  "conversation:append-message": {
    title: "Append message",
    description: "Append a message into an existing conversation thread.",
    connectionRules: "1+ inputs, 1 output (the inserted row's id + timestamp).",
    fields: [
      labelField,
      { key: "conversation_id", label: "Conversation ID", type: "text", required: true, section: "required",
        placeholder: "UUID of the target conversation",
        help: "Which thread to append to." },
      { key: "role", label: "Role", type: "select", section: "required", default: "user",
        options: [
          { value: "user",      label: "User" },
          { value: "assistant", label: "Assistant" },
          { value: "system",    label: "System" },
        ] },
      { key: "content", label: "Message text", type: "source-picker", required: true, section: "required",
        help: "What to insert. Pick from upstream or type static text." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "message_id",       label: "message_id",       type: "string" },
      { key: "created_at",       label: "created_at",       type: "string" },
      { key: "conversation_id",  label: "conversation_id",  type: "string" },
    ],
  },
  "conversation:read-recent": {
    title: "Read recent messages",
    description: "Read the most recent N messages from a conversation thread, oldest-to-newest.",
    connectionRules: "0+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "conversation_id", label: "Conversation ID", type: "text", required: true, section: "required",
        placeholder: "UUID of the target conversation" },
      { key: "limit", label: "How many", type: "number", section: "required", default: 20,
        help: "Capped at 200." },
      notesField,
    ],
    outputs: [
      { key: "messages", label: "messages", type: "array",  description: "Array of { id, role, content, created_at }." },
      { key: "count",    label: "count",    type: "number" },
      { key: "conversation_id", label: "conversation_id", type: "string" },
    ],
  },

  // ── Wallet gate ──────────────────────────────────────────────────
  // Read the remaining balance for an API provider's wallet (starting +
  // topups - cost_log spend). Either fail the run when below the
  // user-set threshold, or pass through with the balance for downstream
  // branching via a Condition node.
  wallet: {
    title: "Wallet gate",
    description: "Check an API provider's wallet balance. Fail or branch when it falls below a threshold.",
    connectionRules: "0+ inputs, 1 output.",
    fields: [
      labelField,
      { key: "provider", label: "Provider", type: "text", required: true, section: "required",
        placeholder: "openai, anthropic, gemini, openrouter",
        help: "Match the provider_name on your wallet row (case-insensitive)." },
      { key: "min_balance_usd", label: "Minimum balance ($)", type: "number", required: true, section: "required", default: 1,
        help: "Below this, the gate triggers." },
      { key: "on_low", label: "When below threshold", type: "select", section: "required", default: "fail",
        options: [
          { value: "fail",     label: "Fail the run" },
          { value: "continue", label: "Continue (downstream condition can branch on `ok`)" },
        ] },
      notesField,
    ],
    outputs: [
      { key: "provider",      label: "provider",      type: "string" },
      { key: "balance_usd",   label: "balance_usd",   type: "number", description: "Remaining = starting + topups - spend." },
      { key: "threshold_usd", label: "threshold_usd", type: "number" },
      { key: "ok",            label: "ok",            type: "boolean", description: "true when balance >= threshold." },
    ],
  },

  // ── Viewer ───────────────────────────────────────────────────────
  // Pure passthrough - its job is to render the upstream value on the
  // canvas card itself so users see results inline without opening
  // the Run Result panel. The card auto-detects content type:
  //   - text / markdown          → first ~280 chars rendered
  //   - { file: { id, mime } }   → image / video / audio inline player
  //   - object / array           → pretty JSON snippet
  //
  // Has both an input AND an output, so chains keep flowing. The
  // viewer never transforms the value.
  viewer: {
    title: "Viewer",
    description: "Show the upstream value right on the canvas. Auto-detects text, image, video, or JSON.",
    connectionRules: "1 input, 1 output (passthrough - the input flows downstream unchanged).",
    fields: [
      labelField,
      { key: "preview_chars", label: "Text preview length", type: "number", section: "behavior", default: 280,
        help: "How many characters of text to render on the card. Capped at 2000." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any", description: "Anything - auto-detected for rendering." }],
    outputs: [{ key: "value", label: "value", type: "any", description: "The input, passed through unchanged." }],
  },

  // ── Profile ──────────────────────────────────────────────────────
  // Read-only snapshot of the singleton user_profile + user_location
  // rows. Useful as a source for prompts and notifications that need
  // to be personalized without taking a round-trip through the
  // Assistant node.
  profile: {
    title: "User profile",
    description: "Read the user's profile + location for use in downstream prompts.",
    connectionRules: "0+ inputs, 1 output.",
    fields: [
      labelField,
      notesField,
    ],
    outputs: [
      { key: "profile",  label: "profile",  type: "object", description: "{ username, avatar_url, context_verbosity }." },
      { key: "location", label: "location", type: "object", description: "{ label, city, region, country, timezone, latitude, longitude }." },
    ],
  },

  // ── Checkpoint ───────────────────────────────────────────────────
  // Pauses the run when reached. Resume (Continue button on the card)
  // walks downstream from the checkpoint's outgoing edges with the
  // upstream snapshot in scope. No config fields this round - the
  // node is purely a sync-point.
  checkpoint: {
    title: "Checkpoint",
    description: "Pause the run for human review. Click Continue on the card during a paused run to resume execution.",
    connectionRules: "1 input, 1 output. The upstream node's output is captured as the snapshot and re-emitted downstream on resume.",
    fields: [
      labelField,
      // Policy + conditional fields (Prompt A - Gates). NodeInspector
      // renders these automatically with visibleIf gating.
      { key: "policy", label: "Resume policy", type: "select", section: "required",
        default: "manual",
        options: [
          { value: "manual", label: "Manual - pause until Continue is clicked" },
          { value: "auto_when", label: "Auto when - auto-resume if expression is truthy" },
          { value: "timeout", label: "Timeout - auto-resume after N seconds" },
        ],
        help: "How the checkpoint resumes. Manual = the original behavior, paused until a human clicks Continue." },
      { key: "expression", label: "Auto-when expression", type: "text", section: "required",
        visibleIf: (data) => data.policy === "auto_when",
        placeholder: "input.value > 100",
        help: "Evaluated against { input } when the run reaches the checkpoint. Truthy = skip pause; falsy/error = fall through to manual pause. Supported: comparisons, logical, arithmetic, member access (incl. ?.), grouping, literals. NOT supported: arrow functions, template literals, loops." },
      { key: "timeoutSeconds", label: "Timeout (seconds)", type: "number", section: "required",
        visibleIf: (data) => data.policy === "timeout",
        placeholder: "300",
        help: "Auto-resume after this many seconds if no human action. Worst-case fire latency: timeoutSeconds + 60s (KAIROS sweep tick interval)." },
      notesField,
    ],
    outputs: [
      { key: "snapshot", label: "checkpoint output", type: "any", description: "The upstream input, passed through unchanged once the user clicks Continue or the timeout fires." },
    ],
  },

  // ── Group ────────────────────────────────────────────────────────
  // Container that holds child nodes. Prompt 02 landed runtime fan-out;
  // Prompt A - Iterators adds count + condition modes alongside the
  // original array mode.
  group: {
    title: "Group",
    description: "Container that holds child nodes. Drag nodes onto the group to nest them; drag them off to remove. Choose an iteration mode to control how the children fan out.",
    connectionRules: "No connections to/from the group itself. Edges target the children inside it.",
    fields: [
      labelField,
      { key: "iterationMode", label: "Iteration mode", type: "select", section: "required",
        default: "array",
        options: [
          { value: "array", label: "Array - fan out over an array from upstream input" },
          { value: "count", label: "Count - fixed N iterations, integer index passed as input" },
          { value: "condition", label: "Condition - sequential loop with stop expression" },
        ],
        help: "How to determine iterations." },
      { key: "concurrency", label: "Concurrency", type: "number", section: "required",
        default: 1,
        visibleIf: (data) => data.iterationMode !== "condition",
        help: "How many child instances to run in parallel. 1 = strict sequential. Ignored in condition mode (which forces sequential)." },
      { key: "inputArrayPath", label: "Input array path", type: "text", section: "required",
        placeholder: "$.items",
        visibleIf: (data) => !data.iterationMode || data.iterationMode === "array",
        help: "JSONPath into the upstream payload pointing at the array to fan out over." },
      { key: "iterationCount", label: "Iteration count", type: "number", section: "required",
        visibleIf: (data) => data.iterationMode === "count",
        placeholder: "5",
        help: "Fixed N iterations. The integer index (0..N-1) is passed as per-instance input." },
      { key: "iterationCondition", label: "Iteration condition", type: "text", section: "required",
        visibleIf: (data) => data.iterationMode === "condition",
        placeholder: "index < 10 && previousOutputs[index-1]?.done !== true",
        help: "Evaluated per iteration against { input, index, previousOutputs }. Truthy runs the iteration and stops on falsy. Supported: comparisons, logical, arithmetic, member access (incl. ?.), grouping, literals. NOT supported: arrow functions, template literals, loops." },
      { key: "maxIterations", label: "Max iterations cap", type: "number", section: "advanced",
        default: 1000,
        visibleIf: (data) => data.iterationMode === "condition",
        help: "Hard cap for condition mode. On cap-breach the group resolves succeeded with completed instances so far and logs a warning. No silent infinite loops." },
      notesField,
    ],
  },

  // ── Workflow invoke (Prompt C) ───────────────────────────────────
  // Spawn a child workflow run from inside a parent. Parent blocks
  // until child terminates. Child failure cascades to parent.
  "workflow:invoke": {
    title: "Invoke Workflow",
    description: "Spawn a child workflow run; the parent blocks until the child terminates. Child failure cascades to parent.",
    connectionRules: "1 input (passed as the child's trigger payload), 1 output (the child's final output).",
    fields: [
      labelField,
      { key: "targetWorkflowId", label: "Target workflow", type: "entity",
        entityKind: "workflows", required: true, section: "required",
        help: "Pick the workflow to invoke. Its trigger receives this node's upstream input as its payload." },
      { key: "maxDepth", label: "Max nesting depth", type: "number", section: "advanced",
        default: 5,
        help: "Safety cap on recursive sub-workflow nesting. Walks parent_run_id via recursive CTE before each invocation; throws if exceeded." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "output", label: "child output", type: "any", description: "The child workflow's final output (whatever its output node produced)." },
    ],
  },

  // ── Reflect (Prompt C) ───────────────────────────────────────────
  // Two-call self-critique mirroring chat.ts:1126.
  "reflect:apply": {
    title: "AI Reflect",
    description: "Two-call self-critique: produces a structured reflection (Self-Grade / Issues / Improvement Plan markdown) and a rewritten version. Mirrors the chat-button AI Reflect pattern.",
    connectionRules: "1 input (the content to reflect on), 1 output ({ reflection, improved } object).",
    fields: [
      labelField,
      { key: "contentPath", label: "Content path (optional)", type: "text", section: "advanced",
        placeholder: "data.summary",
        help: "Path into the upstream input to extract the content from (dot-notation). Leave blank to use the whole upstream input. Non-string values are JSON-stringified." },
      { key: "model", label: "Model", type: "model", section: "behavior",
        help: "Optional model override. Defaults to claude-sonnet-4-6 (the chat-button reflect default)." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "reflection", label: "reflection", type: "string", description: "Structured markdown with Self-Grade, Issues Identified, and Improvement Plan sections. Parse the Improvement Plan downstream if you need a structured list of fixes." },
      { key: "improved",   label: "improved",   type: "string", description: "The rewritten content applying every fix from the Improvement Plan. Stands alone, no preamble." },
    ],
  },

  // ── Emit alert (Prompt C) ────────────────────────────────────────
  // Workflow-detected condition → KAIROS alerts feed. Workflow-level
  // dedupe (across runs) - repeated emissions consolidate.
  "alert:emit": {
    title: "Emit Alert",
    description: "Publish a workflow-detected condition to the KAIROS alerts dashboard. Workflow-level dedupe (across runs) - distinct from notify:dashboard's per-run notification.",
    connectionRules: "1+ inputs, 1 output (publish acknowledgement).",
    fields: [
      labelField,
      { key: "title", label: "Title", type: "text", required: true, section: "required",
        help: "Alert title. Supports {{var}} templating against upstream input." },
      { key: "body", label: "Body", type: "text", required: true, section: "required",
        placeholder: "{{input}}",
        help: "Alert body. Supports {{var}} templating." },
      { key: "severity", label: "Severity", type: "select", required: true, section: "required",
        options: [
          { value: "info",     label: "Info"     },
          { value: "warn",     label: "Warn"     },
          { value: "critical", label: "Critical (also fires Telegram)" },
        ],
        default: "warn",
        help: "Drives sink fan-out per the alert_routes table." },
      { key: "dedupeKey", label: "Dedupe key (optional)", type: "text", section: "advanced",
        placeholder: "workflow-emit:<workflowId>:<nodeId> (auto)",
        help: "Stable key for 'this is the same condition as before'. Within the dedupe window (1h default), repeat emissions bump the occurrence count instead of re-firing sinks. Defaults to workflow-level key (different from notify:dashboard's per-run default). Supports {{var}} templating." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "emitted",   label: "emitted",   type: "boolean", description: "true when publishAlert accepted; false on publish failure (soft-fail)." },
      { key: "severity",  label: "severity",  type: "string",  description: "Severity used (after defaults)." },
      { key: "dedupeKey", label: "dedupeKey", type: "string",  description: "Dedupe key used - user-supplied or workflow-level fallback." },
      { key: "error",     label: "error",     type: "string",  description: "Error message when emitted=false. Absent on success." },
    ],
  },

  // ── Sandbox exec (Prompt C) ──────────────────────────────────────
  // Run code in the Layer 5 sandbox (Docker subcontainer via
  // tools/code-execute.ts). Read-only workspace mount; write outputs
  // downstream via file:write.
  "sandbox:exec": {
    title: "Run Code",
    description: "Execute code in an isolated Docker sandbox. Workspace mounted READ-ONLY (network=none, memory 512MB, max 60s). To persist outputs, return them from the code and write via a downstream file:write node.",
    connectionRules: "1 input (available as the upstream JSON; the sandbox process reads it however the language convention dictates), 1 output ({ success, result, error?, duration_ms, language }).",
    fields: [
      labelField,
      { key: "language", label: "Language", type: "select", required: true, section: "required",
        options: [
          { value: "python",     label: "Python 3.12"  },
          { value: "javascript", label: "JavaScript (Node 22)" },
          { value: "bash",       label: "Bash" },
        ],
        default: "python",
        help: "Runtime. Selected from the existing Layer 5 supported languages." },
      { key: "code", label: "Code", type: "multiline", required: true, section: "required",
        placeholder: "print('hello')",
        help: "Code runs in isolated sandbox with READ-ONLY access to the per-run workspace at /workspace/workflow-runs/<runId>/. To persist outputs, return them as the node's output and write via a downstream file:write node." },
      { key: "timeoutSeconds", label: "Timeout (s)", type: "number", section: "behavior",
        default: 30,
        help: "Maximum execution time. Capped at 60s by the runner." },
      notesField,
    ],
    inputs: [{ key: "input", label: "input", type: "any" }],
    outputs: [
      { key: "success",     label: "success",     type: "boolean", description: "true when the sandbox process exited cleanly (exit code 0) within the timeout." },
      { key: "result",      label: "result",      type: "string",  description: "Merged stdout + stderr from the sandbox process." },
      { key: "error",       label: "error",       type: "string",  description: "Error message on success=false. Absent on success." },
      { key: "duration_ms", label: "duration_ms", type: "number",  description: "Wall-clock execution time in milliseconds." },
      { key: "language",    label: "language",    type: "string",  description: "Echoed back for downstream context." },
    ],
  },
}

// ── Helpers ─────────────────────────────────────────────────────────

/** Returns the spec for a node, picking the (type, subtype) variant
 *  if available, falling back to the bare type, or null. */
export function specFor(nodeType: string, subtype?: string): NodeSpec | null {
  // Canonicalize the canvas-only `workflowOutput` alias to `output` so
  // both names hit the same spec. Without this the inspector would
  // render the Output node from a stub (label + notes only).
  const canonical = nodeType === "workflowOutput" ? "output" : nodeType
  if (subtype) {
    const k = `${canonical}:${subtype}`
    if (NODE_SPECS[k]) return NODE_SPECS[k]
  }
  return NODE_SPECS[canonical] ?? null
}

/** Returns the keys of required fields the user has not filled in.
 *  Skips fields whose `visibleIf` returns false (a required webhook
 *  path field doesn't count when mode = manual). */
export function missingRequired(spec: NodeSpec, data: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const f of spec.fields) {
    if (!f.required) continue
    if (f.visibleIf && !f.visibleIf(data)) continue
    const v = data[f.key]
    const empty = isEmpty(v, f.type)
    if (empty) out.push(f.key)
  }
  return out
}

function isEmpty(v: unknown, type: FieldType): boolean {
  if (v === undefined || v === null) return true
  if (type === "schedule-builder") {
    if (typeof v !== "object") return true
    const s = v as Record<string, unknown>
    return !s.repeat
  }
  if (typeof v === "string") return v.trim() === ""
  if (type === "kv") return !v || (typeof v === "object" && Object.keys(v as object).length === 0)
  if (type === "string-list") return !Array.isArray(v) || v.length === 0
  if (type === "multi-entity") return !Array.isArray(v) || v.length === 0
  // The inputs-builder is never required-empty - having zero inputs is
  // a valid "no parameters" state. Per-row validity is handled inside
  // the renderer + validation walker.
  if (type === "inputs-builder") return false
  // source-picker stores either a templated string ("{{vars[...]...}}")
  // or - for legacy / dev-mode - an arbitrary string. Empty/whitespace
  // means the user hasn't picked a source yet.
  if (type === "source-picker") return typeof v !== "string" || v.trim() === ""
  return false
}

/** Group fields by section in canonical render order. */
export function fieldsBySection(spec: NodeSpec): Record<FieldSection, FieldSpec[]> {
  const out: Record<FieldSection, FieldSpec[]> = {
    required: [], inputs: [], outputs: [], behavior: [], advanced: [], developer: [],
  }
  for (const f of spec.fields) {
    const sec: FieldSection = f.section ?? (f.required ? "required" : "advanced")
    out[sec].push(f)
  }
  return out
}
