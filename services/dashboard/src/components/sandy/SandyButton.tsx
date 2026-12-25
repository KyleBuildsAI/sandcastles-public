import { Sparkles } from "../../components/lucide"
import { useNavigate } from "react-router-dom"
import { SANDY_ENABLED } from "./sandyFlag"

/**
 * Top-bar shortcut to the real-time voice surface. Renders nothing when the
 * SANDY_ENABLED feature flag is off (ships dark). The Sandy session now lives
 * on the dedicated /voice route (pages/Voice.tsx) rather than a local overlay,
 * so this button just navigates there - keeping a single source of truth for
 * the voice surface and separating it from the regular text chat.
 */
export default function SandyButton() {
  const navigate = useNavigate()

  if (!SANDY_ENABLED) return null

  return (
    <button
      type="button"
      onClick={() => navigate("/voice")}
      aria-label="Open Sandy voice"
      title="Sandy voice"
      className="p-2 rounded-lg text-sc-muted hover:text-white hover:bg-sc-hover transition-colors"
    >
      <Sparkles size={18} />
    </button>
  )
}
