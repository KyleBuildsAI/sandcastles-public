import { useState, useEffect, useRef, type RefObject } from "react"
import {
  Search, List, LayoutGrid, ArrowUp, ArrowDown, Lock, Loader2,
  File, FileText, Film, Music, FileArchive, Image as ImageIcon,
} from "../components/lucide"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { useLibrary, type LibraryItem, type LibraryCategory, type LibrarySort, type LibraryOrder } from "../hooks/useLibrary"

const PAGE = 50

// "All" was dropped on purpose: every file lands in exactly one of these four,
// with "Files" acting as the catch-all for anything that isn't a/v/image.
const CATEGORY_TABS: Array<{ key: LibraryCategory; label: string }> = [
  { key: "image", label: "Images" },
  { key: "video", label: "Videos" },
  { key: "audio", label: "Audio" },
  { key: "file", label: "Files" },
]

function humanSize(raw: number | string): string {
  const bytes = Number(raw)
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  const units = ["B", "KB", "MB", "GB", "TB"]
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const val = bytes / Math.pow(1024, i)
  return `${i === 0 ? Math.round(val) : val.toFixed(val >= 100 ? 0 : 1)} ${units[i]}`
}

// The endpoint emits privacy_tier as the raw tier ('local' | 'cloud'); 'local'
// is the private one. We also accept the literal 'private' defensively.
function isPrivate(item: LibraryItem): boolean {
  return item.privacy_tier === "local" || item.privacy_tier === "private"
}

function fileExt(name: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/)
  return m ? m[1] : ""
}

const MD_EXTS = new Set(["md", "markdown", "mdx"])
const TEXT_EXTS = new Set([
  "txt", "text", "log", "json", "csv", "tsv", "yaml", "yml", "xml", "html", "htm",
  "css", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "sh", "bash", "go", "rs",
  "rb", "java", "kt", "c", "cc", "cpp", "h", "hpp", "sql", "toml", "ini", "conf", "env",
])

type FileKind = "markdown" | "text" | "pdf" | "docx" | "xlsx" | "doc"

// Decide how a "file"-category item should preview, from mime first then extension.
function filePreviewKind(item: LibraryItem): FileKind {
  const mime = item.mime_type ?? ""
  const ext = fileExt(item.name)
  if (mime === "application/pdf" || ext === "pdf") return "pdf"
  if (mime.includes("wordprocessingml.document") || ext === "docx") return "docx"
  if (mime.includes("spreadsheetml.sheet") || mime === "application/vnd.ms-excel" || ["xlsx", "xls", "xlsm", "xlsb"].includes(ext)) return "xlsx"
  if (mime === "text/markdown" || MD_EXTS.has(ext)) return "markdown"
  if (mime.startsWith("text/") || mime.includes("json") || mime.includes("xml") || TEXT_EXTS.has(ext)) return "text"
  return "doc"
}

// A render helper (not a component): returns a JSX element built from a literal
// lucide tag, so the element type stays static and react-hooks/static-components
// is satisfied. Picks the icon by category then mime.
function typeIconEl(item: LibraryItem, size: number, className: string) {
  const mime = item.mime_type ?? ""
  if (item.category === "image") return <ImageIcon size={size} className={className} />
  if (mime.startsWith("video/")) return <Film size={size} className={className} />
  if (mime.startsWith("audio/")) return <Music size={size} className={className} />
  if (mime.startsWith("text/") || mime.includes("pdf") || mime.includes("json") ||
      mime.includes("word") || mime.includes("document") || mime.includes("sheet") || mime.includes("excel")) return <FileText size={size} className={className} />
  if (mime.includes("zip") || mime.includes("tar") || mime.includes("compress") || mime.includes("archive")) return <FileArchive size={size} className={className} />
  return <File size={size} className={className} />
}

// Defer heavy previews (text fetch, pdf render) until the card scrolls near the
// viewport, so a library of 50 files doesn't fetch/render everything at once.
function useInView(): [RefObject<HTMLDivElement | null>, boolean] {
  const ref = useRef<HTMLDivElement | null>(null)
  const [inView, setInView] = useState(false)
  useEffect(() => {
    if (inView) return
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setInView(true); io.disconnect() }
    }, { rootMargin: "300px" })
    io.observe(el)
    return () => io.disconnect()
  }, [inView])
  return [ref, inView]
}

