/**
 * Single field renderer for the NodeInspector. Switches on FieldSpec.type
 * and produces the right control. Extracted from Workflows.tsx to keep
 * the page file focused on the canvas/editor wiring.
 *
 * New control types in this file (PR A - node configuration depth):
 *   - kv               key-value rows (Headers, Args, Mappings)
 *   - string-list      chip-style list of strings
 *   - multi-entity     multi-select from /v1/{tools|agents|...}
 *   - operator-builder condition: left + operator + right (writes to `expression`)
 *
 * The originals (text / multiline / number / boolean / select / json /
 * credential / entity / model / secret) are unchanged behaviorally -
 * they're just collected here.
 */
import { useMemo, useEffect, useState } from "react"
import { Plus, X as XIcon, Calendar as CalendarIcon, Clock as ClockIcon, Repeat as RepeatIcon, ChevronDown, ChevronRight, Wrench } from "../../components/lucide"
import type { Node, Edge } from "@xyflow/react"
import type { FieldSpec, WorkflowInput, WorkflowInputType } from "./node-specs"
import { specFor } from "./node-specs"
import { CredentialPicker } from "./CredentialPicker"
import {
  type Schedule, type RepeatMode,
  defaultSchedule, scheduleToCron, describeSchedule, validateSchedule, cronToSchedule,
  COMMON_TIMEZONES, DAY_OF_WEEK_LABELS, detectBrowserTimezone,
} from "./schedule"

export interface EntityItem { id: string; name: string; slug: string }

export interface EntityResolvers {
  assistants?: EntityItem[]
  agents?: EntityItem[]
  tools?: EntityItem[]
  mcp?: EntityItem[]
  skills?: EntityItem[]
  models?: EntityItem[]
  workflows?: EntityItem[]
}

const OPERATOR_OPTIONS: Array<{ value: string; label: string; expr: (l: string, r: string) => string }> = [
  { value: "==",    label: "equals",            expr: (l, r) => `${l} == ${r}` },
  { value: "!=",    label: "not equal to",      expr: (l, r) => `${l} != ${r}` },
  { value: ">",     label: "greater than",      expr: (l, r) => `${l} > ${r}` },
  { value: ">=",    label: "≥",                 expr: (l, r) => `${l} >= ${r}` },
  { value: "<",     label: "less than",         expr: (l, r) => `${l} < ${r}` },
  { value: "<=",    label: "≤",                 expr: (l, r) => `${l} <= ${r}` },
  { value: "in",    label: "contains",          expr: (l, r) => `String(${l}).includes(${r})` },
  { value: "truthy", label: "is truthy",        expr: (l) => `!!(${l})` },
  { value: "falsy", label: "is falsy",          expr: (l) => `!(${l})` },
  { value: "null",  label: "is null/undefined", expr: (l) => `${l} == null` },
]

export interface GraphContext {
  /** All nodes in the current workflow - used by source-picker to list
   *  available upstream sources. */
  nodes: Node[]
  /** All edges - used to filter the picker to nodes the executor will
   *  actually have run by the time this node fires. */
  edges: Edge[]
  /** The id of the node whose inspector is open. The picker excludes
   *  this node and any downstream descendants from its dropdown. */
  currentNodeId: string
  /** Per-user Developer Mode toggle. When true, the source-picker
   *  exposes a raw-template escape hatch for advanced expressions the
   *  picker can't represent. */
  developerMode: boolean
}

