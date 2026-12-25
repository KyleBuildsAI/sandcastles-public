/**
 * Web Push helper coverage - push.ts.
 *
 * The module reads VITE_VAPID_PUBLIC_KEY at module-evaluation time and pulls
 * apiFetch from "./api", and it pokes at the browser push stack
 * (navigator.serviceWorker, window.PushManager, Notification). We mock
 * "./api", stub the env + browser globals, and use vi.resetModules() +
 * dynamic import to exercise both the "no VAPID key" and "has key" worlds.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// ── apiFetch mock (the only module dependency) ──────────────────────────────
const apiFetchMock = vi.fn()
vi.mock("../api", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

// ── Browser-stack stub builders ─────────────────────────────────────────────

type SubLike = {
  toJSON: () => { endpoint: string; keys: Record<string, string> }
  unsubscribe: () => Promise<boolean>
}

function makeSubscription(over: Partial<SubLike> = {}): SubLike {
  return {
    toJSON: () => ({ endpoint: "https://push.example/abc", keys: { p256dh: "k", auth: "a" } }),
    unsubscribe: vi.fn(async () => true),
    ...over,
  }
}

type PushManagerLike = {
  getSubscription: () => Promise<SubLike | null>
  subscribe: (opts: unknown) => Promise<SubLike>
}

type RegistrationLike = {
  active?: unknown
  installing?: unknown
  waiting?: unknown
  pushManager: PushManagerLike
}

/**
 * Install the three push capability globals. Pass capability flags to remove
 * individual pieces so isPushSupported() can be steered down each branch.
 */
function installPushCapabilities(opts: {
  serviceWorker?: boolean
  pushManager?: boolean
  notification?: boolean
  serviceWorkerImpl?: Record<string, unknown>
  notificationImpl?: unknown
} = {}) {
  const {
    serviceWorker = true,
    pushManager = true,
    notification = true,
    serviceWorkerImpl,
    notificationImpl,
  } = opts

  if (serviceWorker) {
    vi.stubGlobal(
      "navigator",
      {
        serviceWorker: serviceWorkerImpl ?? {
          getRegistration: vi.fn(async () => null),
          register: vi.fn(async () => makeRegistration()),
        },
      } as unknown as Navigator,
    )
  } else {
    vi.stubGlobal("navigator", {} as unknown as Navigator)
  }

  if (pushManager) {
    vi.stubGlobal("PushManager", function PushManager() {} as unknown as typeof PushManager)
  } else {
    // Ensure the key is genuinely absent on window.
    delete (globalThis as unknown as Record<string, unknown>).PushManager
  }

  if (notification) {
    vi.stubGlobal("Notification", notificationImpl ?? makeNotification("granted"))
  } else {
    delete (globalThis as unknown as Record<string, unknown>).Notification
  }
}

function makeRegistration(over: Partial<RegistrationLike> = {}): RegistrationLike {
  return {
    active: {},
    pushManager: {
      getSubscription: vi.fn(async () => null),
      subscribe: vi.fn(async () => makeSubscription()),
    },
    ...over,
  }
}

function makeNotification(permission: NotificationPermission, requestImpl?: () => Promise<NotificationPermission>) {
  return {
    permission,
    requestPermission: requestImpl ? vi.fn(requestImpl) : vi.fn(async () => permission),
  } as unknown as typeof Notification
}

// A synthetic base64url VAPID *public* key test fixture (decodes cleanly
// through atob). VAPID public keys are public by design (they are shipped to
// every browser to subscribe for push), so this is not a secret. The inline
// allow marks it as a known, reviewed false positive for secret scanners.
const VALID_VAPID = "BParwZ-_aB0123456789abcdefABCDEF-_" // gitleaks:allow

/**
 * Import the module fresh with a chosen VAPID env value. Because the module
 * captures VAPID_KEY at evaluation time, we must reset + re-import per scenario.
 */