function PreviewSkeleton() {
  return (
    <div className="w-full aspect-square bg-sc-surface flex items-center justify-center">
      <Loader2 size={18} className="text-sc-dim animate-spin" />
    </div>
  )
}

// Fallback tile for Office docs, archives, and anything without a client-side
// renderer: big type icon + extension chip. Best-effort until we ship server
// thumbnails (docx/xlsx can't be rendered in the browser without heavy libs).
function DocCard({ item }: { item: LibraryItem }) {
  const ext = fileExt(item.name)
  return (
    <div className="w-full aspect-square flex flex-col items-center justify-center gap-2 bg-sc-bg p-3">
      {typeIconEl(item, 40, "text-sc-accent")}
      {ext && (
        <span className="px-1.5 py-0.5 rounded bg-sc-surface border border-sc-border text-[9px] uppercase tracking-wide text-sc-muted">
          {ext}
        </span>
      )}
    </div>
  )
}

// Module-level cache of rendered previews (one string per source URL: snippet
// text, converted HTML, or a rendered PDF data URL). It survives component
// unmount/remount and route changes for the whole SPA session, so scrolling
// away and back - or leaving and re-entering the Library - shows the preview
// instantly instead of re-fetching and re-rendering every file. The raw bytes
// are separately kept by the browser via the serve endpoints' Cache-Control
// headers; this layer avoids the pdf/docx/xlsx re-render on top of that.
const previewCache = new Map<string, string>()
const pkey = (kind: string, url: string) => `${kind}:${url}`

// Fetches the first 16 KB of a text/markdown file (Range keeps big files cheap)
// and renders a clipped snippet with a fade-out at the bottom.
function TextPreview({ item, markdown }: { item: LibraryItem; markdown: boolean }) {
  const key = pkey("text", item.serve_url)
  const [text, setText] = useState<string | null>(() => previewCache.get(key) ?? null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (previewCache.has(key)) { setText(previewCache.get(key)!); return }
    let alive = true
    fetch(item.serve_url, { headers: { Range: "bytes=0-16383" }, credentials: "same-origin" })
      .then((r) => (r.ok || r.status === 206 ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => { const snip = t.slice(0, 6000); previewCache.set(key, snip); if (alive) setText(snip) })
      .catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [item.serve_url, key])

  if (failed) return <DocCard item={item} />
  if (text === null) return <PreviewSkeleton />
  return (
    <div className="relative w-full aspect-square overflow-hidden bg-sc-bg">
      {markdown ? (
        <div className="p-2 text-[9px] leading-snug text-sc-text-secondary [&_*]:!my-0.5 [&_h1]:text-[13px] [&_h1]:font-semibold [&_h2]:text-[11px] [&_h2]:font-semibold [&_code]:text-[8px] [&_pre]:overflow-hidden [&_ul]:pl-3 [&_ol]:pl-3 [&_img]:hidden">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{ a: ({ children }) => <span>{children}</span>, img: () => null }}
          >
            {text}
          </ReactMarkdown>
        </div>
      ) : (
        <pre className="p-2 text-[8px] leading-tight whitespace-pre-wrap break-words font-mono text-sc-text-secondary">{text}</pre>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-sc-bg to-transparent" />
    </div>
  )
}

// Renders page 1 of a PDF to a canvas thumbnail via pdfjs (dynamic import so it
// only loads when a PDF is actually shown). Mirrors pages/Headhunter.tsx setup.
function PdfPreview({ item }: { item: LibraryItem }) {
  const key = pkey("pdf", item.serve_url)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [failed, setFailed] = useState(false)
  // Once rendered, we keep the thumbnail as a data URL so a remount reuses it as
  // a cheap <img> instead of re-downloading the PDF and re-running pdfjs.
  const [dataUrl, setDataUrl] = useState<string | null>(() => previewCache.get(key) ?? null)
  useEffect(() => {
    if (previewCache.has(key)) { setDataUrl(previewCache.get(key)!); return }
    let alive = true
    ;(async () => {
      try {
        const pdfjs = await import("pdfjs-dist")
        const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
        const doc = await pdfjs.getDocument({ url: item.serve_url, withCredentials: true }).promise
        if (!alive) return
        const page = await doc.getPage(1)
        const base = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: 320 / base.width })
        const canvas = canvasRef.current
        const ctx = canvas?.getContext("2d")
        if (!canvas || !ctx) return
        canvas.width = viewport.width
        canvas.height = viewport.height
        await page.render({ canvas, canvasContext: ctx, viewport }).promise
        if (!alive) return
        const url = canvas.toDataURL("image/png")
        previewCache.set(key, url)
        setDataUrl(url)
      } catch {
        if (alive) setFailed(true)
      }
    })()
    return () => { alive = false }
  }, [item.serve_url, key])

  if (failed) return <DocCard item={item} />
  return (
    <div className="relative w-full aspect-square overflow-hidden bg-white">
      {!dataUrl && <div className="absolute inset-0"><PreviewSkeleton /></div>}
      {/* First render draws to the canvas (then caches its data URL); cached
          mounts skip pdfjs entirely and just show the image. */}
      {dataUrl ? (
        <img src={dataUrl} alt="" className="w-full block" />
      ) : (
        <canvas ref={canvasRef} className="w-full block" />
      )}
    </div>
  )
}

