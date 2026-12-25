/**
 * ImageGenDialog - modal for generating images via OpenAI gpt-image-1
 * (DALL-E 3 successor) or Google gemini-2.5-flash-image (Nano
 * Banana).
 *
 * On success the dialog closes and the parent receives the new
 * artifact id + conversation id so it can switch to the conversation
 * (auto-created if needed) and open Canvas on the result.
 */
import { useEffect, useRef, useState } from "react"
import { Sparkles, Image as ImageIcon, X, Loader2, AlertCircle } from "../../components/lucide"
import { apiFetch } from "../../lib/api"

const EXAMPLES = [
  "a hyper-realistic medieval sandcastle at golden hour",
  "isometric pixel-art coffee shop, cozy, soft lighting",
  "cyberpunk skyline reflected in a puddle, neon, rainy night",
  "minimalist line drawing of an octopus reading a book",
] as const

interface GenerateResponse {
  file: { id: string; original_filename: string; mime_type: string; size_bytes: number }
  artifact_id: string | null
  provider: "openai" | "gemini"
  model: string
  url: string
}

export function ImageGenDialog({
  conversationId, projectId, defaultPrompt, onClose, onGenerated,
}: {
  conversationId: string | null
  projectId: string | null
  defaultPrompt?: string
  onClose: () => void
  onGenerated: (result: { artifactId: string | null; fileId: string; conversationId: string | null; url: string; prompt: string }) => void
}) {
  const [prompt, setPrompt] = useState(defaultPrompt ?? "")
  const [provider, setProvider] = useState<"auto" | "openai" | "gemini">("auto")
  const [size, setSize] = useState<"1024x1024" | "1792x1024" | "1024x1792">("1024x1024")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { taRef.current?.focus() }, [])

  const submit = async () => {
    const p = prompt.trim()
    if (!p || busy) return
    setBusy(true); setError(null)
    try {
      const r = await apiFetch<GenerateResponse>("/v1/images/generate", {
        method: "POST",
        body: JSON.stringify({
          prompt: p,
          model: provider,
          size,
          conversation_id: conversationId ?? undefined,
          project_id: projectId ?? undefined,
        }),
      })
      onGenerated({
        artifactId: r.artifact_id,
        fileId: r.file.id,
        conversationId,
        url: r.url,
        prompt: p,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4" onClick={() => !busy && onClose()}>
      <div className="bg-sc-surface border border-sc-border rounded-2xl max-w-xl w-full p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <ImageIcon size={18} className="text-pink-400" />
            <h2 className="text-base font-semibold text-sc-text">Generate image</h2>
          </div>
          <button onClick={onClose} disabled={busy} className="text-sc-muted hover:text-sc-text p-1"><X size={16} /></button>
        </div>
        <p className="text-xs text-sc-dim mb-3">Describe what you want. The result will appear in Canvas as an image artifact you can save to chat or to a project.</p>

        <textarea
          ref={taRef}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit() }}
          rows={4}
          maxLength={4000}
          disabled={busy}
          placeholder="e.g. cinematic shot of a toy ship sailing across a coffee cup"
          className="w-full bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sm text-sc-text disabled:opacity-50 focus:outline-none focus:border-sc-border-strong"
        />
        <div className="text-[10px] text-sc-dim text-right mb-3">{prompt.length}/4000</div>

        <div className="mb-3">
          <div className="text-[10px] uppercase tracking-wide text-sc-dim mb-1.5">Try one</div>
          <div className="flex flex-wrap gap-1.5">
            {EXAMPLES.map((ex) => (
              <button key={ex} type="button" onClick={() => setPrompt(ex)} disabled={busy}
                className="text-[11px] px-2 py-1 rounded-full bg-sc-elevated border border-sc-border text-sc-text hover:bg-sc-surface disabled:opacity-50">
                {ex}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 mb-3">
          <div>
            <label className="text-[10px] uppercase tracking-wide text-sc-dim block mb-1">Model</label>
            <select
              value={provider} onChange={(e) => setProvider(e.target.value as typeof provider)} disabled={busy}
              className="w-full bg-sc-elevated border border-sc-border rounded px-2 py-1.5 text-xs text-sc-text disabled:opacity-50"
            >
              <option value="auto">Auto (cheapest available)</option>
              <option value="gemini">Gemini Nano Banana (gemini-2.5-flash-image)</option>
              <option value="openai">OpenAI gpt-image-1 (DALL-E 3 class)</option>
            </select>
          </div>
          <div>
            <label className="text-[10px] uppercase tracking-wide text-sc-dim block mb-1">Size</label>
            <select
              value={size} onChange={(e) => setSize(e.target.value as typeof size)} disabled={busy}
              className="w-full bg-sc-elevated border border-sc-border rounded px-2 py-1.5 text-xs text-sc-text disabled:opacity-50"
            >
              <option value="1024x1024">Square - 1024×1024</option>
              <option value="1792x1024">Landscape - 1792×1024</option>
              <option value="1024x1792">Portrait - 1024×1792</option>
            </select>
          </div>
        </div>

        {error && (
          <div className="mb-3 px-2.5 py-1.5 rounded bg-red-500/10 border border-red-500/30 text-[11px] text-red-300 flex items-start gap-1.5">
            <AlertCircle size={11} className="shrink-0 mt-0.5" />
            <span className="break-all">{error}</span>
          </div>
        )}

        <div className="flex items-center justify-between">
          <span className="text-[10px] text-sc-dim">⌘/Ctrl + Enter to generate</span>
          <div className="flex gap-2">
            <button onClick={onClose} disabled={busy}
              className="px-3 py-1.5 rounded-lg text-xs text-sc-muted hover:text-sc-text">Cancel</button>
            <button onClick={submit} disabled={!prompt.trim() || busy}
              className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs bg-gradient-to-r from-pink-500 to-purple-600 text-white hover:brightness-110 disabled:opacity-50">
              {busy ? <><Loader2 size={12} className="animate-spin" /> Generating…</> : <><Sparkles size={12} /> Generate</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
