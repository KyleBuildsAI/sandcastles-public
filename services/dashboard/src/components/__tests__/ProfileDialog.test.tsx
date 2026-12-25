/**
 * ProfileDialog - React component coverage.
 *
 * ProfileDialog is the account dialog: it loads the profile + avatar-model
 * catalog via react-query, lets the user regenerate/upload/clear their avatar,
 * pick an image model, type a custom prompt, rename themselves, and log out.
 *
 * Its only I/O seams are `apiFetch` (../lib/api) and the `logout` from the auth
 * context (../lib/auth). We mock both modules: `apiFetch` is a vi.fn() whose
 * per-endpoint behaviour each test pins, and `useAuth` returns a controllable
 * surface so we can assert logout fires. The component uses real react-query,
 * so every render is wrapped in a fresh, retry-disabled QueryClientProvider.
 *
 * Covered branches:
 *   - isLoading spinner vs. loaded body.
 *   - avatar present (img + Regenerate + Remove) vs. absent (initial + Generate).
 *   - model picker: rendered grid, active selection, key-gated disabled buttons
 *     (openai/google unavailable), disabled-click no-op, description paragraph,
 *     empty model list.
 *   - custom-prompt toggle: hidden → shown, textarea typing/seeding, "Generate with
 *     this prompt" disabled until a model is picked → enabled, dispatch with model + prompt.
 *   - Regenerate/Generate opens the customize panel (no auto-generate); generation
 *     is dispatched only from "Generate with this prompt", with an elapsed-time
 *     progress indicator, and error surfacing.
 *   - upload: hidden file input click, oversized file → genError, valid file →
 *     FileReader → upload.mutate with base64 + mime, pending ("Uploading...").
 *   - clear avatar dispatch.
 *   - username: seeded from profile via effect, edit, Save disabled logic
 *     (unchanged / empty / whitespace), dispatch of trimmed name.
 *   - logout button → logout() + onClose().
 *   - close via X button, backdrop click, and inner-card stopPropagation.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── Mock the I/O seams ──────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

const logout = vi.fn()
vi.mock("../../lib/auth", () => ({
  useAuth: () => ({ isAuthenticated: true, isLoading: false, login: vi.fn(), logout }),
}))

import { apiFetch } from "../../lib/api"
import ProfileDialog from "../ProfileDialog"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ────────────────────────────────────────────────────────────────

interface Profile { username: string; avatar_url: string | null; avatar_prompt: string | null }
interface AvatarModelInfo {
  id: string
  name: string
  description: string
  category: "ai" | "deterministic"
  promptAware: boolean
  speed: string
  requiresKey?: string
}

function profile(over: Partial<Profile> = {}): Profile {
  return { username: "alex", avatar_url: null, avatar_prompt: null, ...over }
}

const MODELS: AvatarModelInfo[] = [
  { id: "auto", name: "Auto", description: "Pick the best available model", category: "ai", promptAware: true, speed: "fast" },
  { id: "dalle", name: "DALL·E", description: "OpenAI image model", category: "ai", promptAware: true, speed: "slow", requiresKey: "openai" },
  { id: "imagen", name: "Imagen", description: "Google image model", category: "ai", promptAware: true, speed: "slow", requiresKey: "google" },
  { id: "identicon", name: "Identicon", description: "Deterministic blocky avatar", category: "deterministic", promptAware: false, speed: "instant" },
]

function modelData(over?: {
  models?: AvatarModelInfo[]
  available?: { openai: boolean; google: boolean }
}) {
  return {
    models: over?.models ?? MODELS,
    available: over?.available ?? { openai: true, google: true },
  }
}

// A promise that never settles - used to freeze a query/mutation in its
// pending state so the corresponding UI branch renders.
function pending(): Promise<never> {
  return new Promise<never>(() => {})
}

/**
 * Route apiFetch by path. Profile + models default to resolved fixtures so the
 * loaded body renders; per-test overrides pin mutation behaviour.
 */
