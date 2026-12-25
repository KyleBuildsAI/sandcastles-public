import { X } from "../components/lucide"
import ProfilePanel from "./ProfilePanel"

// Modal wrapper around ProfilePanel. On desktop the profile now lives as a
// section on the Settings page; this modal is still used on mobile (opened from
// the sidebar/nav-drawer footer).
export default function ProfileDialog({ onClose }: { onClose: () => void }) {
  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6 max-h-[92vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-lg font-bold text-white">Profile</h2>
          <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>
        <ProfilePanel onLogout={onClose} />
      </div>
    </div>
  )
}
