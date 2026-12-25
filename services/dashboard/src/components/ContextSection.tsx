/**
 * Context injection settings - the date/time and location block added to every
 * assistant turn, plus the coarse (City + timezone only) stored location.
 * Lives on the Memory page: what gets injected into context belongs with the
 * rest of memory, not app settings. Moved here from Settings.
 */
import { useState, useEffect, type ReactNode } from "react"
import { apiFetch } from "../lib/api"
import { CheckCircle, XCircle, Loader2, MapPin, EyeOff, Eye } from "./lucide"
import Switch from "./ui/Switch"

interface ProfileContext {
  context_inject_datetime: boolean
  context_inject_location: boolean
  context_verbosity: "minimal" | "detailed"
}

interface UserLocation {
  configured: boolean
  label: string | null
  city: string | null
  region: string | null
  country: string | null
  latitude: number | null
  longitude: number | null
  timezone: string
}

export default function ContextSection() {
  const [toggles, setToggles] = useState<ProfileContext | null>(null)
  const [loc, setLoc] = useState<UserLocation | null>(null)
  // Location is masked by default so it isn't exposed on-screen (e.g. sharing a
  // screen or a screenshot). Click the eye to reveal it.
  const [showLocation, setShowLocation] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null)

  // Initial load
  useEffect(() => {
    let alive = true
    apiFetch<ProfileContext>("/v1/profile").then((p) => {
      if (alive) setToggles({
        context_inject_datetime: p.context_inject_datetime,
        context_inject_location: p.context_inject_location,
        context_verbosity: (p.context_verbosity as "minimal" | "detailed") ?? "minimal",
      })
    }).catch(() => {})
    apiFetch<UserLocation>("/v1/profile/location").then((l) => {
      if (alive) setLoc(l)
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  const updateToggle = async (key: keyof ProfileContext, value: boolean) => {
    if (!toggles) return
    setToggles({ ...toggles, [key]: value })
    try {
      await apiFetch("/v1/profile", { method: "PUT", body: JSON.stringify({ [key]: value }) })
    } catch (err) {
      setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed to save" })
    }
  }

  const updateLoc = (key: keyof UserLocation, value: string | number | null) => {
    if (!loc) return
    setLoc({ ...loc, [key]: value as never })
    setDirty(true)
  }

  const save = async () => {
    if (!loc) return
    setSaving(true)
    setMsg(null)
    try {
      // Only City + timezone are user-controlled; the coarse-by-design policy
      // clears any previously stored region / country / precise coordinates.
      const updated = await apiFetch<UserLocation>("/v1/profile/location", {
        method: "PUT",
        body: JSON.stringify({
          label: null, city: loc.city, region: null, country: null,
          latitude: null, longitude: null, timezone: loc.timezone,
        }),
      })
      setLoc(updated)
      setDirty(false)
      setMsg({ type: "ok", text: "Location saved" })
    } catch (err) {
      setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed to save" })
    } finally {
      setSaving(false)
    }
  }

  const detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <h2 className="text-sm font-medium text-sc-muted mb-3 flex items-center gap-1.5">
        <MapPin size={14} /> Context
      </h2>
      <p className="text-xs text-sc-dim mb-4 leading-relaxed">
        When enabled, every assistant turn (chat and orchestrator subtasks) receives a one-line context block in its system prompt - local date/time and your stored location. Two read-only tools (<code className="text-sc-text-secondary">get_current_datetime</code>, <code className="text-sc-text-secondary">get_user_location</code>) are also available for precise lookups.
      </p>

      <div className="space-y-3">
        <div className="flex items-start gap-4">
          <div className="flex-1 min-w-0">
            <label htmlFor="ctx-datetime" className="block text-sm font-medium text-white">Inject local time and date</label>
            <p className="text-xs text-sc-dim mt-0.5">Adds today's weekday, date, time and timezone abbreviation to the prompt.</p>
          </div>
          <Switch id="ctx-datetime" checked={!!toggles?.context_inject_datetime} onCheckedChange={(v) => updateToggle("context_inject_datetime", v)} ariaLabel="Inject datetime" />
        </div>

        <div className="flex items-start gap-4">
          <div className="flex-1 min-w-0">
            <label htmlFor="ctx-location" className="block text-sm font-medium text-white">Inject location</label>
            <p className="text-xs text-sc-dim mt-0.5">Off by default. When on, appends just your City to the prompt. Optional, but your City and timezone can give helpful context for personal questions (local time, weather, what's nearby).</p>
          </div>
          <Switch id="ctx-location" checked={!!toggles?.context_inject_location} onCheckedChange={(v) => updateToggle("context_inject_location", v)} ariaLabel="Inject location" />
        </div>
      </div>

      {/* Location: City + timezone only, coarse by design */}
      <div className="mt-5 pt-4 border-t border-sc-border">
        <h3 className="text-xs font-medium text-sc-muted mb-1">Your location</h3>
        <p className="text-xs text-sc-dim mb-3 leading-relaxed">
          Both optional, and only used when "Inject location" is on above. Just your City and timezone, never precise coordinates. Useful context when you ask personal questions (local time, weather, what's open nearby).
        </p>
        {/* The reveal (eye) control lives INSIDE each field, on the right, like a
            standard show/hide password box. Both toggle the same masked state. */}
        <div className="grid grid-cols-2 gap-3">
          <Field label="City">
            <div className="relative">
              <input type={showLocation ? "text" : "password"} className={`${inputCls} pr-8`} value={loc?.city ?? ""} onChange={(e) => updateLoc("city", e.target.value || null)} placeholder="San Francisco" />
              <button type="button" onClick={() => setShowLocation((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-sc-muted hover:text-sc-text"
                aria-label={showLocation ? "Hide location" : "Reveal location"}
                title={showLocation ? "Hide" : "Reveal - kept hidden so it isn't shown on screen"}>
                {showLocation ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </Field>
          <Field label={`Timezone (browser: ${detectedTz})`}>
            <div className="relative">
              <input
                type={showLocation ? "text" : "password"}
                className={`${inputCls} pr-8`}
                value={loc?.timezone ?? ""}
                onChange={(e) => updateLoc("timezone", e.target.value)}
                placeholder={detectedTz}
                list={showLocation ? "iana-tz-suggestions" : undefined}
              />
              <button type="button" onClick={() => setShowLocation((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-sc-muted hover:text-sc-text"
                aria-label={showLocation ? "Hide location" : "Reveal location"}
                title={showLocation ? "Hide" : "Reveal - kept hidden so it isn't shown on screen"}>
                {showLocation ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
              <datalist id="iana-tz-suggestions">
                {[detectedTz, "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "Europe/London", "Europe/Berlin", "Asia/Tokyo", "Australia/Sydney", "UTC"].map((tz) => <option key={tz} value={tz} />)}
              </datalist>
            </div>
          </Field>
        </div>

        <div className="mt-4 flex items-center justify-between">
          <div className="text-xs text-sc-dim">
            {msg && (msg.type === "ok"
              ? <span className="text-emerald-400 inline-flex items-center gap-1"><CheckCircle size={12} /> {msg.text}</span>
              : <span className="text-red-400 inline-flex items-center gap-1"><XCircle size={12} /> {msg.text}</span>)}
          </div>
          <button
            onClick={save}
            disabled={!dirty || saving}
            className="text-sm px-3 py-1.5 rounded bg-sc-accent hover:bg-sc-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-white inline-flex items-center gap-1.5"
            type="button"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            Save
          </button>
        </div>
      </div>
    </div>
  )
}

const inputCls = "w-full bg-sc-bg border border-sc-border rounded px-2 py-1.5 text-sm text-sc-text-bright focus:outline-none focus:border-sc-border-strong"

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="block text-[11px] text-sc-dim mb-1">{label}</span>
      {children}
    </label>
  )
}
