import { useState, useRef, useEffect } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { useAuth } from "../lib/auth"
import { Sparkles, Upload, Trash, Loader2, Save, LogOut, Check, Pencil } from "../components/lucide"

interface Profile { username: string; avatar_url: string | null; avatar_prompt: string | null }
interface AvatarModelInfo { id: string; name: string; description: string; category: "ai" | "deterministic"; promptAware: boolean; speed: string; requiresKey?: string }

/**
 * The profile editor: avatar (generate / upload / remove), username, logout.
 * Rendered as a section on the Settings page and, on mobile, inside
 * ProfileDialog's modal wrapper. `onLogout` lets the modal close itself after
 * logging out; on the Settings page it is omitted.
 */
export default function ProfilePanel({ onLogout }: { onLogout?: () => void }) {
  const qc = useQueryClient()
  const { logout } = useAuth()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [usernameEdit, setUsernameEdit] = useState<string | null>(null)
  const [customPrompt, setCustomPrompt] = useState("")
  const [showPrompt, setShowPrompt] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)
  const [selectedModel, setSelectedModel] = useState<string>("")
  const [highlightModel, setHighlightModel] = useState(false)
  const [elapsed, setElapsed] = useState(0)

  const { data: profile, isLoading } = useQuery({
    queryKey: ["profile"],
    queryFn: () => apiFetch<Profile>("/v1/profile"),
  })

  const { data: modelData } = useQuery({
    queryKey: ["avatar-models"],
    queryFn: () => apiFetch<{ models: AvatarModelInfo[]; available: { openai: boolean; google: boolean } }>("/v1/avatar/models"),
  })

  useEffect(() => {
    if (profile && usernameEdit === null) setUsernameEdit(profile.username)
  }, [profile, usernameEdit])

  useEffect(() => {
    if (profile?.avatar_prompt && !customPrompt) setCustomPrompt(profile.avatar_prompt)
  }, [profile, customPrompt])

  const saveName = useMutation({
    mutationFn: (username: string) => apiFetch<Profile>("/v1/profile", { method: "PUT", body: JSON.stringify({ username }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["profile"] }),
  })

  const generate = useMutation({
    mutationFn: (prompt?: string) => apiFetch<{ avatar_url: string }>("/v1/profile/avatar/generate", {
      method: "POST", body: JSON.stringify({ prompt: prompt?.trim() || undefined, model: selectedModel }),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["profile"] })
      setGenError(null)
      // Return to the clean view once the new avatar is in.
      setShowPrompt(false)
      setHighlightModel(false)
    },
    onError: (err) => setGenError(err instanceof Error ? err.message : "Failed"),
  })

  const upload = useMutation({
    mutationFn: (data: { image_base64: string; mime_type: string }) =>
      apiFetch<{ avatar_url: string }>("/v1/profile/avatar/upload", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["profile"] }); setGenError(null) },
    onError: (err) => setGenError(err instanceof Error ? err.message : "Upload failed"),
  })

  const clear = useMutation({
    mutationFn: () => apiFetch("/v1/profile/avatar", { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["profile"] }),
  })

  // Tick an elapsed-seconds counter while a generation is in flight so the user
  // sees progress (Fast/Pollinations can take 20-60s).
  useEffect(() => {
    if (!generate.isPending) { setElapsed(0); return }
    const started = Date.now()
    setElapsed(0)
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(id)
  }, [generate.isPending])

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 7 * 1024 * 1024) { setGenError("File too large (max 7MB)"); return }
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result as string
      const base64 = result.split(",")[1]
      upload.mutate({ image_base64: base64, mime_type: file.type || "image/png" })
    }
    reader.readAsDataURL(file)
  }

  const displayName = profile?.username ?? "User"
  const initial = displayName.charAt(0).toUpperCase()

  // Regenerate/Generate no longer fires generation directly. It opens the
  // customize panel, seeds a starting prompt, and nudges the user to pick an
  // image model. Generation only happens on "Generate with this prompt".
  const openCustomize = () => {
    setGenError(null)
    setShowPrompt(true)
    if (!customPrompt.trim()) {
      setCustomPrompt(profile?.avatar_prompt?.trim() || `Profile avatar for a user named "${displayName}"`)
    }
    if (!selectedModel) setHighlightModel(true)
  }

  const runGenerate = () => {
    if (!selectedModel) { setHighlightModel(true); return }
    setHighlightModel(false)
    generate.mutate(customPrompt)
  }

  if (isLoading) {
    return <div className="flex justify-center py-8"><Loader2 size={20} className="animate-spin text-sc-dim" /></div>
  }

  return (
    <div className="space-y-5">
      {/* Avatar */}
      <div className="flex flex-col items-center gap-3">
        <div className="relative w-24 h-24">
          {profile?.avatar_url ? (
            <img src={profile.avatar_url} alt={displayName} className="w-24 h-24 rounded-full object-cover border-2 border-sc-border-strong" />
          ) : (
            <div className="w-24 h-24 rounded-full bg-gradient-to-br from-sc-accent to-purple-600 flex items-center justify-center text-white font-bold text-3xl border-2 border-sc-border-strong">
              {initial}
            </div>
          )}
          {generate.isPending && (
            <div className="absolute inset-0 rounded-full bg-black/60 backdrop-blur-[1px] flex flex-col items-center justify-center gap-1 border-2 border-sc-accent">
              <Loader2 size={24} className="animate-spin text-sc-accent" />
              <span className="text-[11px] font-medium text-white tabular-nums">{elapsed}s</span>
            </div>
          )}
        </div>

        {/* Live progress while a generation is running */}
        {generate.isPending && (
          <div className="w-full">
            <div className="h-1 w-full rounded-full bg-sc-elevated overflow-hidden">
              <div className="h-full w-1/3 rounded-full bg-sc-accent animate-pulse" />
            </div>
            <p className="text-[10px] text-sc-meta mt-1 text-center">
              Generating with {modelData?.models.find((m) => m.id === selectedModel)?.name ?? selectedModel}… this can take up to a minute.
            </p>
          </div>
        )}

        <div className="flex items-center gap-2 flex-wrap justify-center">
          <button onClick={openCustomize} disabled={generate.isPending || upload.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-gradient-to-r from-yellow-600 to-orange-600 text-white hover:brightness-110 disabled:opacity-50">
            <Sparkles size={12} /> {profile?.avatar_url ? "Regenerate" : "Generate"}
          </button>
          <button onClick={() => fileInputRef.current?.click()} disabled={upload.isPending || generate.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-elevated text-sc-text-bright hover:bg-sc-border-strong disabled:opacity-50">
            {upload.isPending ? <><Loader2 size={12} className="animate-spin" /> Uploading...</> : <><Upload size={12} /> Upload</>}
          </button>
          {profile?.avatar_url && (
            <button onClick={() => clear.mutate()} disabled={clear.isPending || generate.isPending}
              className="flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs text-sc-dim hover:text-red-400 disabled:opacity-50">
              <Trash size={12} /> Remove
            </button>
          )}
          <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={handleFile} className="hidden" />
        </div>

        {/* Customize panel - hidden by default; opens only when the user
            clicks Regenerate (openCustomize sets showPrompt). Keeps the
            default Profile view clean: just avatar, buttons, username. */}
        {showPrompt && (
          <div className="w-full space-y-2 rounded-lg border border-sc-border-strong bg-sc-elevated/30 p-3">
            {/* Image model picker */}
            <div className={`rounded-lg transition-shadow ${highlightModel && !selectedModel ? "ring-2 ring-sc-accent p-1.5" : ""}`}>
              <label className={`text-[10px] block mb-1 ${!selectedModel ? "text-sc-accent font-medium" : "text-sc-dim"}`}>
                {!selectedModel ? "Pick an image model to continue" : "Image model"}
              </label>
              <div className="grid grid-cols-3 gap-1.5">
                {(modelData?.models ?? []).map((m) => {
                  const disabled = (m.requiresKey === "openai" && !modelData?.available.openai) || (m.requiresKey === "google" && !modelData?.available.google)
                  const active = selectedModel === m.id
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => { if (!disabled) { setSelectedModel(m.id); setHighlightModel(false) } }}
                      disabled={disabled}
                      title={disabled ? `Requires ${m.requiresKey?.toUpperCase()} key` : m.description}
                      className={`px-2 py-1.5 rounded-lg text-xs border transition-colors ${
                        active ? "bg-sc-accent/20 border-sc-accent text-sc-accent" : "bg-sc-elevated border-sc-border-strong text-sc-text-secondary hover:border-sc-meta"
                      } ${disabled ? "opacity-40 cursor-not-allowed" : ""}`}
                    >
                      {m.name}
                    </button>
                  )
                })}
              </div>
              {modelData && selectedModel && (
                <p className="text-[10px] text-sc-meta mt-1">{modelData.models.find((m) => m.id === selectedModel)?.description}</p>
              )}
            </div>

            {/* Custom prompt */}
            <textarea value={customPrompt} onChange={(e) => setCustomPrompt(e.target.value)} rows={2}
              placeholder="Describe your avatar - e.g. cyberpunk wizard with neon glasses"
              className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-xs text-sc-text-bright" />
            <button onClick={runGenerate} disabled={generate.isPending || !selectedModel}
              className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
              {generate.isPending ? <><Loader2 size={12} className="animate-spin" /> Generating… {elapsed}s</> : "Generate with this prompt"}
            </button>
            {!selectedModel && (
              <p className="text-[10px] text-sc-accent text-center">Pick an image model above to enable generation.</p>
            )}
            <button onClick={() => { setShowPrompt(false); setHighlightModel(false) }}
              className="w-full text-[10px] text-sc-dim hover:text-sc-text-secondary">Cancel</button>
          </div>
        )}
        {genError && (
          <div className="w-full p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300 leading-relaxed">
            {genError}
          </div>
        )}
      </div>

      {/* Username */}
      <div>
        <label className="text-xs text-sc-dim block mb-1 flex items-center gap-1"><Pencil size={10} /> Username</label>
        <div className="flex gap-2">
          <input value={usernameEdit ?? ""} onChange={(e) => setUsernameEdit(e.target.value)}
            maxLength={64}
            className="flex-1 bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright" />
          <button
            onClick={() => usernameEdit && usernameEdit.trim() && saveName.mutate(usernameEdit.trim())}
            disabled={saveName.isPending || !usernameEdit?.trim() || usernameEdit === profile?.username}
            className="flex items-center gap-1 px-3 py-2 rounded text-xs bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
            {saveName.isPending ? <Loader2 size={12} className="animate-spin" /> : saveName.isSuccess && usernameEdit === profile?.username ? <Check size={12} /> : <Save size={12} />}
            Save
          </button>
        </div>
      </div>

      {/* Logout */}
      <div className="pt-3 border-t border-sc-border">
        <button onClick={() => { logout(); onLogout?.() }}
          className="w-full flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-sm text-sc-muted hover:text-red-400 hover:bg-red-400/10 transition-colors">
          <LogOut size={14} /> Logout
        </button>
      </div>
    </div>
  )
}