// Word (.docx): mammoth converts the OOXML to semantic HTML in the browser. Its
// output is a fixed, safe set of elements (no scripts), so dangerouslySetInnerHTML
// is acceptable here; images are hidden to keep the tile light.
function DocxPreview({ item }: { item: LibraryItem }) {
  const key = pkey("docx", item.serve_url)
  const [html, setHtml] = useState<string | null>(() => previewCache.get(key) ?? null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (previewCache.has(key)) { setHtml(previewCache.get(key)!); return }
    let alive = true
    ;(async () => {
      try {
        const res = await fetch(item.serve_url, { credentials: "same-origin" })
        if (!res.ok) throw new Error(String(res.status))
        const arrayBuffer = await res.arrayBuffer()
        const mammoth = await import("mammoth")
        const { value } = await mammoth.convertToHtml({ arrayBuffer })
        const out = value || ""
        previewCache.set(key, out)
        if (alive) setHtml(out)
      } catch { if (alive) setFailed(true) }
    })()
    return () => { alive = false }
  }, [item.serve_url, key])

  if (failed) return <DocCard item={item} />
  if (html === null) return <PreviewSkeleton />
  return (
    <div className="relative w-full aspect-square overflow-hidden bg-white text-black">
      <div
        className="p-2 text-[9px] leading-snug [&_*]:!my-0.5 [&_h1]:text-[13px] [&_h1]:font-semibold [&_h2]:text-[11px] [&_h2]:font-semibold [&_table]:text-[7px] [&_td]:border [&_td]:border-gray-300 [&_td]:px-0.5 [&_img]:hidden [&_a]:text-blue-700"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-white to-transparent" />
    </div>
  )
}

// Excel (.xlsx/.xls): SheetJS reads the workbook and renders the first sheet as
// an HTML table. The range is clamped so a huge sheet stays a light thumbnail.
function XlsxPreview({ item }: { item: LibraryItem }) {
  const key = pkey("xlsx", item.serve_url)
  const [html, setHtml] = useState<string | null>(() => previewCache.get(key) ?? null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (previewCache.has(key)) { setHtml(previewCache.get(key)!); return }
    let alive = true
    ;(async () => {
      try {
        const res = await fetch(item.serve_url, { credentials: "same-origin" })
        if (!res.ok) throw new Error(String(res.status))
        const data = new Uint8Array(await res.arrayBuffer())
        const XLSX = await import("xlsx")
        const wb = XLSX.read(data, { type: "array" })
        const ws = wb.Sheets[wb.SheetNames[0]]
        if (!ws) throw new Error("empty workbook")
        if (ws["!ref"]) {
          const r = XLSX.utils.decode_range(ws["!ref"])
          r.e.r = Math.min(r.e.r, r.s.r + 30)
          r.e.c = Math.min(r.e.c, r.s.c + 12)
          ws["!ref"] = XLSX.utils.encode_range(r)
        }
        const out = XLSX.utils.sheet_to_html(ws)
        previewCache.set(key, out)
        if (alive) setHtml(out)
      } catch { if (alive) setFailed(true) }
    })()
    return () => { alive = false }
  }, [item.serve_url, key])

  if (failed) return <DocCard item={item} />
  if (html === null) return <PreviewSkeleton />
  return (
    <div className="relative w-full aspect-square overflow-hidden bg-white text-black">
      <div
        className="p-1 text-[7px] leading-tight [&_table]:border-collapse [&_td]:border [&_td]:border-gray-300 [&_td]:px-1 [&_td]:py-0.5 [&_td]:whitespace-nowrap [&_th]:border [&_th]:border-gray-300 [&_th]:px-1"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-white to-transparent" />
    </div>
  )
}