function wireApi(opts: {
  profile?: Profile | (() => Promise<unknown>)
  models?: ReturnType<typeof modelData> | (() => Promise<unknown>)
  onGenerate?: () => Promise<unknown>
  onUpload?: () => Promise<unknown>
  onClear?: () => Promise<unknown>
  onSaveName?: () => Promise<unknown>
} = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    if (path === "/v1/profile" && (!options || options.method !== "PUT")) {
      const p = opts.profile ?? profile()
      return typeof p === "function" ? p() : Promise.resolve(p)
    }
    if (path === "/v1/profile" && options?.method === "PUT") {
      return opts.onSaveName ? opts.onSaveName() : Promise.resolve(profile())
    }
    if (path === "/v1/avatar/models") {
      const m = opts.models ?? modelData()
      return typeof m === "function" ? m() : Promise.resolve(m)
    }
    if (path === "/v1/profile/avatar/generate") {
      return opts.onGenerate ? opts.onGenerate() : Promise.resolve({ avatar_url: "/gen.png" })
    }
    if (path === "/v1/profile/avatar/upload") {
      return opts.onUpload ? opts.onUpload() : Promise.resolve({ avatar_url: "/up.png" })
    }
    if (path === "/v1/profile/avatar" && options?.method === "DELETE") {
      return opts.onClear ? opts.onClear() : Promise.resolve({})
    }
    return Promise.reject(new Error(`unexpected path ${path}`))
  })
}

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderDialog(onClose = vi.fn()) {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const utils = render(<ProfileDialog onClose={onClose} />, { wrapper })
  return { ...utils, onClose, client }
}

// Wait until the loaded body (post-spinner) is on screen.
async function waitForLoaded() {
  await screen.findByText("Profile")
  await waitFor(() => expect(screen.queryByRole("button", { name: /Save/ })).toBeInTheDocument())
}

beforeEach(() => {
  apiFetchMock.mockReset()
  logout.mockReset()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading state ─────────────────────────────────────────────────────────

describe("ProfileDialog - loading", () => {
  it("shows the spinner and no body while the profile query is pending", () => {
    wireApi({ profile: () => pending() })
    renderDialog()

    // The heading is always present; the body (Save button) is not yet.
    expect(screen.getByText("Profile")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Save/ })).not.toBeInTheDocument()
    expect(document.querySelector(".animate-spin")).toBeInTheDocument()
  })
})

// ── Avatar present vs. absent ─────────────────────────────────────────────

describe("ProfileDialog - avatar rendering", () => {
  it("renders the gradient initial and a Generate button when no avatar is set", async () => {
    wireApi({ profile: profile({ username: "alex", avatar_url: null }) })
    renderDialog()
    await waitForLoaded()

    // Initial letter from the username.
    expect(screen.getByText("A")).toBeInTheDocument()
    expect(screen.queryByRole("img")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Generate$/ })).toBeInTheDocument()
    // No Remove button when there is no avatar.
    expect(screen.queryByRole("button", { name: /Remove/ })).not.toBeInTheDocument()
  })

  it("renders the avatar image, a Regenerate button and a Remove button when an avatar is set", async () => {
    wireApi({ profile: profile({ username: "alex", avatar_url: "/avatar.png" }) })
    renderDialog()
    await waitForLoaded()

    const img = screen.getByRole("img") as HTMLImageElement
    expect(img).toHaveAttribute("src", "/avatar.png")
    expect(img).toHaveAttribute("alt", "alex")
    expect(screen.getByRole("button", { name: /Regenerate/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Remove/ })).toBeInTheDocument()
  })

  it("renders an empty gradient initial for an empty username (no nullish fallback)", async () => {
    // username "" is not nullish, so `?? "User"` does NOT apply: displayName
    // stays "" → initial "". The gradient placeholder div still renders (no img).
    wireApi({ profile: profile({ username: "", avatar_url: null }) })
    renderDialog()
    await waitForLoaded()

    expect(screen.queryByRole("img")).not.toBeInTheDocument()
    const placeholder = document.querySelector(".rounded-full.bg-gradient-to-br") as HTMLElement
    expect(placeholder).toBeInTheDocument()
    expect(placeholder.textContent?.trim()).toBe("")
  })
})

