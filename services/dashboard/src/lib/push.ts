import { apiFetch } from "./api"

const VAPID_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined

export type PushError =
  | "unsupported"
  | "no_vapid_key"
  | "permission_denied"
  | "sw_registration_failed"
  | "cert_untrusted"
  | "sw_not_active_timeout"
  | "subscribe_failed"
  | "backend_save_failed"
  | "timeout"

// Heuristic: classify a service-worker registration failure as cert_untrusted
// when the underlying error message smells like a TLS trust problem. Browsers
// don't expose a clean "self-signed cert" error, so we pattern-match on the
// usual suspects. v1.1.1 spec Item 1.
function classifySwRegistrationError(err: unknown): PushError {
  const msg = err instanceof Error ? err.message : String(err)
  const lower = msg.toLowerCase()
  if (
    lower.includes("insecure") ||
    lower.includes("ssl") ||
    lower.includes("certificate") ||
    lower.includes("untrusted") ||
    lower.includes("invalidstateerror") ||
    lower.includes("securityerror")
  ) {
    return "cert_untrusted"
  }
  return "sw_registration_failed"
}

export interface PushResult {
  ok: boolean
  error?: PushError
  message?: string
}

export function isPushSupported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/")
  const raw = atob(base64)
  const arr = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i)
  return arr
}

function withTimeout<T>(promise: Promise<T>, ms: number, errorMsg: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(errorMsg)), ms)
    ),
  ])
}

export async function getCurrentSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null
  try {
    const reg = await navigator.serviceWorker.getRegistration()
    if (!reg) return null
    return await reg.pushManager.getSubscription()
  } catch {
    return null
  }
}

export async function subscribeToPush(): Promise<PushResult> {
  if (!isPushSupported()) {
    return { ok: false, error: "unsupported", message: "Browser does not support push notifications" }
  }

  if (!VAPID_KEY) {
    return { ok: false, error: "no_vapid_key", message: "VAPID public key not configured" }
  }

  // Step 1: Request notification permission
  let permission = Notification.permission
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission()
    } catch (err) {
      return { ok: false, error: "permission_denied", message: `Permission request failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  if (permission !== "granted") {
    return { ok: false, error: "permission_denied", message: "Notification permission was denied. Enable in browser settings." }
  }

  // Step 2: Get or register service worker (don't wait forever on .ready)
  let reg: ServiceWorkerRegistration | undefined
  try {
    reg = await navigator.serviceWorker.getRegistration()
    if (!reg) {
      // Try to register it now
      reg = await navigator.serviceWorker.register("/sw.js")
    }
  } catch (err) {
    const code = classifySwRegistrationError(err)
    return {
      ok: false,
      error: code,
      message: code === "cert_untrusted"
        ? `The browser blocked service worker registration because the SandCastles TLS certificate isn't trusted by your OS. Install the certificate (see below) and try again. (${err instanceof Error ? err.message : String(err)})`
        : `Service worker registration failed: ${err instanceof Error ? err.message : String(err)}.`,
    }
  }

  // Step 3: Wait for SW to become active (with timeout)
  if (!reg.active) {
    try {
      await withTimeout(
        new Promise<void>((resolve) => {
          if (reg!.active) return resolve()
          const installing = reg!.installing || reg!.waiting
          if (installing) {
            installing.addEventListener("statechange", () => {
              if (installing.state === "activated") resolve()
            })
          } else {
            // Re-check after a tick
            setTimeout(resolve, 500)
          }
        }),
        5000,
        "Service worker did not activate within 5s"
      )
    } catch (err) {
      return {
        ok: false,
        error: "sw_not_active_timeout",
        message: err instanceof Error ? err.message : "Service worker timeout",
      }
    }
  }

  // Step 4: Subscribe (with timeout)
  let sub: PushSubscription | null
  try {
    sub = await reg.pushManager.getSubscription()
    if (!sub) {
      sub = await withTimeout(
        reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(VAPID_KEY).buffer as ArrayBuffer,
        }),
        10000,
        "pushManager.subscribe timed out after 10s"
      )
    }
  } catch (err) {
    return {
      ok: false,
      error: "subscribe_failed",
      message: `Subscribe failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  // Step 5: Save subscription to backend
  try {
    const json = sub.toJSON()
    await apiFetch("/v1/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
    })
  } catch (err) {
    return {
      ok: false,
      error: "backend_save_failed",
      message: `Saving subscription failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  return { ok: true }
}

export async function unsubscribeFromPush(): Promise<boolean> {
  const sub = await getCurrentSubscription()
  if (!sub) return true
  try {
    return await sub.unsubscribe()
  } catch {
    return false
  }
}