function FilePreview({ item }: { item: LibraryItem }) {
  const [ref, inView] = useInView()
  const kind = filePreviewKind(item)
  return (
    <div ref={ref} className="w-full">
      {!inView || kind === "doc" ? (
        <DocCard item={item} />
      ) : kind === "pdf" ? (
        <PdfPreview item={item} />
      ) : kind === "docx" ? (
        <DocxPreview item={item} />
      ) : kind === "xlsx" ? (
        <XlsxPreview item={item} />
      ) : (
        <TextPreview item={item} markdown={kind === "markdown"} />
      )}
    </div>
  )
}

// Category-appropriate preview for a grid tile. Images/video/audio use the raw
// serve_url (authorized by the httpOnly session cookie - an <img>/<video> can't
// send a Bearer header); files get a rendered content preview. Falls back to the
// type icon if media fails to load.
function Thumb({ item }: { item: LibraryItem }) {
  const [errored, setErrored] = useState(false)
  if (item.category === "image" && !errored) {
    return (
      <img
        src={item.serve_url}
        alt={item.name}
        loading="lazy"
        onError={() => setErrored(true)}
        className="w-full aspect-square object-cover bg-black"
      />
    )
  }
  if (item.category === "video" && !errored) {
    return (
      <video
        src={item.serve_url}
        controls
        preload="metadata"
        playsInline
        onClick={(e) => e.stopPropagation()}
        onError={() => setErrored(true)}
        className="w-full aspect-square object-cover bg-black"
      />
    )
  }
  if (item.category === "audio" && !errored) {
    return (
      <div className="w-full aspect-square flex flex-col items-center justify-center gap-2 bg-sc-bg p-2" onClick={(e) => e.stopPropagation()}>
        {typeIconEl(item, 32, "text-sc-accent")}
        <audio src={item.serve_url} controls preload="none" onError={() => setErrored(true)} className="w-full" />
      </div>
    )
  }
  if (item.category === "file") {
    return <FilePreview item={item} />
  }
  return (
    <div className="w-full aspect-square flex items-center justify-center bg-sc-bg">
      {typeIconEl(item, 36, "text-sc-meta")}
    </div>
  )
}

function PrivateBadge() {
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 text-[10px] shrink-0">
      <Lock size={10} /> Private
    </span>
  )
}