// ── Image model picker ─────────────────────────────────────────────────────

describe("ProfileDialog - model picker", () => {
  it("renders every model as a button with none selected by default", async () => {
    renderDialog()
    await waitForLoaded()

    for (const m of MODELS) {
      expect(screen.getByRole("button", { name: m.name })).toBeInTheDocument()
    }
    // Nothing is preselected, so no model description is shown until the user picks one.
    expect(screen.queryByText("Pick the best available model")).not.toBeInTheDocument()
  })

  it("disables key-gated models when the provider key is unavailable", async () => {
    wireApi({ models: modelData({ available: { openai: false, google: false } }) })
    renderDialog()
    await waitForLoaded()

    expect(screen.getByRole("button", { name: "DALL·E" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Imagen" })).toBeDisabled()
    // Keyless models stay enabled.
    expect(screen.getByRole("button", { name: "Auto" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Identicon" })).toBeEnabled()
  })

  it("titles a disabled model with its required-key hint", async () => {
    wireApi({ models: modelData({ available: { openai: false, google: true } }) })
    renderDialog()
    await waitForLoaded()

    expect(screen.getByRole("button", { name: "DALL·E" })).toHaveAttribute(
      "title",
      "Requires OPENAI key",
    )
    // Enabled model keeps its description as the title.
    expect(screen.getByRole("button", { name: "Imagen" })).toHaveAttribute(
      "title",
      "Google image model",
    )
  })

  it("selecting an enabled model updates the active model and its description", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: "Identicon" }))

    // The description paragraph now reflects the newly selected model.
    expect(screen.getByText("Deterministic blocky avatar")).toBeInTheDocument()
  })

  it("clicking a disabled model is a no-op (selection unchanged)", async () => {
    const user = userEvent.setup()
    wireApi({ models: modelData({ available: { openai: false, google: true } }) })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: "DALL·E" }))

    // Still no selection - neither DALL·E's description nor any other is shown.
    expect(screen.queryByText("OpenAI image model")).not.toBeInTheDocument()
    expect(screen.queryByText("Pick the best available model")).not.toBeInTheDocument()
  })

  it("renders no model buttons and no description when the model list is empty", async () => {
    wireApi({ models: modelData({ models: [] }) })
    renderDialog()
    await waitForLoaded()

    expect(screen.queryByRole("button", { name: "Auto" })).not.toBeInTheDocument()
    // modelData is truthy but models is empty → find() returns undefined → no text.
    expect(screen.queryByText("Pick the best available model")).not.toBeInTheDocument()
  })
})

// ── Generate avatar ────────────────────────────────────────────────────────

