/**
 * Docs — the in-app documentation for SandCastles. A grouped table of contents
 * on the left, a searchable body on the right, rendered from docsContent.ts via
 * the existing ReportMarkdown renderer. Pure client-side (no API/migration) so
 * the docs ship with the dashboard and are always in sync with the build.
 *
 * Deep-linkable: /docs#<section-slug> selects that section.
 */
import { useEffect, useMemo, useState } from "react"
import ReportMarkdown from "../components/ReportMarkdown"
import { Search, X, BookOpen, ArrowRight } from "../components/lucide"
import { DOC_SECTIONS, DOC_GROUPS } from "./docsContent"

export default function Docs() {
  const [active, setActive] = useState<string>(() => {
    const hash = window.location.hash.replace(/^#/, "")
    return DOC_SECTIONS.some((s) => s.slug === hash) ? hash : DOC_SECTIONS[0].slug
  })
  const [query, setQuery] = useState("")

  // Keep the URL hash in sync so sections are shareable / bookmarkable.
  useEffect(() => {
    if (window.location.hash.replace(/^#/, "") !== active) {
      history.replaceState(null, "", `#${active}`)
    }
  }, [active])

  const q = query.trim().toLowerCase()
  const matches = useMemo(() => {
    if (!q) return null
    return DOC_SECTIONS.filter(
      (s) => s.title.toLowerCase().includes(q) || s.summary.toLowerCase().includes(q) || s.body.toLowerCase().includes(q),
    )
  }, [q])

  const current = DOC_SECTIONS.find((s) => s.slug === active) ?? DOC_SECTIONS[0]
  const idx = DOC_SECTIONS.findIndex((s) => s.slug === current.slug)
  const next = DOC_SECTIONS[idx + 1]

  const select = (slug: string) => { setActive(slug); setQuery(""); window.scrollTo({ top: 0, behavior: "smooth" }) }

  return (
    <div className="max-w-6xl">
      <div className="flex items-center gap-2 mb-1">
        <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-sc-accent/15 text-sc-accent"><BookOpen size={17} /></span>
        <h1 className="text-2xl font-bold text-white">Documentation</h1>
      </div>
      <p className="text-sm text-sc-muted mb-6">Everything SandCastles can do, in plain English. {DOC_SECTIONS.length} topics.</p>

      {/* ── Mobile: a compact top-bar selector instead of the full list ── */}
      <div className="lg:hidden mb-4 space-y-2">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-sc-dim" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search docs…"
            className="w-full bg-sc-surface border border-sc-border rounded-lg pl-8 pr-8 py-2 text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent"
          />
          {query && <button onClick={() => setQuery("")} className="absolute right-2 top-1/2 -translate-y-1/2 text-sc-dim hover:text-sc-text"><X size={14} /></button>}
        </div>
        {matches ? (
          <div className="rounded-lg border border-sc-border bg-sc-surface divide-y divide-sc-border max-h-64 overflow-y-auto">
            {matches.length === 0 && <div className="px-3 py-3 text-xs text-sc-dim">No topics match "{query}".</div>}
            {matches.map((s) => (
              <button key={s.slug} onClick={() => select(s.slug)} className="w-full text-left px-3 py-2 hover:bg-sc-elevated">
                <div className="text-sm font-medium text-sc-text truncate">{s.title}</div>
                <div className="text-[11px] text-sc-dim truncate">{s.summary}</div>
              </button>
            ))}
          </div>
        ) : (
          <select
            value={active}
            onChange={(e) => select(e.target.value)}
            className="w-full bg-sc-surface border border-sc-border rounded-lg px-3 py-2.5 text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent"
          >
            {DOC_GROUPS.map((group) => (
              <optgroup key={group} label={group}>
                {DOC_SECTIONS.filter((s) => s.group === group).map((s) => (
                  <option key={s.slug} value={s.slug}>{s.title}</option>
                ))}
              </optgroup>
            ))}
          </select>
        )}
      </div>

      <div className="flex flex-col lg:flex-row gap-6">
        {/* ── Table of contents (desktop sidebar) ───────────────────── */}
        <aside className="hidden lg:block lg:w-64 shrink-0 lg:sticky lg:top-4 lg:self-start">
          <div className="relative mb-3">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-sc-dim" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search docs…"
              className="w-full bg-sc-surface border border-sc-border rounded-lg pl-8 pr-8 py-2 text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent"
            />
            {query && <button onClick={() => setQuery("")} className="absolute right-2 top-1/2 -translate-y-1/2 text-sc-dim hover:text-sc-text"><X size={14} /></button>}
          </div>

          {matches ? (
            <div className="space-y-1">
              <div className="text-[11px] uppercase tracking-wide text-sc-dim px-2 py-1">{matches.length} result{matches.length === 1 ? "" : "s"}</div>
              {matches.map((s) => (
                <button key={s.slug} onClick={() => select(s.slug)} className="w-full text-left px-2 py-1.5 rounded-lg text-sm text-sc-text hover:bg-sc-elevated">
                  <div className="font-medium truncate">{s.title}</div>
                  <div className="text-[11px] text-sc-dim truncate">{s.summary}</div>
                </button>
              ))}
              {matches.length === 0 && <div className="px-2 py-3 text-xs text-sc-dim">No topics match "{query}".</div>}
            </div>
          ) : (
            <nav className="space-y-4">
              {DOC_GROUPS.map((group) => (
                <div key={group}>
                  <div className="text-[11px] uppercase tracking-wide text-sc-dim px-2 mb-1">{group}</div>
                  <div className="space-y-0.5">
                    {DOC_SECTIONS.filter((s) => s.group === group).map((s) => (
                      <button
                        key={s.slug}
                        onClick={() => select(s.slug)}
                        className={`w-full text-left px-2 py-1.5 rounded-lg text-sm transition-colors ${s.slug === active ? "bg-sc-accent/15 text-sc-accent font-medium" : "text-sc-text hover:bg-sc-elevated"}`}
                      >
                        {s.title}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </nav>
          )}
        </aside>

        {/* ── Body ──────────────────────────────────────────────────── */}
        <main className="min-w-0 flex-1">
          <article className="rounded-xl border border-sc-border bg-sc-surface p-6 sm:p-8">
            <div className="text-[11px] uppercase tracking-wide text-sc-dim mb-2">{current.group}</div>
            <ReportMarkdown content={current.body} />
          </article>

          {next && (
            <button onClick={() => select(next.slug)} className="mt-4 w-full flex items-center justify-between gap-2 p-4 rounded-xl border border-sc-border bg-sc-surface hover:border-sc-accent-hover/60 hover:bg-sc-elevated transition-colors group">
              <div className="text-left">
                <div className="text-[11px] text-sc-dim">Next</div>
                <div className="text-sm font-medium text-white">{next.title}</div>
              </div>
              <ArrowRight size={16} className="text-sc-muted group-hover:text-sc-accent" />
            </button>
          )}
        </main>
      </div>
    </div>
  )
}
