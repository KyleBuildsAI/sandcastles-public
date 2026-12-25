/**
 * Artifact classifier - pure mapping from filename + content to
 * (artifact_type, renderer_type, mime, is_previewable, is_editable,
 * auto_open_preference). Used by the artifacts route on create + by
 * the agent runner / chat ingest hooks when surfacing artifacts.
 *
 * Renderer mapping (per the spec):
 *   .html .htm   → iframe          (auto-open)
 *   .md          → markdown        (auto-open if >10 lines, else button)
 *   .svg         → svg             (auto-open)
 *   .mmd .mermaid→ mermaid         (auto-open)
 *   .jsx .tsx    → code (react fallback)
 *   .json .yaml .yml .css .js .ts .py .sh .sql → code (button only)
 *   .png .jpg .jpeg .webp .gif → image (auto-open)
 *   .pdf         → pdf             (button - opens in browser)
 *   external URL → external        (button)
 *   else         → none             (button)
 */

export interface ArtifactClassification {
  artifact_type:
    | "html" | "react" | "markdown" | "svg" | "mermaid" | "json" | "text"
    | "code" | "image" | "video" | "audio" | "pdf" | "diagram" | "app_preview" | "external_url" | "unknown";
  renderer_type:
    | "iframe" | "markdown" | "svg" | "mermaid" | "code" | "image" | "video" | "audio" | "pdf" | "external" | "none";
  mime_type: string | null;
  is_previewable: boolean;
  is_editable: boolean;
  auto_open_preference: "auto" | "button" | "none";
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm":  "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "text/javascript; charset=utf-8",
  ".ts":   "text/typescript; charset=utf-8",
  ".tsx":  "text/typescript; charset=utf-8",
  ".jsx":  "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif":  "image/gif",
  ".webp": "image/webp",
  ".mp4":  "video/mp4",
  ".webm": "video/webm",
  ".mov":  "video/quicktime",
  ".mp3":  "audio/mpeg",
  ".wav":  "audio/wav",
  ".m4a":  "audio/mp4",
  ".ogg":  "audio/ogg",
  ".pdf":  "application/pdf",
  ".txt":  "text/plain; charset=utf-8",
  ".md":   "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".mmd":  "text/plain; charset=utf-8",
  ".mermaid": "text/plain; charset=utf-8",
  ".yml":  "text/yaml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".sql":  "text/plain; charset=utf-8",
  ".py":   "text/x-python; charset=utf-8",
  ".sh":   "text/x-sh; charset=utf-8",
  ".xml":  "application/xml",
};

function ext(name: string): string {
  const i = name.lastIndexOf(".");
  if (i < 0) return "";
  return name.slice(i).toLowerCase();
}

export function mimeForArtifact(name: string): string | null {
  return MIME_BY_EXT[ext(name)] ?? null;
}

/**
 * Classify by filename / extension, optionally hinting from content.
 * `explicitType` short-circuits inference if the caller already knows
 * (e.g. agent emits "react" or "mermaid" hints in fenced code blocks).
 */