describe("ProfileDialog - generate", () => {
  it("opens the custom-prompt panel and does NOT generate when clicking Generate", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    // The prompt textarea is hidden until Generate/Regenerate is clicked.
    expect(screen.queryByPlaceholderText(/cyberpunk wizard/)).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Generate$/ }))

    // The panel opens…
    expect(screen.getByPlaceholderText(/cyberpunk wizard/)).toBeInTheDocument()
    // …but nothing is generated yet.
    expect(
      apiFetchMock.mock.calls.find((c) => c[0] === "/v1/profile/avatar/generate"),
    ).toBeUndefined()
  })

  it("keeps 'Generate with this prompt' disabled until an image model is picked", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Generate$/ }))
    const genBtn = screen.getByRole("button", { name: "Generate with this prompt" })
    expect(genBtn).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "Identicon" }))
    expect(genBtn).toBeEnabled()
  })

  it("dispatches a generate with the picked model and prompt from 'Generate with this prompt'", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Generate$/ }))
    await user.click(screen.getByRole("button", { name: "Identicon" }))

    const textarea = screen.getByPlaceholderText(/cyberpunk wizard/)
    await user.clear(textarea)
    await user.type(textarea, "robot bard")
    await user.click(screen.getByRole("button", { name: "Generate with this prompt" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/profile/avatar/generate",
        { method: "POST", body: JSON.stringify({ prompt: "robot bard", model: "identicon" }) },
      ),
    )
  })

  it("shows an elapsed-time progress label and disables the upload button while generating", async () => {
    const user = userEvent.setup()
    wireApi({ onGenerate: () => pending() })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Generate$/ }))
    await user.click(screen.getByRole("button", { name: "Identicon" }))
    await user.click(screen.getByRole("button", { name: "Generate with this prompt" }))

    // A live progress indicator appears and Upload is disabled mid-flight.
    expect(await screen.findByText(/this can take up to a minute/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Upload/ })).toBeDisabled()
  })

  it("surfaces an Error message via genError when generate rejects", async () => {
    const user = userEvent.setup()
    wireApi({ onGenerate: () => Promise.reject(new Error("model quota exceeded")) })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Generate$/ }))
    await user.click(screen.getByRole("button", { name: "Identicon" }))
    await user.click(screen.getByRole("button", { name: "Generate with this prompt" }))

    expect(await screen.findByText("model quota exceeded")).toBeInTheDocument()
  })

  it("falls back to 'Failed' when generate rejects with a non-Error value", async () => {
    const user = userEvent.setup()
    wireApi({ onGenerate: () => Promise.reject("nope") })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Generate$/ }))
    await user.click(screen.getByRole("button", { name: "Identicon" }))
    await user.click(screen.getByRole("button", { name: "Generate with this prompt" }))

    expect(await screen.findByText("Failed")).toBeInTheDocument()
  })
})

// ── Custom prompt ──────────────────────────────────────────────────────────

describe("ProfileDialog - custom prompt", () => {
  it("toggles the prompt textarea open and closed and flips the toggle label", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    expect(screen.queryByPlaceholderText(/cyberpunk wizard/)).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Custom prompt" }))
    expect(screen.getByPlaceholderText(/cyberpunk wizard/)).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Hide custom prompt" }))
    expect(screen.queryByPlaceholderText(/cyberpunk wizard/)).not.toBeInTheDocument()
  })

  it("seeds the textarea from the profile avatar_prompt via effect", async () => {
    const user = userEvent.setup()
    wireApi({ profile: profile({ avatar_prompt: "neon owl knight" }) })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: "Custom prompt" }))
    expect(screen.getByPlaceholderText(/cyberpunk wizard/)).toHaveValue("neon owl knight")
  })

  it("seeds a default prompt when opening the panel with no saved prompt", async () => {
    const user = userEvent.setup()
    wireApi({ profile: profile({ username: "alex", avatar_prompt: null }) })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: "Custom prompt" }))
    expect(screen.getByPlaceholderText(/cyberpunk wizard/)).toHaveValue(
      'Profile avatar for a user named "alex"',
    )
  })

  it("dispatches a generate carrying the trimmed custom prompt and selected model", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: "Custom prompt" }))
    await user.click(screen.getByRole("button", { name: "Identicon" }))
    const textarea = screen.getByPlaceholderText(/cyberpunk wizard/)
    await user.clear(textarea)
    await user.type(textarea, "  robot bard  ")
    await user.click(screen.getByRole("button", { name: "Generate with this prompt" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/profile/avatar/generate",
        { method: "POST", body: JSON.stringify({ prompt: "robot bard", model: "identicon" }) },
      ),
    )
  })
})

// ── Upload avatar ──────────────────────────────────────────────────────────

