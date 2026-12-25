import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { initTheme } from './lib/themeInit'
import { pullPrefs, initPrefsSync, pushPrefs } from './lib/prefsSync'
import { installGlobalErrorReporting } from './lib/reportError'

// Capture errors that don't pass through React (global JS errors, unhandled
// promise rejections) so they also reach the meta-harness improvement scan.
installGlobalErrorReporting()

// Only auto-register the SW if push is already active (cert must be trusted).
// First-time registration is handled by the Push Notifications flow in Settings.
// This eliminates the console error on every page load when the cert is untrusted.
if ('serviceWorker' in navigator) {
  // Whether a worker already controlled this page at load. We only reload when an
  // EXISTING controller is replaced (a real deploy), never on the first install,
  // so the first-ever registration doesn't trigger a spurious refresh.
  const hadController = !!navigator.serviceWorker.controller
  let reloading = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !hadController) return
    // A new service worker (new deploy) just took control - reload once so the
    // page runs the fresh bundle instead of the stale cached one.
    reloading = true
    window.location.reload()
  })
  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.getRegistration()
      if (reg) {
        // Already registered - re-register and force an update check so a new
        // sw.js (stamped per deploy) is picked up promptly.
        await navigator.serviceWorker.register('/sw.js')
        reg.update()
      }
    } catch {
      // Suppress - the Settings page surfaces cert_untrusted as a user-actionable message
    }
  })
}

// Boot: pull the user's server-side preferences into localStorage FIRST (so a
// change made on another device is applied before settings are read), then
// apply appearance and render, then start syncing local changes back up.
// pullPrefs fails open (offline / no token) and times out, so it never blocks
// boot for long.
async function boot() {
  await pullPrefs()
  // Apply saved Appearance preferences (fonts) before first paint.
  initTheme()
  initPrefsSync()
  // Bootstrap: mirror this device's current settings up so an empty server (or
  // a device that has settings the server hasn't seen) seeds the shared blob.
  // After pullPrefs this is a no-op unless local has keys the server lacked.
  pushPrefs()
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
void boot()
