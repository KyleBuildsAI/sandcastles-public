/**
 * SpreadsheetEditor - lightweight Excel-style grid.
 *
 * Backing storage: artifact.structured_data = { cols: string[], rows: string[][] }.
 *
 * Cells store their literal text. Formulas (cells starting with `=`)
 * are evaluated for display only - the underlying string stays as
 * `=SUM(A1:A5)` so editing round-trips. Supported functions:
 *   SUM, AVERAGE / AVG, MIN, MAX, COUNT
 * Range syntax: A1:B5 or A1:A10. Single cell refs work too: =A1+A2.
 *
 * Editing model: click a cell to select; double-click or press Enter
 * to start editing. Enter commits + moves down; Tab commits + moves
 * right; Esc cancels. Arrow keys navigate when not editing. The grid
 * autosaves after each commit.
 *
 * Add Row / Add Column buttons grow the sheet. Delete keeps the sheet
 * at minimum 1×1.
 */
import { useEffect, useMemo, useRef, useState, useCallback } from "react"
import { Plus, Save, Trash2 } from "../../components/lucide"
import { useArtifactAutosave } from "./useArtifactAutosave"
import { SaveBadge } from "./SaveBadge"
import type { Artifact } from "../CanvasSidePanel"

interface SheetData { cols: string[]; rows: string[][] }

function readSheet(art: Artifact): SheetData {
  const sd = art.structured_data as { cols?: unknown; rows?: unknown } | null
  const cols = Array.isArray(sd?.cols) ? sd.cols.map((c) => String(c ?? "")) : ["A", "B", "C", "D"]
  const rows = Array.isArray(sd?.rows)
    ? sd.rows.map((r) => Array.isArray(r) ? r.map((c) => String(c ?? "")) : Array(cols.length).fill(""))
    : Array.from({ length: 8 }, () => Array(cols.length).fill(""))
  // Pad rows to match cols length.
  for (const r of rows) while (r.length < cols.length) r.push("")
  return { cols, rows }
}

const COLS_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
function colLabel(i: number): string {
  if (i < 26) return COLS_LETTERS[i]
  return COLS_LETTERS[Math.floor(i / 26) - 1] + COLS_LETTERS[i % 26]
}
function colIndex(letter: string): number {
  let n = 0
  for (const ch of letter) n = n * 26 + (COLS_LETTERS.indexOf(ch) + 1)
  return n - 1
}

// ── Formula evaluator ────────────────────────────────────────────

function parseRef(ref: string): { col: number; row: number } | null {
  const m = ref.trim().match(/^([A-Z]+)(\d+)$/)
  if (!m) return null
  return { col: colIndex(m[1]), row: parseInt(m[2], 10) - 1 }
}

function rangeCells(range: string, sheet: SheetData): number[] {
  const [a, b] = range.split(":")
  const ra = parseRef(a); const rb = b ? parseRef(b) : ra
  if (!ra || !rb) return []
  const minR = Math.min(ra.row, rb.row), maxR = Math.max(ra.row, rb.row)
  const minC = Math.min(ra.col, rb.col), maxC = Math.max(ra.col, rb.col)
  const out: number[] = []
  for (let r = minR; r <= maxR; r++) {
    for (let c = minC; c <= maxC; c++) {
      const cell = sheet.rows[r]?.[c] ?? ""
      const n = parseFloat(cell)
      if (!isNaN(n)) out.push(n)
    }
  }
  return out
}

function evalFormula(raw: string, sheet: SheetData): string {
  if (!raw.startsWith("=")) return raw
  const expr = raw.slice(1).trim()
  // Function-style first: SUM(A1:A5) etc.
  const fnMatch = expr.match(/^([A-Z]+)\(([^)]+)\)$/i)
  if (fnMatch) {
    const fn = fnMatch[1].toUpperCase()
    const arg = fnMatch[2].trim()
    const isRange = /^[A-Z]+\d+(:[A-Z]+\d+)?$/i.test(arg)
    const nums = isRange ? rangeCells(arg, sheet)
                         : arg.split(",").map((p) => {
                            const ref = parseRef(p.trim())
                            if (ref) {
                              const v = sheet.rows[ref.row]?.[ref.col] ?? ""
                              const n = parseFloat(v); return isNaN(n) ? 0 : n
                            }
                            const n = parseFloat(p); return isNaN(n) ? 0 : n
                          })
    switch (fn) {
      case "SUM":     return String(nums.reduce((a, b) => a + b, 0))
      case "AVG":
      case "AVERAGE": return nums.length ? String(nums.reduce((a, b) => a + b, 0) / nums.length) : "#DIV/0!"
      case "MIN":     return nums.length ? String(Math.min(...nums)) : ""
      case "MAX":     return nums.length ? String(Math.max(...nums)) : ""
      case "COUNT":   return String(nums.length)
      default:        return "#NAME?"
    }
  }
  // Inline arithmetic: substitute refs, then eval. Strict allowlist of
  // chars to keep it from running arbitrary JS.
  const substituted = expr.replace(/[A-Z]+\d+/g, (ref) => {
    const r = parseRef(ref); if (!r) return "0"
    const v = sheet.rows[r.row]?.[r.col] ?? ""
    const n = parseFloat(v)
    return isNaN(n) ? "0" : String(n)
  })
  if (!/^[\d+\-*/().\s]+$/.test(substituted)) return "#ERROR"
  try {
    // eslint-disable-next-line no-new-func
    const v = Function("\"use strict\"; return (" + substituted + ");")()
    return String(v)
  } catch {
    return "#ERROR"
  }
}

