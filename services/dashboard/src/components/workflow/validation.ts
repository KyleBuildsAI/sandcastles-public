/**
 * Workflow validation - pure graph walker that catches the issues
 * the inspector's per-field paint can't:
 *
 *   - no trigger at all
 *   - no output node (warning, not error)
 *   - missing required fields per node-spec (errors)
 *   - tool node without entitySlug
 *   - assistant node without input or model
 *   - condition node with only one branch connected
 *   - loop node without a max-iterations cap
 *   - disconnected required nodes
 *   - broken {{var}} references (best-effort)
 *
 * Returned by validateGraph(); rendered by ValidationPanel; consumed
 * by the Run button. Click an issue to focus the offending node.
 */
import type { Node, Edge } from "@xyflow/react"
import { specFor, missingRequired, type WorkflowInput } from "./node-specs"
import { validateSchedule, type Schedule } from "./schedule"

export type IssueSeverity = "error" | "warning"

export interface ValidationIssue {
  severity: IssueSeverity
  /** Node id when the issue is node-scoped, null when graph-scoped. */
  nodeId: string | null
  /** Field key when the issue is field-scoped. */
  fieldKey?: string
  message: string
}

export interface ValidationResult {
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  /** Set of node ids that have at least one error (used by Workflows.tsx
   *  to paint the ring red). */
  errorNodeIds: Set<string>
}