export function classifyArtifact(
  fileName: string,
  inlineContent: string | null,
  explicitType?: string | undefined,
): ArtifactClassification {
  const e = ext(fileName);
  const mime = MIME_BY_EXT[e] ?? null;

  // Honor explicit hint when valid.
  if (explicitType) {
    const hint = explicitType.toLowerCase();
    if (hint === "html") return { artifact_type: "html", renderer_type: "iframe", mime_type: mime ?? "text/html; charset=utf-8", is_previewable: true, is_editable: true, auto_open_preference: "auto" };
    if (hint === "markdown" || hint === "md") {
      const lines = (inlineContent ?? "").split("\n").length;
      return { artifact_type: "markdown", renderer_type: "markdown", mime_type: mime ?? "text/markdown; charset=utf-8", is_previewable: true, is_editable: true, auto_open_preference: lines > 10 ? "auto" : "button" };
    }
    if (hint === "svg")      return { artifact_type: "svg",      renderer_type: "svg",      mime_type: mime ?? "image/svg+xml", is_previewable: true, is_editable: true, auto_open_preference: "auto" };
    if (hint === "mermaid")  return { artifact_type: "mermaid",  renderer_type: "mermaid",  mime_type: "text/plain; charset=utf-8", is_previewable: true, is_editable: true, auto_open_preference: "auto" };
    if (hint === "react" || hint === "jsx" || hint === "tsx")
                              return { artifact_type: "react",    renderer_type: "code",     mime_type: mime ?? "text/typescript; charset=utf-8", is_previewable: false, is_editable: true, auto_open_preference: "button" };
    if (hint === "image")    return { artifact_type: "image",    renderer_type: "image",    mime_type: mime ?? "application/octet-stream", is_previewable: true, is_editable: false, auto_open_preference: "auto" };
    if (hint === "video")    return { artifact_type: "video",    renderer_type: "video",    mime_type: mime ?? "video/mp4", is_previewable: true, is_editable: false, auto_open_preference: "auto" };
    if (hint === "audio")    return { artifact_type: "audio",    renderer_type: "audio",    mime_type: mime ?? "audio/mpeg", is_previewable: true, is_editable: false, auto_open_preference: "auto" };
    if (hint === "pdf")      return { artifact_type: "pdf",      renderer_type: "pdf",      mime_type: mime ?? "application/pdf", is_previewable: true, is_editable: false, auto_open_preference: "button" };
    if (hint === "external_url" || hint === "external")
                              return { artifact_type: "external_url", renderer_type: "external", mime_type: null, is_previewable: true, is_editable: false, auto_open_preference: "button" };
    if (hint === "json" || hint === "code" || hint === "text")
                              return { artifact_type: hint as "json"|"code"|"text", renderer_type: "code", mime_type: mime, is_previewable: false, is_editable: true, auto_open_preference: "button" };
  }

  // Extension-based classification.
  switch (e) {
    case ".html": case ".htm":
      return { artifact_type: "html", renderer_type: "iframe", mime_type: mime!, is_previewable: true, is_editable: true, auto_open_preference: "auto" };
    case ".md": case ".markdown": {
      const lines = (inlineContent ?? "").split("\n").length;
      return { artifact_type: "markdown", renderer_type: "markdown", mime_type: mime!, is_previewable: true, is_editable: true, auto_open_preference: lines > 10 ? "auto" : "button" };
    }
    case ".svg":
      return { artifact_type: "svg", renderer_type: "svg", mime_type: mime!, is_previewable: true, is_editable: true, auto_open_preference: "auto" };
    case ".mmd": case ".mermaid":
      return { artifact_type: "mermaid", renderer_type: "mermaid", mime_type: "text/plain; charset=utf-8", is_previewable: true, is_editable: true, auto_open_preference: "auto" };
    case ".jsx": case ".tsx":
      return { artifact_type: "react", renderer_type: "code", mime_type: mime ?? "text/typescript; charset=utf-8", is_previewable: false, is_editable: true, auto_open_preference: "button" };
    case ".png": case ".jpg": case ".jpeg": case ".gif": case ".webp":
      return { artifact_type: "image", renderer_type: "image", mime_type: mime!, is_previewable: true, is_editable: false, auto_open_preference: "auto" };
    case ".mp4": case ".webm": case ".mov":
      return { artifact_type: "video", renderer_type: "video", mime_type: mime!, is_previewable: true, is_editable: false, auto_open_preference: "auto" };
    case ".mp3": case ".wav": case ".m4a": case ".ogg":
      return { artifact_type: "audio", renderer_type: "audio", mime_type: mime!, is_previewable: true, is_editable: false, auto_open_preference: "auto" };
    case ".pdf":
      return { artifact_type: "pdf", renderer_type: "pdf", mime_type: mime!, is_previewable: true, is_editable: false, auto_open_preference: "button" };
    case ".json":
      return { artifact_type: "json", renderer_type: "code", mime_type: mime!, is_previewable: false, is_editable: true, auto_open_preference: "button" };
    case ".css": case ".js": case ".mjs": case ".ts": case ".py": case ".sh": case ".sql": case ".yml": case ".yaml":
      return { artifact_type: "code", renderer_type: "code", mime_type: mime ?? "text/plain; charset=utf-8", is_previewable: false, is_editable: true, auto_open_preference: "button" };
    case ".txt":
      return { artifact_type: "text", renderer_type: "code", mime_type: mime!, is_previewable: false, is_editable: true, auto_open_preference: "button" };
  }

  // Fallback: locked / lock files / hidden config / unknown - never auto-open.
  if (/^(\.|package-lock\.json$|yarn\.lock$|pnpm-lock\.yaml$|\.env)/i.test(fileName.split("/").pop() ?? "")) {
    return { artifact_type: "unknown", renderer_type: "none", mime_type: null, is_previewable: false, is_editable: false, auto_open_preference: "none" };
  }
  return { artifact_type: "unknown", renderer_type: "none", mime_type: null, is_previewable: false, is_editable: false, auto_open_preference: "button" };
}