// ── Component ────────────────────────────────────────────────────

export function SpreadsheetEditor({ artifact }: { artifact: Artifact }) {
  const initial = useMemo(() => readSheet(artifact), [artifact.id])
  const [sheet, setSheet] = useState<SheetData>(initial)
  const [title, setTitle] = useState(artifact.title)
  const [active, setActive] = useState<{ row: number; col: number } | null>(null)
  const [editing, setEditing] = useState<{ row: number; col: number; value: string } | null>(null)
  const { status, lastSavedAt, errorMsg, markDirty, saveNow } = useArtifactAutosave(artifact.id)
  const tableRef = useRef<HTMLDivElement>(null)

  // Reset state on artifact swap.
  useEffect(() => {
    setSheet(initial)
    setTitle(artifact.title)
    setActive(null)
    setEditing(null)
  }, [artifact.id, initial])

  const persist = useCallback((next: SheetData) => {
    markDirty({ structured_data: next })
  }, [markDirty])

  const setCell = useCallback((row: number, col: number, value: string) => {
    setSheet((prev) => {
      const next = { cols: [...prev.cols], rows: prev.rows.map((r) => [...r]) }
      while (next.rows.length <= row) next.rows.push(Array(next.cols.length).fill(""))
      while (next.rows[row].length <= col) next.rows[row].push("")
      next.rows[row][col] = value
      persist(next)
      return next
    })
  }, [persist])

  const setColLabel = useCallback((c: number, value: string) => {
    setSheet((prev) => {
      const next = { cols: [...prev.cols], rows: prev.rows }
      next.cols[c] = value
      persist(next)
      return next
    })
  }, [persist])

  const addRow = () => {
    setSheet((prev) => {
      const next = { cols: prev.cols, rows: [...prev.rows, Array(prev.cols.length).fill("")] }
      persist(next); return next
    })
  }
  const addCol = () => {
    setSheet((prev) => {
      const newCol = colLabel(prev.cols.length)
      const next = { cols: [...prev.cols, newCol], rows: prev.rows.map((r) => [...r, ""]) }
      persist(next); return next
    })
  }
  const removeRow = (r: number) => {
    setSheet((prev) => {
      if (prev.rows.length <= 1) return prev
      const next = { cols: prev.cols, rows: prev.rows.filter((_, i) => i !== r) }
      persist(next); return next
    })
  }
  const removeCol = (c: number) => {
    setSheet((prev) => {
      if (prev.cols.length <= 1) return prev
      const next = { cols: prev.cols.filter((_, i) => i !== c), rows: prev.rows.map((row) => row.filter((_, i) => i !== c)) }
      persist(next); return next
    })
  }

  const onTitleChange = (v: string) => { setTitle(v); markDirty({ title: v }) }

  const onCellKey = (e: React.KeyboardEvent, row: number, col: number) => {
    if (editing && editing.row === row && editing.col === col) return // input owns its own keys
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault()
      setEditing({ row, col, value: sheet.rows[row]?.[col] ?? "" })
    } else if (e.key === "ArrowDown") { e.preventDefault(); setActive({ row: Math.min(row + 1, sheet.rows.length - 1), col }) }
    else if (e.key === "ArrowUp")     { e.preventDefault(); setActive({ row: Math.max(row - 1, 0), col }) }
    else if (e.key === "ArrowLeft")   { e.preventDefault(); setActive({ row, col: Math.max(col - 1, 0) }) }
    else if (e.key === "ArrowRight" || e.key === "Tab") { e.preventDefault(); setActive({ row, col: Math.min(col + 1, sheet.cols.length - 1) }) }
    else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); setCell(row, col, "") }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      setEditing({ row, col, value: e.key })
      e.preventDefault()
    }
  }

  const commitEdit = (move: "down" | "right" | "stay") => {
    if (!editing) return
    setCell(editing.row, editing.col, editing.value)
    const { row, col } = editing
    setEditing(null)
    if (move === "down") setActive({ row: Math.min(row + 1, sheet.rows.length - 1), col })
    else if (move === "right") setActive({ row, col: Math.min(col + 1, sheet.cols.length - 1) })
    else setActive({ row, col })
  }

  const display = (raw: string): string => {
    if (raw.startsWith("=")) return evalFormula(raw, sheet)
    return raw
  }

  return (
    <div className="flex flex-col h-full bg-sc-bg">
      <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-sc-border bg-sc-surface/40">
        <input
          value={title}
          onChange={(e) => onTitleChange(e.target.value)}
          className="flex-1 bg-transparent border-none outline-none text-base font-semibold text-sc-text"
          placeholder="Untitled Spreadsheet"
        />
        <button onClick={addRow} className="text-[10px] px-2 py-1 rounded bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1"><Plus size={10} /> Row</button>
        <button onClick={addCol} className="text-[10px] px-2 py-1 rounded bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1"><Plus size={10} /> Col</button>
        <SaveBadge status={status} lastSavedAt={lastSavedAt} errorMsg={errorMsg} />
        <button onClick={saveNow} className="text-[10px] px-2 py-1 rounded bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1"><Save size={11} /> Save</button>
      </div>

      <div ref={tableRef} className="flex-1 overflow-auto">
        <table className="text-xs border-collapse min-w-full">
          <thead className="sticky top-0 bg-sc-surface z-10">
            <tr>
              <th className="w-10 p-1 border border-sc-border text-sc-dim font-normal sticky left-0 bg-sc-surface z-20" />
              {sheet.cols.map((label, c) => (
                <th key={c} className="min-w-[100px] p-1 border border-sc-border text-sc-text font-medium relative group">
                  <input
                    value={label}
                    onChange={(e) => setColLabel(c, e.target.value)}
                    className="w-full bg-transparent border-none outline-none text-center font-medium text-sc-text"
                  />
                  <button
                    onClick={() => removeCol(c)}
                    title="Delete column"
                    className="absolute right-0.5 top-0.5 opacity-0 group-hover:opacity-100 text-sc-dim hover:text-red-400"
                  ><Trash2 size={9} /></button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, r) => (
              <tr key={r} className="group">
                <th className="w-10 p-1 border border-sc-border text-sc-dim font-normal text-center sticky left-0 bg-sc-surface relative">
                  {r + 1}
                  <button
                    onClick={() => removeRow(r)}
                    title="Delete row"
                    className="absolute right-0 top-0 opacity-0 group-hover:opacity-100 text-sc-dim hover:text-red-400"
                  ><Trash2 size={9} /></button>
                </th>
                {sheet.cols.map((_, c) => {
                  const isActive = active?.row === r && active.col === c
                  const isEditing = editing?.row === r && editing.col === c
                  const raw = row[c] ?? ""
                  return (
                    <td
                      key={c}
                      onClick={() => setActive({ row: r, col: c })}
                      onDoubleClick={() => setEditing({ row: r, col: c, value: raw })}
                      onKeyDown={(e) => onCellKey(e, r, c)}
                      tabIndex={0}
                      className={`p-0 border outline-none ${isActive ? "border-sc-accent" : "border-sc-border"} ${raw.startsWith("=") ? "text-emerald-300" : "text-sc-text"}`}
                    >
                      {isEditing ? (
                        <input
                          autoFocus
                          value={editing.value}
                          onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                          onBlur={() => commitEdit("stay")}
                          onKeyDown={(e) => {
                            if (e.key === "Enter")   { e.preventDefault(); commitEdit("down") }
                            else if (e.key === "Tab"){ e.preventDefault(); commitEdit("right") }
                            else if (e.key === "Escape") { setEditing(null) }
                          }}
                          className="w-full px-1 py-0.5 bg-sc-bg border-none outline-none text-xs text-sc-text"
                        />
                      ) : (
                        <span className="block px-1 py-0.5 truncate max-w-[200px]" title={raw}>
                          {display(raw)}
                        </span>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="shrink-0 px-3 py-1 border-t border-sc-border text-[10px] text-sc-dim">
        Formulas: <code className="text-emerald-300">=SUM(A1:A5)</code> · <code className="text-emerald-300">=AVG(B1:B10)</code> · <code className="text-emerald-300">=MIN/MAX/COUNT</code> · <code className="text-emerald-300">=A1+B2*2</code>
      </div>
    </div>
  )
}