async function loadModule(vapid: string | undefined) {
  vi.resetModules()
  if (vapid === undefined) {
    vi.stubEnv("VITE_VAPID_PUBLIC_KEY", "")
  } else {
    vi.stubEnv("VITE_VAPID_PUBLIC_KEY", vapid)
  }
  return await import("../push")
}

beforeEach(() => {
  apiFetchMock.mockReset()
  apiFetchMock.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

// ── isPushSupported ─────────────────────────────────────────────────────────

describe("isPushSupported", () => {
  it("is true when all three capabilities are present", async () => {
    installPushCapabilities()
    const mod = await loadModule(VALID_VAPID)
    expect(mod.isPushSupported()).toBe(true)
  })

  it("is false when serviceWorker is missing", async () => {
    installPushCapabilities({ serviceWorker: false })
    const mod = await loadModule(VALID_VAPID)
    expect(mod.isPushSupported()).toBe(false)
  })

  it("is false when PushManager is missing", async () => {
    installPushCapabilities({ pushManager: false })
    const mod = await loadModule(VALID_VAPID)
    expect(mod.isPushSupported()).toBe(false)
  })

  it("is false when Notification is missing", async () => {
    installPushCapabilities({ notification: false })
    const mod = await loadModule(VALID_VAPID)
    expect(mod.isPushSupported()).toBe(false)
  })
})

// ── getCurrentSubscription ──────────────────────────────────────────────────

describe("getCurrentSubscription", () => {
  it("returns null when push is unsupported", async () => {
    installPushCapabilities({ serviceWorker: false })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.getCurrentSubscription()).toBeNull()
  })

  it("returns null when there is no registration", async () => {
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => null) },
    })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.getCurrentSubscription()).toBeNull()
  })

  it("returns the existing subscription from the registration", async () => {
    const sub = makeSubscription()
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => sub), subscribe: vi.fn() },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg) },
    })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.getCurrentSubscription()).toBe(sub)
  })

  it("returns null and swallows errors when getRegistration throws", async () => {
    installPushCapabilities({
      serviceWorkerImpl: {
        getRegistration: vi.fn(async () => {
          throw new Error("boom")
        }),
      },
    })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.getCurrentSubscription()).toBeNull()
  })
})

// ── subscribeToPush ─────────────────────────────────────────────────────────

