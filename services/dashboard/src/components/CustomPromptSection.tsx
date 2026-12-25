/**
 * Custom Default Instructions - a free-text block stored in core memory under
 * the key "default_prompt_instructions" and included in every chat message.
 * Lives on the Memory page (it IS core memory); moved here from Settings.
 */
import { useState, useEffect } from "react"
import { apiFetch } from "../lib/api"

export default function CustomPromptSection() {
  const [instructions, setInstructions] = useState("")
  const [saved, setSaved] = useState(false)
  const [loading, setLoading] = useState(true)

  // Load current custom instructions from core memory
  useEffect(() => {
    apiFetch<{ items: Array<{ key: string; value: string }> }>("/v1/memory/core")
      .then((d) => {
        const item = d.items.find((i) => i.key === "default_prompt_instructions")
        if (item) setInstructions(item.value)
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  const handleSave = async () => {
    try {
      await apiFetch("/v1/memory/core", {
        method: "POST",
        body: JSON.stringify({ key: "default_prompt_instructions", value: instructions }),
      })
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch {
      // silent
    }
  }

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <h2 className="text-sm font-medium text-sc-muted mb-1">Custom Default Instructions</h2>
      <p className="text-xs text-sc-dim mb-3">These instructions are included in every chat message as part of your core memory context. Use them to set your preferred tone, format, or rules.</p>
      {loading ? (
        <div className="text-xs text-sc-dim animate-pulse">Loading...</div>
      ) : (
        <>
          <textarea
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="e.g., Always respond concisely. Use code blocks for any code. Prefer TypeScript examples."
            rows={5}
            className="w-full px-3 py-2 rounded-lg bg-sc-bg border border-sc-border text-white text-sm focus:outline-none focus:ring-1 focus:ring-sc-accent resize-y"
          />
          <div className="flex items-center gap-2 mt-2">
            <button onClick={handleSave} className="px-4 py-2 rounded-lg bg-sc-accent hover:bg-sc-accent-strong text-white text-sm font-medium">Save</button>
            {saved && <span className="text-green-400 text-xs">Saved!</span>}
            {instructions && (
              <button onClick={() => { setInstructions(""); handleSave() }} className="text-xs text-sc-dim hover:text-red-400 ml-auto">Clear</button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