describe("ProfileDialog - upload", () => {
  it("rejects an oversized file with a genError and never calls upload", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const big = new File([new Uint8Array(8 * 1024 * 1024)], "big.png", { type: "image/png" })
    await user.upload(input, big)

    expect(await screen.findByText("File too large (max 7MB)")).toBeInTheDocument()
    expect(apiFetchMock).not.toHaveBeenCalledWith(
      "/v1/profile/avatar/upload",
      expect.anything(),
    )
  })

  it("reads a valid file and uploads its base64 payload with the file mime type", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(["hello-bytes"], "me.webp", { type: "image/webp" })
    await user.upload(input, file)

    await waitFor(() => {
      const uploadCall = apiFetchMock.mock.calls.find((c) => c[0] === "/v1/profile/avatar/upload")
      expect(uploadCall).toBeTruthy()
      const body = JSON.parse(uploadCall![1].body)
      expect(body.mime_type).toBe("image/webp")
      expect(typeof body.image_base64).toBe("string")
      expect(body.image_base64.length).toBeGreaterThan(0)
    })
  })

  it("defaults the mime type to image/png when the file has no type", async () => {
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    // A typeless file is filtered out by userEvent's `accept` matcher, so inject
    // it onto the input directly and fire the native change event the handler
    // listens for. file.type is "" → `file.type || "image/png"` → "image/png".
    const file = new File(["x"], "typeless", { type: "" })
    Object.defineProperty(input, "files", { value: [file], configurable: true })
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }))
    })

    await waitFor(() => {
      const uploadCall = apiFetchMock.mock.calls.find((c) => c[0] === "/v1/profile/avatar/upload")
      expect(uploadCall).toBeTruthy()
      expect(JSON.parse(uploadCall![1].body).mime_type).toBe("image/png")
    })
  })

  it("shows the 'Uploading...' pending label while an upload is in flight", async () => {
    const user = userEvent.setup()
    wireApi({ onUpload: () => pending() })
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(["bytes"], "me.png", { type: "image/png" })
    await user.upload(input, file)

    expect(await screen.findByText("Uploading...")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Generate$/ })).toBeDisabled()
  })

  it("surfaces an upload error through genError", async () => {
    const user = userEvent.setup()
    wireApi({ onUpload: () => Promise.reject(new Error("disk full")) })
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(["bytes"], "me.png", { type: "image/png" })
    await user.upload(input, file)

    expect(await screen.findByText("disk full")).toBeInTheDocument()
  })

  it("falls back to 'Upload failed' for a non-Error upload rejection", async () => {
    const user = userEvent.setup()
    wireApi({ onUpload: () => Promise.reject({ weird: true }) })
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(["bytes"], "me.png", { type: "image/png" })
    await user.upload(input, file)

    expect(await screen.findByText("Upload failed")).toBeInTheDocument()
  })

  it("does nothing when the file input change carries no file", async () => {
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    // Fire a change event with an empty file list - handleFile early-returns.
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }))
    })

    expect(apiFetchMock).not.toHaveBeenCalledWith(
      "/v1/profile/avatar/upload",
      expect.anything(),
    )
  })

  it("clicking Upload triggers the hidden file input", async () => {
    const user = userEvent.setup()
    renderDialog()
    await waitForLoaded()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const clickSpy = vi.spyOn(input, "click")

    await user.click(screen.getByRole("button", { name: /Upload/ }))

    expect(clickSpy).toHaveBeenCalled()
  })
})

// ── Clear avatar ───────────────────────────────────────────────────────────

describe("ProfileDialog - clear avatar", () => {
  it("dispatches a DELETE when Remove is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ profile: profile({ avatar_url: "/avatar.png" }) })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Remove/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/profile/avatar", { method: "DELETE" }),
    )
  })

  it("disables Remove while the clear mutation is pending", async () => {
    const user = userEvent.setup()
    wireApi({ profile: profile({ avatar_url: "/avatar.png" }), onClear: () => pending() })
    renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Remove/ }))

    await waitFor(() => expect(screen.getByRole("button", { name: /Remove/ })).toBeDisabled())
  })
})

// ── Username ───────────────────────────────────────────────────────────────