export function Field({ field, value, isMissing, entityResolvers, allData, onChange, graph }: {
  field: FieldSpec
  value: unknown
  isMissing: boolean
  entityResolvers: EntityResolvers
  /** Full node.data - used for visibleIf gating and operator-builder ↔ expression coupling. */
  allData: Record<string, unknown>
  onChange: (v: unknown, extra?: Record<string, unknown>) => void
  /** Graph context for fields that need to know about other nodes
   *  (currently: source-picker). Optional so existing callers don't
   *  break - when missing, source-picker falls back to a textarea. */
  graph?: GraphContext
}) {
  // Hide gated fields. Required-ness for hidden fields is separately
  // skipped in missingRequired().
  if (field.visibleIf && !field.visibleIf(allData)) return null

  const ringCls = isMissing ? "border-red-500/60" : "border-sc-border-strong"
  const labelEl = (
    <label className="text-[10px] text-sc-dim uppercase tracking-wide block mb-1">
      {field.label}{field.required && <span className="text-red-400 ml-0.5">*</span>}
    </label>
  )
  const helpEl = field.help ? <p className="text-[10px] text-sc-meta mt-1 leading-snug">{field.help}</p> : null

  // ── Primitive types ───────────────────────────────────────────────

  if (field.type === "text" || field.type === "secret") {
    const v = (value ?? field.default ?? "") as string
    return (
      <div>
        {labelEl}
        <input
          type={field.type === "secret" ? "password" : "text"}
          value={typeof v === "string" || typeof v === "number" ? String(v) : ""}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder}
          className={`w-full bg-sc-elevated border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright`}
        />
        {helpEl}
      </div>
    )
  }
  if (field.type === "multiline") {
    const v = (value ?? field.default ?? "") as string
    return (
      <div>
        {labelEl}
        <textarea
          value={typeof v === "string" ? v : ""}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder}
          rows={4}
          className={`w-full bg-sc-elevated border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright font-mono`}
        />
        {helpEl}
      </div>
    )
  }
  if (field.type === "number") {
    const v = (value ?? field.default ?? "") as number | string
    return (
      <div>
        {labelEl}
        <input
          type="number"
          value={typeof v === "number" || typeof v === "string" ? String(v) : ""}
          onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
          className={`w-full bg-sc-elevated border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright`}
        />
        {helpEl}
      </div>
    )
  }
  if (field.type === "boolean") {
    return (
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" checked={!!value}
          onChange={(e) => onChange(e.target.checked)}
          className="accent-blue-500" />
        <span className="text-xs text-sc-text-bright">{field.label}</span>
      </label>
    )
  }
  if (field.type === "select") {
    const v = (value ?? field.default ?? "") as string
    return (
      <div>
        {labelEl}
        <select
          value={typeof v === "string" ? v : ""}
          onChange={(e) => onChange(e.target.value)}
          className={`w-full bg-sc-elevated border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright`}
        >
          {!field.required && <option value="">- none -</option>}
          {(field.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        {helpEl}
      </div>
    )
  }
  if (field.type === "json") {
    const v = (value ?? field.default ?? "") as unknown
    const display = typeof v === "string" ? v : v ? JSON.stringify(v, null, 2) : ""
    return (
      <div>
        {labelEl}
        <textarea
          value={display}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder}
          rows={5}
          className={`w-full bg-sc-bg border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright font-mono`}
        />
        {helpEl}
      </div>
    )
  }
  if (field.type === "credential") {
    const v = (value ?? "") as string
    return (
      <div>
        {labelEl}
        <CredentialPicker value={typeof v === "string" ? v : ""} onChange={onChange} kind={field.credentialKind ?? "any"} required={field.required} />
        {helpEl}
      </div>
    )
  }
  if (field.type === "entity") {
    const list = field.entityKind ? entityResolvers[field.entityKind] : undefined
    if (!list) return null
    const slug = typeof value === "string" ? value : ""
    const exists = list.some((x) => x.slug === slug)
    return (
      <div>
        {labelEl}
        <select
          value={slug}
          onChange={(e) => {
            const next = e.target.value
            const match = list.find((x) => x.slug === next)
            onChange(next, match ? { entityId: match.id } : { entityId: undefined })
          }}
          className={`w-full bg-sc-elevated border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright`}
        >
          <option value="">- none -</option>
          {list.map((opt) => (
            <option key={opt.id} value={opt.slug}>{opt.name} ({opt.slug})</option>
          ))}
        </select>
        {slug && !exists && (
          <p className="text-[10px] text-yellow-400 mt-1">
            Slug "{slug}" no longer exists. Pick a current one or remove this node.
          </p>
        )}
        {helpEl}
      </div>
    )
  }
  if (field.type === "model") {
    // Model selector via the existing /v1/models pattern would duplicate
    // the dropdown that lives in chat / agents / draw / schedules. For
    // a workflow node spec we accept the model name as text - the user
    // can paste the canonical name (or "auto" / leave blank).
    const v = (value ?? "") as string
    return (
      <div>
        {labelEl}
        <input
          type="text"
          value={typeof v === "string" ? v : ""}
          onChange={(e) => onChange(e.target.value)}
          placeholder="auto · claude-opus-4-7 · gpt-5 · …"
          className={`w-full bg-sc-elevated border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright`}
        />
        {helpEl}
      </div>
    )
  }

  // ── New: multi-entity ─────────────────────────────────────────────

  if (field.type === "multi-entity") {
    const list = field.entityKind ? entityResolvers[field.entityKind] ?? [] : []
    const selected = Array.isArray(value) ? (value as string[]).filter((x) => typeof x === "string") : []
    const toggle = (slug: string) => {
      const next = selected.includes(slug) ? selected.filter((s) => s !== slug) : [...selected, slug]
      onChange(next)
    }
    return (
      <div>
        {labelEl}
        <div className={`bg-sc-elevated border ${ringCls} rounded p-2 max-h-40 overflow-y-auto space-y-1`}>
          {list.length === 0 && <div className="text-[10px] text-sc-dim">No options available.</div>}
          {list.map((it) => (
            <label key={it.id} className="flex items-center gap-2 text-xs text-sc-text-bright cursor-pointer hover:bg-sc-border-strong/50 rounded px-1 py-0.5">
              <input type="checkbox" checked={selected.includes(it.slug)} onChange={() => toggle(it.slug)} className="accent-blue-500" />
              <span className="flex-1 truncate">{it.name}</span>
              <span className="text-[10px] text-sc-dim font-mono">{it.slug}</span>
            </label>
          ))}
        </div>
        {selected.length > 0 && (
          <div className="text-[10px] text-sc-dim mt-1">{selected.length} selected</div>
        )}
        {helpEl}
      </div>
    )
  }

  // ── New: string-list (chip style) ─────────────────────────────────

  if (field.type === "string-list") {
    const items = Array.isArray(value) ? (value as unknown[]).filter((v) => typeof v === "string" || typeof v === "number").map(String) : []
    const update = (next: string[]) => onChange(next)
    return (
      <div>
        {labelEl}
        <div className={`bg-sc-elevated border ${ringCls} rounded p-1.5 space-y-1`}>
          {items.map((item, i) => (
            <div key={i} className="flex items-center gap-1">
              <input
                type="text"
                value={item}
                onChange={(e) => update(items.map((x, idx) => idx === i ? e.target.value : x))}
                className="flex-1 bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
              />
              <button onClick={() => update(items.filter((_, idx) => idx !== i))} type="button"
                className="text-sc-dim hover:text-red-400 p-0.5"><XIcon size={12} /></button>
            </div>
          ))}
          <button onClick={() => update([...items, ""])} type="button"
            className="w-full flex items-center justify-center gap-1 text-[10px] text-sc-muted hover:text-sc-text-bright border border-dashed border-sc-border-strong rounded py-1">
            <Plus size={10} /> Add entry
          </button>
        </div>
        {helpEl}
      </div>
    )
  }

  // ── New: kv (key-value rows) ──────────────────────────────────────

  if (field.type === "kv") {
    const obj = (value && typeof value === "object" && !Array.isArray(value))
      ? (value as Record<string, string>)
      : {}
    const entries = Object.entries(obj)
    const update = (next: Record<string, string>) => onChange(next)
    const setKey = (oldKey: string, newKey: string) => {
      const { [oldKey]: v, ...rest } = obj
      update({ ...rest, [newKey]: v ?? "" })
    }
    const setVal = (k: string, v: string) => update({ ...obj, [k]: v })
    const removeKey = (k: string) => {
      const { [k]: _drop, ...rest } = obj
      void _drop
      update(rest)
    }
    const addRow = () => {
      // Find a unique placeholder key
      let i = 1
      while (`key${i}` in obj) i++
      update({ ...obj, [`key${i}`]: "" })
    }

    // Legacy migration. When a kv field declares hydrateFromJson and
    // its current value is empty, parse the named JSON key off the
    // node's data and seed each top-level key as a row. Stringifies
    // non-string values so the user sees their existing argument set
    // as friendly fields they can edit. Runs once per mount.
    useEffect(() => {
      if (!field.hydrateFromJson) return
      if (entries.length > 0) return
      const raw = allData[field.hydrateFromJson]
      if (typeof raw !== "string" || raw.trim() === "") return
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return
        const seeded: Record<string, string> = {}
        for (const [k, v] of Object.entries(parsed)) {
          seeded[k] = typeof v === "string" ? v : JSON.stringify(v)
        }
        if (Object.keys(seeded).length > 0) update(seeded)
      } catch { /* malformed JSON - leave the legacy value alone */ }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const hint = field.kvHint
    return (
      <div>
        {labelEl}
        {hint && (
          <div className="grid grid-cols-2 gap-1 text-[10px] text-sc-dim mb-1 px-1">
            <span>{hint.keyLabel}</span><span>{hint.valueLabel}</span>
          </div>
        )}
        <div className={`bg-sc-elevated border ${ringCls} rounded p-1.5 space-y-1`}>
          {entries.length === 0 && (
            <div className="text-[10px] text-sc-dim px-1">No rows. Click + to add.</div>
          )}
          {entries.map(([k, v]) => (
            <div key={k} className="grid grid-cols-[1fr_1fr_auto] gap-1 items-center">
              <input
                type="text"
                value={k}
                onChange={(e) => setKey(k, e.target.value)}
                placeholder={hint?.keyLabel ?? "key"}
                className="bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright font-mono"
              />
              <input
                type="text"
                value={v}
                onChange={(e) => setVal(k, e.target.value)}
                placeholder={hint?.valueLabel ?? "value"}
                className="bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
              />
              <button onClick={() => removeKey(k)} type="button"
                className="text-sc-dim hover:text-red-400 p-0.5"><XIcon size={12} /></button>
            </div>
          ))}
          <button onClick={addRow} type="button"
            className="w-full flex items-center justify-center gap-1 text-[10px] text-sc-muted hover:text-sc-text-bright border border-dashed border-sc-border-strong rounded py-1">
            <Plus size={10} /> Add row
          </button>
        </div>
        {helpEl}
      </div>
    )
  }

  // ── New: schedule-builder ─────────────────────────────────────────
  // Visual date+time+timezone+repeat picker. Replaces the raw cron
  // input as the primary scheduling UI. Writes back to the existing
  // `schedule` cron field (via the onChange `extra` payload) so the
  // executor / cron-parser path doesn't change.

  if (field.type === "schedule-builder") {
    // Hydration order:
    //   1. Existing `schedule_builder` object (most recent state) - use it.
    //   2. Legacy `schedule` raw cron stored on the same node - parse it
    //      back into the structured shape so opening an older workflow
    //      shows the correct picker state.
    //   3. Fresh node - start from defaultSchedule().
    const legacyCron = typeof allData.schedule === "string" ? allData.schedule.trim() : ""
    const hydrated: Schedule = (value && typeof value === "object")
      ? { ...defaultSchedule(), ...(value as Schedule) }
      : (legacyCron ? (cronToSchedule(legacyCron) ?? defaultSchedule()) : defaultSchedule())
    const builder: Schedule = hydrated

    const update = (patch: Partial<Schedule>) => {
      const next: Schedule = { ...builder, ...patch }
      const cron = scheduleToCron(next)
      // Write the builder shape onto this field's data key, AND
      // propagate the generated cron to `schedule` so the cron-parser
      // side keeps reading what it always read.
      onChange(next, { schedule: cron })
    }

    // First-mount sync: only seed defaults onto a node that has neither
    // a builder shape NOR a legacy raw cron. Existing workflows with a
    // saved cron string keep their value untouched.
    useEffect(() => {
      const hasBuilder = !!value && typeof value === "object"
      if (hasBuilder) return
      if (legacyCron) {
        // Materialize the parsed shape back into `schedule_builder` so
        // future edits run through the picker. Don't rewrite `schedule`
        // - we trust the value already on the node.
        onChange(hydrated)
        return
      }
      const cron = scheduleToCron(builder)
      if (cron) onChange(builder, { schedule: cron })
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const error = validateSchedule(builder)
    const preview = describeSchedule(builder)

    return (
      <div>
        {labelEl}
        <div className={`bg-sc-elevated border ${ringCls} rounded p-3 space-y-3`}>

          {/* Date + time row */}
          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="text-[10px] text-sc-dim flex items-center gap-1 mb-1"><CalendarIcon size={10} /> Start date</span>
              <input
                type="date"
                value={builder.start_date ?? ""}
                onChange={(e) => update({ start_date: e.target.value || undefined })}
                className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
              />
            </label>
            <label className="block">
              <span className="text-[10px] text-sc-dim flex items-center gap-1 mb-1"><ClockIcon size={10} /> Start time</span>
              <input
                type="time"
                value={builder.start_time ?? ""}
                onChange={(e) => update({ start_time: e.target.value })}
                className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
              />
            </label>
          </div>

          {/* Timezone */}
          <label className="block">
            <span className="text-[10px] text-sc-dim mb-1 block">Timezone</span>
            <input
              type="text"
              value={builder.timezone ?? detectBrowserTimezone()}
              onChange={(e) => update({ timezone: e.target.value })}
              list="sc-tz-suggestions"
              placeholder={detectBrowserTimezone()}
              className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
            />
            <datalist id="sc-tz-suggestions">
              {COMMON_TIMEZONES.map((tz) => <option key={tz} value={tz} />)}
            </datalist>
          </label>

          {/* Repeat */}
          <label className="block">
            <span className="text-[10px] text-sc-dim flex items-center gap-1 mb-1"><RepeatIcon size={10} /> Repeat</span>
            <select
              value={builder.repeat}
              onChange={(e) => update({ repeat: e.target.value as RepeatMode })}
              className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
            >
              <option value="none">Does not repeat</option>
              <option value="hourly">Every hour</option>
              <option value="daily">Every day</option>
              <option value="weekdays">Every weekday (Mon-Fri)</option>
              <option value="weekly">Every week</option>
              <option value="monthly">Every month</option>
              <option value="custom">Custom (cron in Advanced)</option>
            </select>
          </label>

          {/* Weekly: day picker. Pick one for "Every Tuesday" - chips
              are toggle-style so any combination works (single day,
              weekdays, all weekend, etc). The 3-letter labels make
              Tue / Thu and Sat / Sun unambiguous. */}
          {builder.repeat === "weekly" && (
            <div>
              <span className="text-[10px] text-sc-dim block mb-1">Days of week - click to toggle one or more</span>
              <div className="grid grid-cols-7 gap-1">
                {DAY_OF_WEEK_LABELS.map((day, idx) => {
                  const on = (builder.weekly_days ?? []).includes(idx)
                  return (
                    <button
                      key={day}
                      type="button"
                      title={day}
                      onClick={() => {
                        const cur = new Set(builder.weekly_days ?? [])
                        if (on) cur.delete(idx); else cur.add(idx)
                        update({ weekly_days: Array.from(cur).sort((a, b) => a - b) })
                      }}
                      className={`text-[11px] py-1.5 rounded border font-medium ${
                        on
                          ? "bg-sc-accent border-sc-accent text-white"
                          : "bg-sc-surface border-sc-border-strong text-sc-muted hover:border-sc-meta hover:text-sc-text-bright"
                      }`}
                    >
                      {day}
                    </button>
                  )
                })}
              </div>
              {/* Quick presets - single click for the common cases so
                  the user doesn't have to toggle 5+ chips. */}
              <div className="flex flex-wrap gap-1 mt-1.5">
                <button type="button" onClick={() => update({ weekly_days: [1, 2, 3, 4, 5] })}
                  className="text-[10px] px-2 py-0.5 rounded bg-sc-surface border border-sc-border-strong text-sc-muted hover:text-sc-text-bright hover:border-sc-meta">
                  Weekdays
                </button>
                <button type="button" onClick={() => update({ weekly_days: [0, 6] })}
                  className="text-[10px] px-2 py-0.5 rounded bg-sc-surface border border-sc-border-strong text-sc-muted hover:text-sc-text-bright hover:border-sc-meta">
                  Weekends
                </button>
                <button type="button" onClick={() => update({ weekly_days: [0, 1, 2, 3, 4, 5, 6] })}
                  className="text-[10px] px-2 py-0.5 rounded bg-sc-surface border border-sc-border-strong text-sc-muted hover:text-sc-text-bright hover:border-sc-meta">
                  Every day
                </button>
                {(builder.weekly_days?.length ?? 0) > 0 && (
                  <button type="button" onClick={() => update({ weekly_days: [] })}
                    className="text-[10px] px-2 py-0.5 rounded bg-sc-surface border border-sc-border-strong text-sc-dim hover:text-red-300 hover:border-red-500/50">
                    Clear
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Monthly: day-of-month */}
          {builder.repeat === "monthly" && (
            <label className="block">
              <span className="text-[10px] text-sc-dim mb-1 block">Day of month (1-31)</span>
              <input
                type="number"
                min={1}
                max={31}
                value={builder.monthly_day ?? 1}
                onChange={(e) => update({ monthly_day: parseInt(e.target.value, 10) || 1 })}
                className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
              />
            </label>
          )}

          {/* End condition */}
          {builder.repeat !== "none" && (
            <div>
              <span className="text-[10px] text-sc-dim block mb-1">End</span>
              <div className="flex flex-col gap-1.5">
                <label className="flex items-center gap-2 text-[11px] text-sc-text-secondary">
                  <input
                    type="radio"
                    checked={builder.end_condition?.type === "never" || !builder.end_condition}
                    onChange={() => update({ end_condition: { type: "never" } })}
                    className="accent-blue-500"
                  />
                  Never
                </label>
                <label className="flex items-center gap-2 text-[11px] text-sc-text-secondary">
                  <input
                    type="radio"
                    checked={builder.end_condition?.type === "on_date"}
                    onChange={() => update({ end_condition: { type: "on_date", date: builder.start_date ?? "" } })}
                    className="accent-blue-500"
                  />
                  On
                  <input
                    type="date"
                    disabled={builder.end_condition?.type !== "on_date"}
                    value={builder.end_condition?.type === "on_date" ? builder.end_condition.date : ""}
                    onChange={(e) => update({ end_condition: { type: "on_date", date: e.target.value } })}
                    className="bg-sc-surface border border-sc-border-strong rounded px-2 py-0.5 text-[11px] text-sc-text-bright disabled:opacity-40"
                  />
                </label>
                <label className="flex items-center gap-2 text-[11px] text-sc-text-secondary">
                  <input
                    type="radio"
                    checked={builder.end_condition?.type === "after_runs"}
                    onChange={() => update({ end_condition: { type: "after_runs", count: 10 } })}
                    className="accent-blue-500"
                  />
                  After
                  <input
                    type="number"
                    min={1}
                    disabled={builder.end_condition?.type !== "after_runs"}
                    value={builder.end_condition?.type === "after_runs" ? builder.end_condition.count : ""}
                    onChange={(e) => update({ end_condition: { type: "after_runs", count: parseInt(e.target.value, 10) || 1 } })}
                    className="w-16 bg-sc-surface border border-sc-border-strong rounded px-2 py-0.5 text-[11px] text-sc-text-bright disabled:opacity-40"
                  />
                  runs
                </label>
              </div>
            </div>
          )}

          {/* Preview - plain English only. The generated cron lives in
              Developer mode (and on `data.schedule` for the executor). */}
          <div className="border-t border-sc-border-strong pt-2">
            <div className="text-[10px] text-sc-dim mb-0.5">Schedule preview</div>
            <div className="text-[11px] text-sc-text-strong leading-snug">{preview}</div>
            {error && (
              <div className="text-[10px] text-red-400 mt-1">⚠ {error}</div>
            )}
          </div>
        </div>
        {helpEl}
      </div>
    )
  }

  // ── New: source-picker ────────────────────────────────────────────
  // Visual upstream-node + output-field picker. Replaces the textarea
  // that previously asked users to type {{vars.nodeId.field}} syntax.
  // Writes a normalized template string to data[field.key] so the
  // executor's existing template() resolver picks it up unchanged.

  if (field.type === "source-picker") {
    return (
      <SourcePickerField
        field={field}
        value={value}
        ringCls={ringCls}
        labelEl={labelEl}
        helpEl={helpEl}
        onChange={onChange}
        graph={graph}
      />
    )
  }

  // ── New: inputs-builder ───────────────────────────────────────────
  // Friendly Workflow Inputs builder. Each row is a typed field the
  // workflow expects to receive (name + type + required + optional
  // default / example / description). Replaces the raw JSON Schema
  // textarea - the executor can derive a schema from this when needed.

  if (field.type === "inputs-builder") {
    return <InputsBuilder value={value} onChange={onChange} ringCls={ringCls} labelEl={labelEl} helpEl={helpEl} />
  }

  // ── New: operator-builder ─────────────────────────────────────────
  // Builds a JS expression from left/op/right and writes to `expression`.
  // We also expose the chosen op/left/right onto the data blob so the
  // builder hydrates next time.

  if (field.type === "operator-builder") {
    const builder = (allData.__operator_builder as { left?: string; op?: string; right?: string } | undefined) ?? {}
    const left = builder.left ?? ""
    const op = builder.op ?? "=="
    const right = builder.right ?? ""
    const opSpec = useMemo(() => OPERATOR_OPTIONS.find((o) => o.value === op) ?? OPERATOR_OPTIONS[0], [op])

    const recompute = (next: { left: string; op: string; right: string }) => {
      const spec = OPERATOR_OPTIONS.find((o) => o.value === next.op) ?? OPERATOR_OPTIONS[0]
      const expr = spec.expr(next.left || "input", next.right || "''")
      onChange({ ...builder, ...next }, { expression: expr })
    }

    return (
      <div>
        {labelEl}
        <div className={`bg-sc-elevated border ${ringCls} rounded p-2 space-y-1`}>
          <div className="grid grid-cols-[1fr_auto_1fr] gap-1 items-center">
            <input
              type="text"
              value={left}
              onChange={(e) => recompute({ left: e.target.value, op, right })}
              placeholder="left  (e.g. input.score)"
              className="bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright font-mono"
            />
            <select
              value={op}
              onChange={(e) => recompute({ left, op: e.target.value, right })}
              className="bg-sc-surface border border-sc-border-strong rounded px-1 py-1 text-xs text-sc-text-bright"
            >
              {OPERATOR_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
            <input
              type="text"
              value={right}
              onChange={(e) => recompute({ left, op, right: e.target.value })}
              placeholder={opSpec.value === "truthy" || opSpec.value === "falsy" || opSpec.value === "null" ? "(unused)" : "right (e.g. 0.5)"}
              disabled={opSpec.value === "truthy" || opSpec.value === "falsy" || opSpec.value === "null"}
              className="bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright font-mono disabled:opacity-50"
            />
          </div>
          <div className="text-[10px] text-sc-dim font-mono break-all">
            → {opSpec.expr(left || "input", right || "''")}
          </div>
        </div>
        {helpEl}
      </div>
    )
  }

  return null
}

// ── InputsBuilder ────────────────────────────────────────────────────
// Pulled out of the Field switch so the per-row state (which row is
// expanded for default/example/description) doesn't pollute the parent
// render branches.
const INPUT_TYPE_OPTIONS: Array<{ value: WorkflowInputType; label: string; hint: string }> = [
  { value: "text",    label: "Text",        hint: "Plain string (name, email, message body)." },
  { value: "number",  label: "Number",      hint: "Integer or decimal." },
  { value: "boolean", label: "True / False", hint: "On/off, yes/no flag." },
  { value: "date",    label: "Date",        hint: "ISO date (YYYY-MM-DD) or full timestamp." },
  { value: "file",    label: "File",        hint: "Uploaded file reference." },
  { value: "json",    label: "JSON object", hint: "Nested object - keys + values." },
  { value: "list",    label: "List",        hint: "Array of values." },
]

function InputsBuilder({ value, onChange, ringCls, labelEl, helpEl }: {
  value: unknown
  onChange: (v: unknown, extra?: Record<string, unknown>) => void
  ringCls: string
  labelEl: React.ReactNode
  helpEl: React.ReactNode
}) {
  const rows: WorkflowInput[] = Array.isArray(value)
    ? (value as unknown[]).filter((x): x is WorkflowInput =>
        !!x && typeof x === "object" && typeof (x as WorkflowInput).name === "string")
    : []
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null)

  const update = (next: WorkflowInput[]) => onChange(next)
  const setRow = (idx: number, patch: Partial<WorkflowInput>) =>
    update(rows.map((r, i) => i === idx ? { ...r, ...patch } : r))
  const removeRow = (idx: number) => {
    update(rows.filter((_, i) => i !== idx))
    setExpandedIdx(null)
  }
  const addRow = () => {
    let n = rows.length + 1
    while (rows.some((r) => r.name === `input_${n}`)) n++
    update([...rows, { name: `input_${n}`, type: "text", required: false }])
    setExpandedIdx(rows.length)
  }

  const dupeNames = new Set<string>()
  const seen = new Set<string>()
  for (const r of rows) {
    if (seen.has(r.name)) dupeNames.add(r.name)
    seen.add(r.name)
  }

  return (
    <div>
      {labelEl}
      <div className={`bg-sc-elevated border ${ringCls} rounded p-2 space-y-2`}>
        {rows.length === 0 && (
          <div className="text-[11px] text-sc-dim italic px-1 py-2 text-center">
            No inputs defined. This trigger will fire with an empty payload.
          </div>
        )}
        {rows.map((row, idx) => {
          const expanded = expandedIdx === idx
          const nameInvalid = !row.name.trim() || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(row.name) || dupeNames.has(row.name)
          return (
            <div key={idx} className="bg-sc-surface border border-sc-border-strong rounded">
              <div className="grid grid-cols-[1fr_auto_auto_auto] gap-1 items-center p-1.5">
                <input
                  type="text"
                  value={row.name}
                  onChange={(e) => setRow(idx, { name: e.target.value })}
                  placeholder="field_name"
                  className={`bg-sc-bg border ${nameInvalid ? "border-red-500/60" : "border-sc-border-strong"} rounded px-2 py-1 text-xs text-sc-text-bright font-mono`}
                />
                <select
                  value={row.type}
                  onChange={(e) => setRow(idx, { type: e.target.value as WorkflowInputType })}
                  className="bg-sc-bg border border-sc-border-strong rounded px-1 py-1 text-xs text-sc-text-bright"
                >
                  {INPUT_TYPE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
                <label className="flex items-center gap-1 text-[10px] text-sc-muted px-1">
                  <input
                    type="checkbox"
                    checked={row.required}
                    onChange={(e) => setRow(idx, { required: e.target.checked })}
                    className="accent-blue-500"
                  />
                  required
                </label>
                <div className="flex items-center">
                  <button
                    type="button"
                    onClick={() => setExpandedIdx(expanded ? null : idx)}
                    className="text-sc-dim hover:text-sc-text-bright p-0.5"
                    title={expanded ? "Collapse" : "More options"}
                  >
                    {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  </button>
                  <button
                    type="button"
                    onClick={() => removeRow(idx)}
                    className="text-sc-dim hover:text-red-400 p-0.5"
                    title="Remove input"
                  >
                    <XIcon size={12} />
                  </button>
                </div>
              </div>
              {nameInvalid && (
                <div className="text-[10px] text-red-400 px-2 pb-1">
                  {dupeNames.has(row.name) ? "Duplicate name." : "Use letters, numbers, and underscores. Must start with a letter or underscore."}
                </div>
              )}
              {expanded && (
                <div className="border-t border-sc-border px-2 py-2 space-y-2">
                  <div className="text-[10px] text-sc-dim">{INPUT_TYPE_OPTIONS.find((o) => o.value === row.type)?.hint}</div>
                  <label className="block">
                    <span className="text-[10px] text-sc-dim block mb-0.5">Default value (used when not provided)</span>
                    <input
                      type="text"
                      value={row.default ?? ""}
                      onChange={(e) => setRow(idx, { default: e.target.value || undefined })}
                      placeholder={defaultPlaceholder(row.type)}
                      className="w-full bg-sc-bg border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] text-sc-dim block mb-0.5">Example value (shown in Test trigger)</span>
                    <input
                      type="text"
                      value={row.example ?? ""}
                      onChange={(e) => setRow(idx, { example: e.target.value || undefined })}
                      placeholder={defaultPlaceholder(row.type)}
                      className="w-full bg-sc-bg border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] text-sc-dim block mb-0.5">Description</span>
                    <input
                      type="text"
                      value={row.description ?? ""}
                      onChange={(e) => setRow(idx, { description: e.target.value || undefined })}
                      placeholder="What is this field for?"
                      className="w-full bg-sc-bg border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
                    />
                  </label>
                </div>
              )}
            </div>
          )
        })}
        <button
          onClick={addRow}
          type="button"
          className="w-full flex items-center justify-center gap-1.5 text-[11px] text-sc-text-secondary hover:text-white border border-dashed border-sc-border-strong hover:border-sc-dim rounded py-1.5"
        >
          <Plus size={12} /> Add input
        </button>
      </div>
      {helpEl}
    </div>
  )
}

function defaultPlaceholder(t: WorkflowInputType): string {
  switch (t) {
    case "text":    return "Hello"
    case "number":  return "42"
    case "boolean": return "true"
    case "date":    return "2026-05-07"
    case "file":    return "uploads/report.pdf"
    case "json":    return '{"key":"value"}'
    case "list":    return '["a","b","c"]'
  }
}

// ── SourcePickerField ────────────────────────────────────────────────
//
// "Where does this value come from?" Two dropdowns:
//   1. Source node - every node ANCESTOR of the current node in the
//      graph (the only nodes whose outputs are guaranteed to exist by
//      the time this node fires).
//   2. Source output - read from the chosen node's spec.outputs. For
//      Trigger nodes we surface the declared payload fields; for
//      every other node, the spec's outputs[].
//
// The picker's selection is converted into the same template string
// the executor already understands ({{vars["nodeId"].field}}, with
// bracket notation so node ids containing hyphens work). The rest of
// the system (executor template resolver, validation, etc.) doesn't
// need to know the picker exists.
//
// Legacy hydration: when the field already holds a string like
// "{{vars.foo.bar}}" or "{{trigger.payload.x}}", the parser tries to
// convert it back into a {nodeId, outputKey} pair. If it succeeds the
// dropdowns reflect the prior choice. If not, we surface a friendly
// "advanced expression" warning and keep the raw text on disk so the
// executor still resolves it correctly.

interface ParsedSource {
  nodeId: string
  outputKey: string
  /** True when the legacy form was {{trigger.x}} - we map that to the
   *  trigger node id at render time. */
  legacyTriggerAlias?: boolean
}

const SOURCE_TEMPLATE_RE = /^\{\{\s*vars\[\s*["']([^"']+)["']\s*\]\.([\w$]+)\s*\}\}$/
const SOURCE_DOT_RE       = /^\{\{\s*vars\.([\w-]+)\.([\w$]+)\s*\}\}$/
const SOURCE_DOT_BARE_RE  = /^\{\{\s*vars\[\s*["']([^"']+)["']\s*\]\s*\}\}$/
const SOURCE_DOT_BARE_RE2 = /^\{\{\s*vars\.([\w-]+)\s*\}\}$/
const SOURCE_TRIGGER_RE   = /^\{\{\s*trigger\.payload(?:\.([\w$]+))?\s*\}\}$/
const SOURCE_INPUT_RE     = /^\{\{\s*input(?:\.([\w$]+))?\s*\}\}$/

function parseSourceTemplate(s: string): ParsedSource | "unparseable" | null {
  const trimmed = s.trim()
  if (!trimmed) return null
  let m: RegExpExecArray | null
  if ((m = SOURCE_TEMPLATE_RE.exec(trimmed)))   return { nodeId: m[1], outputKey: m[2] }
  if ((m = SOURCE_DOT_RE.exec(trimmed)))        return { nodeId: m[1], outputKey: m[2] }
  if ((m = SOURCE_DOT_BARE_RE.exec(trimmed)))   return { nodeId: m[1], outputKey: "" }
  if ((m = SOURCE_DOT_BARE_RE2.exec(trimmed)))  return { nodeId: m[1], outputKey: "" }
  if ((m = SOURCE_TRIGGER_RE.exec(trimmed)))    return { nodeId: "", outputKey: m[1] ?? "payload", legacyTriggerAlias: true }
  if ((m = SOURCE_INPUT_RE.exec(trimmed)))      return { nodeId: "__input", outputKey: m[1] ?? "" }
  return "unparseable"
}

function buildSourceTemplate(nodeId: string, outputKey: string): string {
  if (!nodeId) return ""
  if (nodeId === "__input") return outputKey ? `{{ input.${outputKey} }}` : "{{ input }}"
  if (!outputKey) return `{{ vars["${nodeId}"] }}`
  return `{{ vars["${nodeId}"].${outputKey} }}`
}

function ancestorNodeIds(currentId: string, edges: Edge[]): Set<string> {
  // BFS up the edges from currentId. Returns every node id whose output
  // could plausibly be available by the time the current node runs.
  const ancestors = new Set<string>()
  const queue: string[] = [currentId]
  while (queue.length > 0) {
    const id = queue.shift()!
    for (const e of edges) {
      if (e.target === id && !ancestors.has(e.source)) {
        ancestors.add(e.source)
        queue.push(e.source)
      }
    }
  }
  return ancestors
}

interface UpstreamOption {
  id: string
  label: string
  /** Output keys the picker should offer when this node is selected. */
  outputs: Array<{ key: string; label: string; description?: string }>
}

function collectUpstreamOptions(graph: GraphContext): UpstreamOption[] {
  const ancestors = ancestorNodeIds(graph.currentNodeId, graph.edges)
  const options: UpstreamOption[] = []
  for (const node of graph.nodes) {
    if (!ancestors.has(node.id)) continue
    const data = (node.data ?? {}) as Record<string, unknown>
    const subtype = typeof data.subtype === "string" ? data.subtype : undefined
    const spec = specFor(node.type ?? "", subtype)
    const outputs = spec?.outputs ?? []
    const friendlyLabel = typeof data.label === "string" && data.label
      ? data.label
      : `${node.type ?? "node"}${subtype ? ":" + subtype : ""}`
    options.push({
      id: node.id,
      label: friendlyLabel,
      outputs: outputs.map((o) => ({ key: o.key, label: o.label, description: o.description })),
    })
  }
  // Synthetic "Workflow input" choice - for nodes immediately downstream
  // of the trigger, the merged upstream payload is already available as
  // `input`. Surfacing it as a discrete option means simple workflows
  // (Trigger → Model → Output) don't require picking the trigger node
  // by id. Always available.
  options.unshift({
    id: "__input",
    label: "Workflow input (the value flowing in)",
    outputs: [],
  })
  return options
}

type PickerMode = "literal" | "source" | "raw"

/** Decide which mode the current value belongs to. */
function detectPickerMode(value: string): PickerMode {
  const trimmed = value.trim()
  if (!trimmed) return "literal" // default empty state - show the friendlier textarea
  if (trimmed.startsWith("{{") && trimmed.endsWith("}}")) {
    const parsed = parseSourceTemplate(trimmed)
    return parsed === "unparseable" ? "raw" : "source"
  }
  // Mixed text + {{...}} or pure text → literal. The executor handles
  // both the same way (template() resolves any {{...}} found, and bare
  // text passes through unchanged).
  return /\{\{[^}]+\}\}/.test(trimmed) ? "raw" : "literal"
}

function SourcePickerField({ value, ringCls, labelEl, helpEl, onChange, graph }: {
  field: FieldSpec
  value: unknown
  ringCls: string
  labelEl: React.ReactNode
  helpEl: React.ReactNode
  onChange: (v: unknown, extra?: Record<string, unknown>) => void
  graph?: GraphContext
}) {
  // Without graph context (a caller that hasn't been updated yet), fall
  // back to a plain textarea.
  if (!graph) {
    const v = (value ?? "") as string
    return (
      <div>
        {labelEl}
        <textarea
          value={typeof v === "string" ? v : ""}
          onChange={(e) => onChange(e.target.value)}
          rows={3}
          className={`w-full bg-sc-elevated border ${ringCls} rounded px-2 py-1.5 text-xs text-sc-text-bright font-mono`}
        />
        {helpEl}
      </div>
    )
  }

  const upstream = useMemo(() => collectUpstreamOptions(graph), [graph.currentNodeId, graph.nodes, graph.edges])
  const raw = typeof value === "string" ? value : ""
  const parsed = useMemo(() => parseSourceTemplate(raw), [raw])
  const [mode, setMode] = useState<PickerMode>(() => detectPickerMode(raw))

  // Re-detect mode when the underlying value changes from outside the
  // picker (e.g. another field's onChange re-set this one).
  useEffect(() => {
    setMode(detectPickerMode(raw))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const selectedNodeId = parsed && parsed !== "unparseable" ? parsed.nodeId : ""
  const selectedOutput = parsed && parsed !== "unparseable" ? parsed.outputKey : ""
  const selectedNode = upstream.find((u) => u.id === selectedNodeId)

  const setNode = (nodeId: string) => {
    if (!nodeId) { onChange(""); return }
    const node = upstream.find((u) => u.id === nodeId)
    const firstOut = node?.outputs[0]?.key ?? ""
    onChange(buildSourceTemplate(nodeId, firstOut))
  }
  const setOutput = (outputKey: string) => {
    if (!selectedNodeId) return
    onChange(buildSourceTemplate(selectedNodeId, outputKey))
  }

  // Switching modes resets the value to a sensible default for that
  // mode. The user shouldn't have to manually clear "{{...}}" before
  // typing literal text.
  const switchMode = (next: PickerMode) => {
    setMode(next)
    if (next === "literal" && raw.startsWith("{{")) onChange("")
    if (next === "source" && raw.trim() && !raw.trim().startsWith("{{")) onChange("")
  }

  return (
    <div>
      {labelEl}
      <div className={`bg-sc-elevated border ${ringCls} rounded p-2 space-y-2`}>
        {/* Mode chips - three explicit modes so the user is never
            surprised by what happens when they type. */}
        <div className="flex items-center gap-1 text-[10px]">
          <button type="button" onClick={() => switchMode("literal")}
            className={`px-2 py-1 rounded ${mode === "literal" ? "bg-sc-accent text-white" : "bg-sc-surface border border-sc-border-strong text-sc-text-secondary hover:bg-sc-elevated"}`}>
            Static text
          </button>
          <button type="button" onClick={() => switchMode("source")}
            className={`px-2 py-1 rounded ${mode === "source" ? "bg-sc-accent text-white" : "bg-sc-surface border border-sc-border-strong text-sc-text-secondary hover:bg-sc-elevated"}`}>
            From an upstream node
          </button>
          {(graph.developerMode || mode === "raw") && (
            <button type="button" onClick={() => switchMode("raw")}
              className={`px-2 py-1 rounded inline-flex items-center gap-1 ${mode === "raw" ? "bg-amber-600 text-white" : "bg-sc-surface border border-sc-border-strong text-sc-text-secondary hover:bg-sc-elevated"}`}
              title="Developer Mode only">
              <Wrench size={10} /> Advanced
            </button>
          )}
        </div>

        {/* Static text mode - friendly textarea. */}
        {mode === "literal" && (
          <textarea
            value={raw}
            onChange={(e) => onChange(e.target.value)}
            placeholder="Type the message you want to send…"
            rows={3}
            className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright"
          />
        )}

        {/* Source-picker mode - visual upstream selector. */}
        {mode === "source" && (
          <>
            {upstream.length <= 1 && (
              <div className="text-[10px] text-sc-dim italic">
                Connect this node to an upstream node to choose a source. Or switch to Static text.
              </div>
            )}
            <label className="block">
              <span className="text-[10px] text-sc-dim block mb-1">Source node</span>
              <select
                value={selectedNodeId}
                onChange={(e) => setNode(e.target.value)}
                className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
              >
                <option value="">- pick a node -</option>
                {upstream.map((u) => (
                  <option key={u.id} value={u.id}>{u.label}</option>
                ))}
              </select>
            </label>

            {selectedNode && selectedNode.outputs.length > 0 && (
              <label className="block">
                <span className="text-[10px] text-sc-dim block mb-1">Use</span>
                <select
                  value={selectedOutput}
                  onChange={(e) => setOutput(e.target.value)}
                  className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
                >
                  <option value="">- whole output -</option>
                  {selectedNode.outputs.map((o) => (
                    <option key={o.key} value={o.key}>{o.label}</option>
                  ))}
                </select>
                {selectedOutput && (
                  <div className="text-[10px] text-sc-meta mt-1">
                    {selectedNode.outputs.find((o) => o.key === selectedOutput)?.description ?? null}
                  </div>
                )}
              </label>
            )}
          </>
        )}

        {/* Advanced (raw template) mode - only reachable from the
            chip strip when Developer Mode is on, or when an existing
            value couldn't be parsed by the picker. */}
        {mode === "raw" && (
          <>
            {parsed === "unparseable" && (
              <div className="text-[10px] text-amber-400 leading-snug">
                ⚠ This workflow uses an advanced expression. Editing it as raw template - switch to Static text or From an upstream node to start over.
              </div>
            )}
            <textarea
              value={raw}
              onChange={(e) => onChange(e.target.value)}
              rows={3}
              placeholder='{{ vars["nodeId"].field }} or any template expression'
              className="w-full bg-sc-surface border border-sc-border-strong rounded px-2 py-1 text-[11px] text-sc-text-bright font-mono"
            />
          </>
        )}
      </div>
      {helpEl}
    </div>
  )
}