export default function Library() {
  const [category, setCategory] = useState<LibraryCategory>("image")
  const [sort, setSort] = useState<LibrarySort>("modified")
  const [order, setOrder] = useState<LibraryOrder>("desc")
  // Grid (previews) is the default - the whole point is to see the content, not
  // a list of names. The list toggle stays for dense scanning.
  const [view, setView] = useState<"list" | "grid">("grid")
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [limit, setLimit] = useState(PAGE)

  // Debounced search, same 300ms pattern as pages/Skills.tsx.
  useEffect(() => {
    const t = setTimeout(() => { setDebouncedSearch(search); setLimit(PAGE) }, 300)
    return () => clearTimeout(t)
  }, [search])

  // "Load more" grows the page size and refetches from offset 0, so the sorted
  // set stays stable and no row is dropped or duplicated as more loads.
  const filters = { category, sort, order, q: debouncedSearch || undefined, limit, offset: 0 }
  const { data, isLoading } = useLibrary(filters)

  const items = data?.items ?? []
  const total = data?.total ?? 0

  const pickCategory = (c: LibraryCategory) => { setCategory(c); setLimit(PAGE) }

  const clickSort = (col: LibrarySort) => {
    if (sort === col) setOrder(order === "asc" ? "desc" : "asc")
    else { setSort(col); setOrder(col === "name" ? "asc" : "desc") }
    setLimit(PAGE)
  }

  // Render helper (function, not a component) so the element type stays static.
  const sortArrow = (col: LibrarySort) => {
    if (sort !== col) return null
    return order === "asc"
      ? <ArrowUp size={12} className="inline ml-1" />
      : <ArrowDown size={12} className="inline ml-1" />
  }

  const headerCls = (col: LibrarySort) =>
    `text-left p-3 cursor-pointer select-none hover:text-sc-text-bright ${sort === col ? "text-sc-text-bright" : ""}`

  return (
    <div className="space-y-4 max-w-6xl">
      {/* Header + search */}
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-2xl font-bold text-white">Library</h1>
        <div className="relative flex-1 min-w-[200px]">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-sc-dim" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search files and artifacts..."
            className="w-full pl-9 pr-3 py-2 rounded-lg bg-sc-surface border border-sc-border text-white text-sm focus:outline-none focus:ring-1 focus:ring-sc-accent"
          />
        </div>
      </div>

      {/* Tabs + view toggle */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex gap-1">
          {CATEGORY_TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => pickCategory(t.key)}
              className={`px-3 py-1.5 rounded text-sm ${category === t.key ? "bg-sc-accent text-white" : "bg-sc-surface border border-sc-border text-sc-muted hover:text-white"}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-sc-dim">{total} item{total === 1 ? "" : "s"}</span>
          <div className="flex rounded-lg border border-sc-border overflow-hidden">
            <button onClick={() => setView("grid")} title="Grid view"
              className={`p-1.5 ${view === "grid" ? "bg-sc-accent text-white" : "bg-sc-surface text-sc-muted hover:text-white"}`}>
              <LayoutGrid size={16} />
            </button>
            <button onClick={() => setView("list")} title="List view"
              className={`p-1.5 ${view === "list" ? "bg-sc-accent text-white" : "bg-sc-surface text-sc-muted hover:text-white"}`}>
              <List size={16} />
            </button>
          </div>
        </div>
      </div>

      {/* Content */}
      {isLoading ? (
        <p className="text-sc-dim">Loading...</p>
      ) : items.length === 0 ? (
        <div className="border border-sc-border rounded-lg p-10 text-center text-sc-meta">No items found</div>
      ) : view === "list" ? (
        <div className="border border-sc-border rounded-lg overflow-x-auto">
          <table className="w-full min-w-[600px] text-sm">
            <thead className="bg-sc-surface text-sc-muted text-xs">
              <tr>
                <th className={headerCls("name")} onClick={() => clickSort("name")}>Name{sortArrow("name")}</th>
                <th className={headerCls("modified")} onClick={() => clickSort("modified")}>Added{sortArrow("modified")}</th>
                <th className={headerCls("size")} onClick={() => clickSort("size")}>Size{sortArrow("size")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                  <tr
                    key={item.id}
                    onClick={() => window.open(item.serve_url, "_blank", "noopener,noreferrer")}
                    className="border-t border-sc-border hover:bg-sc-surface/50 cursor-pointer"
                  >
                    <td className="p-3 text-sc-text-secondary max-w-md">
                      <div className="flex items-center gap-2 min-w-0">
                        {typeIconEl(item, 16, "text-sc-dim shrink-0")}
                        <span className="truncate" title={item.name}>{item.name}</span>
                        {isPrivate(item) && <PrivateBadge />}
                      </div>
                    </td>
                    <td className="p-3 text-sc-dim whitespace-nowrap">{new Date(item.created_at).toLocaleString()}</td>
                    <td className="p-3 text-sc-dim whitespace-nowrap">{humanSize(item.size_bytes)}</td>
                  </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {items.map((item) => (
            <button
              key={item.id}
              onClick={() => window.open(item.serve_url, "_blank", "noopener,noreferrer")}
              className="text-left rounded-lg border border-sc-border bg-sc-surface overflow-hidden hover:border-sc-border-strong transition-colors"
            >
              <Thumb item={item} />
              <div className="p-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-sc-text-secondary truncate flex-1" title={item.name}>{item.name}</span>
                  {isPrivate(item) && <Lock size={11} className="text-amber-400 shrink-0" />}
                </div>
                <div className="text-[10px] text-sc-dim mt-0.5">{humanSize(item.size_bytes)}</div>
              </div>
            </button>
          ))}
        </div>
      )}

      {/* Load more */}
      {!isLoading && items.length < total && (
        <div className="flex justify-center">
          <button
            onClick={() => setLimit((l) => l + PAGE)}
            className="px-4 py-2 rounded-lg bg-sc-surface border border-sc-border text-sc-text-secondary text-sm hover:bg-sc-elevated"
          >
            Load more ({items.length} of {total})
          </button>
        </div>
      )}
    </div>
  )
}