describe("ProfileDialog - username", () => {
  it("seeds the username input from the loaded profile", async () => {
    wireApi({ profile: profile({ username: "alex" }) })
    renderDialog()
    await waitForLoaded()

    expect(screen.getByDisplayValue("alex")).toBeInTheDocument()
  })

  it("keeps Save disabled while the name matches the saved profile", async () => {
    wireApi({ profile: profile({ username: "alex" }) })
    renderDialog()
    await waitForLoaded()

    expect(screen.getByRole("button", { name: /Save/ })).toBeDisabled()
  })

  it("disables Save when the name is cleared to whitespace", async () => {
    const user = userEvent.setup()
    wireApi({ profile: profile({ username: "alex" }) })
    renderDialog()
    await waitForLoaded()

    const input = screen.getByDisplayValue("alex")
    await user.clear(input)
    await user.type(input, "   ")

    expect(screen.getByRole("button", { name: /Save/ })).toBeDisabled()
  })

  it("enables Save and dispatches the trimmed username when changed", async () => {
    const user = userEvent.setup()
    wireApi({ profile: profile({ username: "alex" }) })
    renderDialog()
    await waitForLoaded()

    const input = screen.getByDisplayValue("alex")
    await user.clear(input)
    await user.type(input, "  newname  ")

    const save = screen.getByRole("button", { name: /Save/ })
    expect(save).toBeEnabled()

    await user.click(save)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/profile",
        { method: "PUT", body: JSON.stringify({ username: "newname" }) },
      ),
    )
  })

  it("does not dispatch a save when the input is empty (guarded onClick)", async () => {
    const user = userEvent.setup()
    wireApi({ profile: profile({ username: "alex" }) })
    renderDialog()
    await waitForLoaded()

    const input = screen.getByDisplayValue("alex")
    await user.clear(input)

    // Button is disabled, but assert no PUT slipped through regardless.
    expect(
      apiFetchMock.mock.calls.find((c) => c[0] === "/v1/profile" && c[1]?.method === "PUT"),
    ).toBeUndefined()
  })

  it("enforces a 64-character maxLength on the username input", async () => {
    wireApi({ profile: profile({ username: "alex" }) })
    renderDialog()
    await waitForLoaded()

    expect(screen.getByDisplayValue("alex")).toHaveAttribute("maxLength", "64")
  })
})

// ── Logout ─────────────────────────────────────────────────────────────────

describe("ProfileDialog - logout", () => {
  it("calls logout() and onClose() when the Logout button is clicked", async () => {
    const user = userEvent.setup()
    const { onClose } = renderDialog()
    await waitForLoaded()

    await user.click(screen.getByRole("button", { name: /Logout/ }))

    expect(logout).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

// ── Close behaviour ──────────────────────────────────────────────────────────

describe("ProfileDialog - close", () => {
  it("calls onClose when the header X button is clicked", async () => {
    const user = userEvent.setup()
    const { onClose, container } = renderDialog()
    await waitForLoaded()

    // The X button is the only icon-only button next to the "Profile" heading.
    const header = screen.getByText("Profile").parentElement as HTMLElement
    const xButton = within(header).getByRole("button")
    await user.click(xButton)

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(container).toBeTruthy()
  })

  it("calls onClose when the backdrop is clicked", async () => {
    const user = userEvent.setup()
    const { onClose } = renderDialog()
    await waitForLoaded()

    // The outermost fixed overlay carries the onClose click handler.
    const backdrop = document.querySelector(".fixed.inset-0") as HTMLElement
    await user.click(backdrop)

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("does not call onClose when the inner card is clicked (stopPropagation)", async () => {
    const user = userEvent.setup()
    const { onClose } = renderDialog()
    await waitForLoaded()

    // Click the heading inside the card - the inner div stops propagation so
    // the backdrop's onClose never fires.
    await user.click(screen.getByText("Profile"))

    expect(onClose).not.toHaveBeenCalled()
  })
})
