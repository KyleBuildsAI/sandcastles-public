/**
 * Voice page - the dedicated real-time voice (Sandy) surface, separated from
 * the regular text chat at /chat. Renders the self-contained, full-screen
 * SandyOverlay (fixed inset-0); closing returns to /chat. The overlay owns all
 * of its own state (provider, conversation, voice session), so re-homing it
 * here is a pure relocation - unmounting on route change runs its existing
 * teardown (mic/WebSocket/AudioContext release).
 */
import { useNavigate } from "react-router-dom"
import SandyOverlay from "../components/sandy/SandyOverlay"

export default function Voice() {
  const navigate = useNavigate()
  return <SandyOverlay onClose={() => navigate("/chat")} />
}