describe("subscribeToPush", () => {
  it("fails with 'unsupported' when push is not supported", async () => {
    installPushCapabilities({ serviceWorker: false })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res).toEqual({
      ok: false,
      error: "unsupported",
      message: "Browser does not support push notifications",
    })
  })

  it("fails with 'no_vapid_key' when the VAPID key is not configured", async () => {
    installPushCapabilities()
    const mod = await loadModule(undefined)
    const res = await mod.subscribeToPush()
    expect(res).toEqual({
      ok: false,
      error: "no_vapid_key",
      message: "VAPID public key not configured",
    })
  })

  it("requests permission when it is 'default' and proceeds on grant", async () => {
    const requestPermission = vi.fn(async () => "granted" as NotificationPermission)
    installPushCapabilities({
      notificationImpl: makeNotification("default", () => Promise.resolve("granted")),
    })
    // Override request to assert it was called.
    ;(globalThis.Notification as unknown as { requestPermission: unknown }).requestPermission = requestPermission
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(requestPermission).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ ok: true })
  })

  it("returns 'permission_denied' when requestPermission throws", async () => {
    installPushCapabilities({
      notificationImpl: makeNotification("default", () => Promise.reject(new Error("nope"))),
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("permission_denied")
    expect(res.message).toContain("Permission request failed: nope")
  })

  it("returns 'permission_denied' with String() coercion for a non-Error throw", async () => {
    installPushCapabilities({
      notificationImpl: makeNotification("default", () => Promise.reject("stringly")),
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res.error).toBe("permission_denied")
    expect(res.message).toContain("stringly")
  })

  it("returns 'permission_denied' when the final permission is not 'granted'", async () => {
    installPushCapabilities({ notificationImpl: makeNotification("denied") })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res).toEqual({
      ok: false,
      error: "permission_denied",
      message: "Notification permission was denied. Enable in browser settings.",
    })
  })

  it("registers a new service worker when none exists, then succeeds", async () => {
    const register = vi.fn(async () => makeRegistration())
    installPushCapabilities({
      serviceWorkerImpl: {
        getRegistration: vi.fn(async () => null),
        register,
      },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(register).toHaveBeenCalledWith("/sw.js")
    expect(res).toEqual({ ok: true })
  })

  it("classifies a TLS-flavored registration failure as 'cert_untrusted'", async () => {
    installPushCapabilities({
      serviceWorkerImpl: {
        getRegistration: vi.fn(async () => {
          throw new Error("An SSL certificate error occurred")
        }),
        register: vi.fn(),
      },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("cert_untrusted")
    expect(res.message).toContain("TLS certificate isn't trusted")
    expect(res.message).toContain("SSL certificate error")
  })

  it("classifies a generic registration failure as 'sw_registration_failed'", async () => {
    installPushCapabilities({
      serviceWorkerImpl: {
        getRegistration: vi.fn(async () => {
          throw new Error("some random failure")
        }),
        register: vi.fn(),
      },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("sw_registration_failed")
    expect(res.message).toContain("Service worker registration failed: some random failure")
  })

  it("coerces a non-Error registration throw via String() in classification", async () => {
    installPushCapabilities({
      serviceWorkerImpl: {
        getRegistration: vi.fn(async () => {
          // eslint-disable-next-line no-throw-literal
          throw "securityerror plain string"
        }),
        register: vi.fn(),
      },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    // "securityerror" substring -> cert_untrusted branch
    expect(res.error).toBe("cert_untrusted")
    expect(res.message).toContain("securityerror plain string")
  })

  it("activates a freshly installing worker via statechange and succeeds", async () => {
    const installing = {
      state: "installing",
      addEventListener: vi.fn((_evt: string, cb: () => void) => {
        // Flip to activated on the next microtask and fire the handler.
        ;(installing as { state: string }).state = "activated"
        cb()
      }),
    }
    const reg = makeRegistration({ active: undefined, installing })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(installing.addEventListener).toHaveBeenCalledWith("statechange", expect.any(Function))
    expect(res).toEqual({ ok: true })
  })

  it("uses the waiting worker when there is no installing worker", async () => {
    const waiting = {
      state: "installed",
      addEventListener: vi.fn((_evt: string, cb: () => void) => {
        ;(waiting as { state: string }).state = "activated"
        cb()
      }),
    }
    const reg = makeRegistration({ active: undefined, installing: undefined, waiting })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(waiting.addEventListener).toHaveBeenCalled()
    expect(res).toEqual({ ok: true })
  })

  it("falls back to a 500ms re-check tick when no worker is installing/waiting", async () => {
    vi.useFakeTimers()
    const reg = makeRegistration({ active: undefined, installing: undefined, waiting: undefined })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const promise = mod.subscribeToPush()
    // Drive the 500ms resolve timer (without tripping the 5s timeout).
    await vi.advanceTimersByTimeAsync(600)
    const res = await promise
    vi.useRealTimers()
    expect(res).toEqual({ ok: true })
  })

  it("returns 'sw_not_active_timeout' when activation never resolves in 5s", async () => {
    vi.useFakeTimers()
    // installing worker that never transitions to "activated".
    const installing = {
      state: "installing",
      addEventListener: vi.fn(),
    }
    const reg = makeRegistration({ active: undefined, installing })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const promise = mod.subscribeToPush()
    await vi.advanceTimersByTimeAsync(5001)
    const res = await promise
    vi.useRealTimers()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("sw_not_active_timeout")
    expect(res.message).toContain("did not activate within 5s")
  })

  it("reuses an existing pushManager subscription without re-subscribing", async () => {
    const existing = makeSubscription()
    const subscribe = vi.fn()
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => existing), subscribe },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(subscribe).not.toHaveBeenCalled()
    expect(res).toEqual({ ok: true })
  })

  it("calls pushManager.subscribe with userVisibleOnly + decoded VAPID key when none exists", async () => {
    const subscribe = vi.fn(async () => makeSubscription())
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => null), subscribe },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(subscribe).toHaveBeenCalledTimes(1)
    const arg = subscribe.mock.calls[0][0] as { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer }
    expect(arg.userVisibleOnly).toBe(true)
    expect(arg.applicationServerKey).toBeInstanceOf(ArrayBuffer)
    expect((arg.applicationServerKey as ArrayBuffer).byteLength).toBeGreaterThan(0)
    expect(res).toEqual({ ok: true })
  })

  it("returns 'subscribe_failed' when pushManager.subscribe rejects", async () => {
    const reg = makeRegistration({
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe: vi.fn(async () => {
          throw new Error("subscribe kaput")
        }),
      },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("subscribe_failed")
    expect(res.message).toContain("Subscribe failed: subscribe kaput")
  })

  it("returns 'subscribe_failed' when subscribe exceeds its 10s timeout", async () => {
    vi.useFakeTimers()
    const reg = makeRegistration({
      pushManager: {
        getSubscription: vi.fn(async () => null),
        // Never resolves -> the withTimeout race rejects.
        subscribe: vi.fn(() => new Promise<SubLike>(() => {})),
      },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const promise = mod.subscribeToPush()
    await vi.advanceTimersByTimeAsync(10001)
    const res = await promise
    vi.useRealTimers()
    expect(res.error).toBe("subscribe_failed")
    expect(res.message).toContain("timed out after 10s")
  })

  it("posts the subscription to the backend and returns ok on success", async () => {
    const sub = makeSubscription()
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => sub), subscribe: vi.fn() },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/push/subscribe", {
      method: "POST",
      body: JSON.stringify({
        endpoint: "https://push.example/abc",
        keys: { p256dh: "k", auth: "a" },
      }),
    })
    expect(res).toEqual({ ok: true })
  })

  it("returns 'backend_save_failed' when apiFetch rejects", async () => {
    const sub = makeSubscription()
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => sub), subscribe: vi.fn() },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    apiFetchMock.mockRejectedValueOnce(new Error("HTTP 500"))
    const mod = await loadModule(VALID_VAPID)
    const res = await mod.subscribeToPush()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("backend_save_failed")
    expect(res.message).toContain("Saving subscription failed: HTTP 500")
  })
})

// ── unsubscribeFromPush ─────────────────────────────────────────────────────

describe("unsubscribeFromPush", () => {
  it("returns true when there is no current subscription", async () => {
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => null) },
    })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.unsubscribeFromPush()).toBe(true)
  })

  it("delegates to subscription.unsubscribe and returns its result", async () => {
    const unsubscribe = vi.fn(async () => true)
    const sub = makeSubscription({ unsubscribe })
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => sub), subscribe: vi.fn() },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.unsubscribeFromPush()).toBe(true)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("returns the false result from unsubscribe verbatim", async () => {
    const sub = makeSubscription({ unsubscribe: vi.fn(async () => false) })
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => sub), subscribe: vi.fn() },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.unsubscribeFromPush()).toBe(false)
  })

  it("returns false when unsubscribe throws", async () => {
    const sub = makeSubscription({
      unsubscribe: vi.fn(async () => {
        throw new Error("cannot unsubscribe")
      }),
    })
    const reg = makeRegistration({
      pushManager: { getSubscription: vi.fn(async () => sub), subscribe: vi.fn() },
    })
    installPushCapabilities({
      serviceWorkerImpl: { getRegistration: vi.fn(async () => reg), register: vi.fn() },
    })
    const mod = await loadModule(VALID_VAPID)
    expect(await mod.unsubscribeFromPush()).toBe(false)
  })
})