export function validateGraph(nodes: Node[], edges: Edge[]): ValidationResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []

  // ── Graph-level checks ─────────────────────────────────────────────

  const triggers = nodes.filter((n) => n.type === "trigger")
  if (triggers.length === 0) {
    errors.push({ severity: "error", nodeId: null, message: "Workflow has no Trigger node. Drag one from the palette to mark the entry point." })
  } else if (triggers.length > 1) {
    warnings.push({ severity: "warning", nodeId: null, message: `${triggers.length} Trigger nodes - only one fires per run.` })
  }

  const outputs = nodes.filter((n) => n.type === "output" || n.type === "workflowOutput")
  if (outputs.length === 0) {
    warnings.push({ severity: "warning", nodeId: null, message: "No Output node - the run result will be the last node's output." })
  }

  // ── Per-node checks ────────────────────────────────────────────────

  for (const node of nodes) {
    const data = (node.data ?? {}) as Record<string, unknown>
    const subtype = typeof data.subtype === "string" ? data.subtype : undefined
    const spec = specFor(node.type ?? "", subtype)
    if (!spec) continue

    // Generic missing-required field walk.
    for (const key of missingRequired(spec, data)) {
      const f = spec.fields.find((x) => x.key === key)
      errors.push({
        severity: "error",
        nodeId: node.id,
        fieldKey: key,
        message: `${node.type}${subtype ? ":" + subtype : ""} - missing required: ${f?.label ?? key}`,
      })
    }

    // ── Trigger-specific friendly checks ────────────────────────────
    // The trigger is the entry point and the most user-facing node, so
    // we go beyond raw "missing required" and write actionable, plain-
    // English issues per mode.
    if (node.type === "trigger") {
      const mode = typeof data.mode === "string" ? data.mode : "manual"

      // Schedule mode
      if (mode === "schedule") {
        const sb = data.schedule_builder as Schedule | undefined
        if (sb && typeof sb === "object") {
          if (!sb.start_time) {
            errors.push({ severity: "error", nodeId: node.id, fieldKey: "schedule_builder", message: "Choose a start time." })
          }
          if (sb.repeat === "weekly" && (!sb.weekly_days || sb.weekly_days.length === 0)) {
            errors.push({ severity: "error", nodeId: node.id, fieldKey: "schedule_builder", message: "Pick at least one day of the week." })
          }
          const err = validateSchedule(sb)
          if (err) {
            errors.push({ severity: "error", nodeId: node.id, fieldKey: "schedule_builder", message: err })
          }
        } else if (!data.schedule || typeof data.schedule !== "string" || (data.schedule as string).trim() === "") {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "schedule_builder", message: "Trigger is set to Schedule but no time is configured. Pick a start date and time." })
        }
      }

      // Webhook mode
      if (mode === "webhook") {
        const path = typeof data.webhook_path === "string" ? data.webhook_path.trim() : ""
        if (path && !/^[a-z0-9][a-z0-9-_/]*$/i.test(path)) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "webhook_path", message: "Webhook URL path can only contain letters, numbers, hyphens, underscores, and slashes." })
        }
      }

      // Workflow inputs builder - per-row sanity. Empty list is fine.
      const inputs = Array.isArray(data.inputs) ? (data.inputs as WorkflowInput[]) : []
      const seenNames = new Set<string>()
      for (const input of inputs) {
        if (!input || typeof input !== "object" || typeof input.name !== "string") continue
        const trimmed = input.name.trim()
        if (!trimmed) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "inputs", message: "A workflow input has no name. Give every input a name or remove it." })
          continue
        }
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmed)) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "inputs", message: `Input "${trimmed}" - use letters, numbers, and underscores only. Must start with a letter or underscore.` })
        }
        if (seenNames.has(trimmed)) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "inputs", message: `Duplicate input name "${trimmed}" - rename one.` })
        }
        seenNames.add(trimmed)
        if (input.required && !input.example && !input.default) {
          warnings.push({ severity: "warning", nodeId: node.id, fieldKey: "inputs", message: `Required input "${trimmed}" has no example value - Test trigger won't have anything to send.` })
        }
      }
    }

    // ── Output node - file-format validation ────────────────────────
    if (node.type === "output" || node.type === "workflowOutput") {
      const outputKind = typeof data.output_kind === "string" ? data.output_kind.toLowerCase() : ""
      const format = typeof data.format === "string" ? data.format.toLowerCase().trim() : ""
      const fileName = typeof data.file_name === "string" ? data.file_name.trim() : ""

      // Category × format compatibility table - must match the
      // visibleIf gates on the format dropdowns in node-specs.ts.
      const VALID_FORMATS_PER_KIND: Record<string, string[]> = {
        document:   ["txt", "md", "html", "docx", "pdf"],
        data:       ["xlsx", "csv", "tsv", "json", "yaml", "xml"],
        image:      ["png", "jpg", "jpeg", "webp", "svg", "gif"],
        audio:      ["mp3", "wav", "m4a"],
        video:      ["mp4", "mov", "webm"],
        archive:    ["zip"],
        run_result: [],
      }

      if (!outputKind) {
        errors.push({ severity: "error", nodeId: node.id, fieldKey: "output_kind", message: "Choose what kind of file to create." })
      } else if (outputKind !== "run_result") {
        const allowed = VALID_FORMATS_PER_KIND[outputKind] ?? []
        if (!format) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "format", message: "Pick a file format." })
        } else if (allowed.length > 0 && !allowed.includes(format)) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "format", message: `Format .${format} doesn't match Output type "${outputKind}". Pick a format from the dropdown.` })
        }

        if (!fileName) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "file_name", message: "Add a file name (the extension is added automatically)." })
        } else if (format && /\.[a-z0-9]+$/i.test(fileName)) {
          const expected = ["jpg", "jpeg"].includes(format) ? "(.jpg or .jpeg)" : `(.${format})`
          const ok = ["jpg", "jpeg"].includes(format)
            ? /\.(jpg|jpeg)$/i.test(fileName)
            : new RegExp(`\\.${format}$`, "i").test(fileName)
          if (!ok) {
            errors.push({ severity: "error", nodeId: node.id, fieldKey: "file_name", message: `File name must end in ${expected} (or have no extension).` })
          }
        }
      }

      // Per-format source checks
      if (outputKind === "document" && (format === "docx" || format === "pdf")) {
        const title = typeof data.document_title === "string" ? data.document_title.trim() : ""
        if (!title) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "document_title", message: `Give the ${format.toUpperCase()} document a title.` })
        }
      }
      if (outputKind === "document") {
        const source = typeof data.source_content === "string" ? data.source_content.trim() : ""
        if (!source) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "source_content", message: "Choose the content for this document." })
        }
      }

      if (outputKind === "data" && format === "xlsx") {
        const sheetName = typeof data.sheet_name === "string" ? data.sheet_name.trim() : ""
        if (!sheetName) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "sheet_name", message: "Give the Excel sheet a name." })
        } else if (sheetName.length > 31) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "sheet_name", message: "Sheet name must be 31 characters or fewer (Excel limit)." })
        }
      }
      if (outputKind === "data") {
        const source = typeof data.source_data === "string" ? data.source_data.trim() : ""
        if (!source) {
          const tabular = ["xlsx", "csv", "tsv"].includes(format)
          errors.push({
            severity: "error",
            nodeId: node.id,
            fieldKey: "source_data",
            message: tabular ? "Choose table data for this spreadsheet." : "Choose the source value to export.",
          })
        } else if (!/\{\{[^}]+\}\}/.test(source) && !source.startsWith("[") && !source.startsWith("{")) {
          warnings.push({ severity: "warning", nodeId: node.id, fieldKey: "source_data", message: "Source data should reference an upstream node, e.g. {{toolNodeId.rows}}." })
        }
        const cols = data.columns
        if (cols && typeof cols === "object" && !Array.isArray(cols)) {
          for (const [header, sourcePath] of Object.entries(cols as Record<string, unknown>)) {
            if (!header.trim()) {
              errors.push({ severity: "error", nodeId: node.id, fieldKey: "columns", message: "A column has no header - name every column or remove the row." })
            }
            if (typeof sourcePath !== "string" || !sourcePath.trim()) {
              warnings.push({ severity: "warning", nodeId: node.id, fieldKey: "columns", message: `Column "${header}" has no source field - it will render empty.` })
            }
          }
        }
      }

      if (["image", "audio", "video"].includes(outputKind)) {
        const source = typeof data.source_data === "string" ? data.source_data.trim() : ""
        if (!source) {
          const noun = outputKind === "image" ? "image" : outputKind === "audio" ? "audio" : "video"
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "source_data", message: `Choose the upstream node that produces the ${noun}.` })
        } else if (!/\{\{[^}]+\}\}/.test(source)) {
          warnings.push({ severity: "warning", nodeId: node.id, fieldKey: "source_data", message: `Source media should reference an upstream node, e.g. {{nodeId.file}}.` })
        }
      }

      if (outputKind === "archive" && format === "zip") {
        const files = data.zip_files
        const includeAll = data.zip_include_run_files === true
        const hasMap = files && typeof files === "object" && !Array.isArray(files) && Object.keys(files as Record<string, unknown>).length > 0
        if (!hasMap && !includeAll) {
          errors.push({ severity: "error", nodeId: node.id, fieldKey: "zip_files", message: "Add at least one file to the archive, or enable Include all run files." })
        }
        if (hasMap) {
          for (const [path, ref] of Object.entries(files as Record<string, unknown>)) {
            if (!path.trim()) {
              errors.push({ severity: "error", nodeId: node.id, fieldKey: "zip_files", message: "An archive entry has no path - name every entry or remove the row." })
            }
            if (typeof ref !== "string" || !ref.trim()) {
              warnings.push({ severity: "warning", nodeId: node.id, fieldKey: "zip_files", message: `Archive entry "${path}" has no source - it will be empty.` })
            }
          }
        }
      }
    }

    // Condition: both branches must be connected.
    if (node.type === "logic" && subtype === "condition") {
      const trueOut  = edges.some((e) => e.source === node.id && e.sourceHandle === "true")
      const falseOut = edges.some((e) => e.source === node.id && e.sourceHandle === "false")
      if (!trueOut)  errors.push({ severity: "error", nodeId: node.id, message: "Condition node missing connection on the TRUE branch." })
      if (!falseOut) errors.push({ severity: "error", nodeId: node.id, message: "Condition node missing connection on the FALSE branch." })
    }

    // Loop: must have a max-iterations cap.
    if (node.type === "logic" && subtype === "loop") {
      const cap = Number(data.max_iterations ?? 0)
      if (!cap || cap < 1) {
        errors.push({ severity: "error", nodeId: node.id, fieldKey: "max_iterations", message: "Loop node needs a positive Max iterations cap." })
      } else if (cap > 1000) {
        warnings.push({ severity: "warning", nodeId: node.id, fieldKey: "max_iterations", message: `Loop cap is ${cap} - confirm this is intentional.` })
      }
    }

    // ── Notify / Memory friendly messages ──────────────────────────
    if (node.type === "notify") {
      if (subtype === "telegram") {
        const msg = typeof data.message === "string" ? data.message.trim() : ""
        if (!msg) errors.push({ severity: "error", nodeId: node.id, fieldKey: "message", message: "Pick the message to send to Telegram." })
      }
      if (subtype === "push") {
        const title = typeof data.title === "string" ? data.title.trim() : ""
        const body  = typeof data.body  === "string" ? data.body.trim()  : ""
        if (!title) errors.push({ severity: "error", nodeId: node.id, fieldKey: "title", message: "Add a title for the push notification." })
        if (!body)  errors.push({ severity: "error", nodeId: node.id, fieldKey: "body",  message: "Add a body for the push notification." })
      }
    }

    if (node.type === "image") {
      const prompt = typeof data.prompt === "string" ? data.prompt.trim() : ""
      if (!prompt) errors.push({ severity: "error", nodeId: node.id, fieldKey: "prompt", message: "Pick the prompt for the image - what should it draw?" })
    }

    if (node.type === "conversation") {
      const convId = typeof data.conversation_id === "string" ? data.conversation_id.trim() : ""
      if (!convId) {
        errors.push({ severity: "error", nodeId: node.id, fieldKey: "conversation_id", message: "Add the conversation ID to act on." })
      } else if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(convId)) {
        warnings.push({ severity: "warning", nodeId: node.id, fieldKey: "conversation_id", message: "Conversation ID should be a UUID - double-check the value." })
      }
      if (subtype === "append-message") {
        const content = typeof data.content === "string" ? data.content.trim() : ""
        if (!content) errors.push({ severity: "error", nodeId: node.id, fieldKey: "content", message: "Pick the message text to append." })
      }
    }

    if (node.type === "wallet") {
      const provider = typeof data.provider === "string" ? data.provider.trim() : ""
      if (!provider) errors.push({ severity: "error", nodeId: node.id, fieldKey: "provider", message: "Pick which provider's wallet to check (openai, anthropic, gemini, ...)." })
      const min = Number(data.min_balance_usd)
      if (!isFinite(min) || min < 0) errors.push({ severity: "error", nodeId: node.id, fieldKey: "min_balance_usd", message: "Set a minimum balance in dollars (≥ 0)." })
    }

    if (node.type === "memory") {
      if (subtype === "core-write") {
        const key = typeof data.key === "string" ? data.key.trim() : ""
        const val = typeof data.value === "string" ? data.value.trim() : ""
        if (!key) errors.push({ severity: "error", nodeId: node.id, fieldKey: "key", message: "Give this memory entry a key (e.g. preferred_genre)." })
        if (!val) errors.push({ severity: "error", nodeId: node.id, fieldKey: "value", message: "Pick the value to save into core memory." })
      }
      if (subtype === "core-delete") {
        const key = typeof data.key === "string" ? data.key.trim() : ""
        if (!key) errors.push({ severity: "error", nodeId: node.id, fieldKey: "key", message: "Choose which key to delete." })
      }
      if (subtype === "facts-search") {
        const q = typeof data.query === "string" ? data.query.trim() : ""
        if (!q) errors.push({ severity: "error", nodeId: node.id, fieldKey: "query", message: "Pick a search query." })
      }
    }

    // Disconnected required: every non-trigger non-webhook needs at
    // least one inbound edge; every non-output needs at least one
    // outbound edge.
    const isEntry = node.type === "trigger" || (node.type === "io" && subtype === "webhook")
    const isExit  = node.type === "output" || node.type === "workflowOutput"
    const inCount  = edges.filter((e) => e.target === node.id).length
    const outCount = edges.filter((e) => e.source === node.id).length

    if (!isEntry && inCount === 0) {
      errors.push({ severity: "error", nodeId: node.id, message: `${labelOf(node)} has no inbound connection - it will never run.` })
    }
    if (!isExit && outCount === 0) {
      warnings.push({ severity: "warning", nodeId: node.id, message: `${labelOf(node)} has no outbound connection - its output goes nowhere.` })
    }

    // {{var}} reference check - scan templated string fields for refs
    // to upstream node ids that don't exist in the current graph.
    const upstreamIds = new Set(nodes.map((n) => n.id))
    for (const f of spec.fields) {
      if (f.type !== "text" && f.type !== "multiline") continue
      const v = data[f.key]
      if (typeof v !== "string") continue
      const refs = Array.from(v.matchAll(/\{\{\s*([\w.-]+)/g)).map((m) => m[1].split(".")[0])
      for (const ref of refs) {
        if (ref === "trigger" || ref === "input" || ref === "vars" || ref === "payload") continue
        if (!upstreamIds.has(ref)) {
          warnings.push({
            severity: "warning",
            nodeId: node.id,
            fieldKey: f.key,
            message: `${labelOf(node)} - {{${ref}}} references an unknown node id.`,
          })
        }
      }
    }
  }

  const errorNodeIds = new Set<string>()
  for (const e of errors) if (e.nodeId) errorNodeIds.add(e.nodeId)

  return { errors, warnings, errorNodeIds }
}

function labelOf(node: Node): string {
  const data = (node.data ?? {}) as Record<string, unknown>
  const lbl = typeof data.label === "string" && data.label ? data.label : node.type ?? "node"
  return lbl
}
