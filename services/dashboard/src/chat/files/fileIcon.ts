/**
 * Returns the lucide icon component name + tailwind color class for
 * a given mime type. Centralized so chat bubbles, the tray, and the
 * project panel all show the same affordance for the same file.
 */
import {
  FileText, FileImage, FileSpreadsheet, FileCode, FileJson, File as FileIcon,
  FileVideo, FileAudio,
} from "../../components/lucide"

export function iconForMime(mime: string): { Icon: typeof FileIcon; color: string } {
  if (mime.startsWith("image/")) return { Icon: FileImage, color: "text-pink-400" }
  if (mime.startsWith("video/")) return { Icon: FileVideo, color: "text-violet-400" }
  if (mime.startsWith("audio/")) return { Icon: FileAudio, color: "text-amber-400" }
  if (mime === "application/pdf") return { Icon: FileText, color: "text-red-400" }
  if (mime === "application/json" || mime === "application/yaml" || mime === "application/x-yaml") return { Icon: FileJson, color: "text-emerald-400" }
  if (mime === "text/csv"
      || mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      || mime === "application/vnd.ms-excel") return { Icon: FileSpreadsheet, color: "text-emerald-400" }
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return { Icon: FileText, color: "text-sky-400" }
  if (mime === "text/markdown") return { Icon: FileText, color: "text-amber-300" }
  if (mime === "text/html" || mime === "text/css" || mime.startsWith("text/javascript")
      || mime.startsWith("text/typescript") || mime === "application/javascript"
      || mime === "text/x-python" || mime === "text/x-sh") return { Icon: FileCode, color: "text-cyan-400" }
  if (mime.startsWith("text/")) return { Icon: FileText, color: "text-sc-text-secondary" }
  return { Icon: FileIcon, color: "text-sc-muted" }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
