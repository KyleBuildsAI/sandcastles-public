import { describe, it, expect } from "vitest"
import {
  FileText, FileImage, FileSpreadsheet, FileCode, FileJson, File as FileIcon,
  FileVideo, FileAudio,
} from "../../../components/lucide"
import { iconForMime, formatBytes } from "../fileIcon"

describe("iconForMime", () => {
  it("maps image/* to FileImage / pink", () => {
    const r = iconForMime("image/png")
    expect(r.Icon).toBe(FileImage)
    expect(r.color).toBe("text-pink-400")
    expect(iconForMime("image/jpeg").Icon).toBe(FileImage)
    expect(iconForMime("image/svg+xml").Icon).toBe(FileImage)
  })

  it("maps video/* to FileVideo / violet", () => {
    const r = iconForMime("video/mp4")
    expect(r.Icon).toBe(FileVideo)
    expect(r.color).toBe("text-violet-400")
    expect(iconForMime("video/webm").Icon).toBe(FileVideo)
  })

  it("maps audio/* to FileAudio / amber", () => {
    const r = iconForMime("audio/mpeg")
    expect(r.Icon).toBe(FileAudio)
    expect(r.color).toBe("text-amber-400")
    expect(iconForMime("audio/wav").Icon).toBe(FileAudio)
  })

  it("maps application/pdf to FileText / red", () => {
    const r = iconForMime("application/pdf")
    expect(r.Icon).toBe(FileText)
    expect(r.color).toBe("text-red-400")
  })

  it("maps json and yaml variants to FileJson / emerald", () => {
    for (const m of ["application/json", "application/yaml", "application/x-yaml"]) {
      const r = iconForMime(m)
      expect(r.Icon).toBe(FileJson)
      expect(r.color).toBe("text-emerald-400")
    }
  })

  it("maps csv and excel mimes to FileSpreadsheet / emerald", () => {
    for (const m of [
      "text/csv",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-excel",
    ]) {
      const r = iconForMime(m)
      expect(r.Icon).toBe(FileSpreadsheet)
      expect(r.color).toBe("text-emerald-400")
    }
  })

  it("maps docx to FileText / sky", () => {
    const r = iconForMime(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    )
    expect(r.Icon).toBe(FileText)
    expect(r.color).toBe("text-sky-400")
  })

  it("maps markdown to FileText / amber-300", () => {
    const r = iconForMime("text/markdown")
    expect(r.Icon).toBe(FileText)
    expect(r.color).toBe("text-amber-300")
  })

  it("maps code/script mimes to FileCode / cyan", () => {
    for (const m of [
      "text/html",
      "text/css",
      "text/javascript",
      "text/javascript;charset=utf-8",
      "text/typescript",
      "application/javascript",
      "text/x-python",
      "text/x-sh",
    ]) {
      const r = iconForMime(m)
      expect(r.Icon).toBe(FileCode)
      expect(r.color).toBe("text-cyan-400")
    }
  })

  it("maps generic text/* to FileText / zinc", () => {
    const r = iconForMime("text/plain")
    expect(r.Icon).toBe(FileText)
    expect(r.color).toBe("text-zinc-300")
  })

  it("falls back to File / sc-muted for unknown mimes", () => {
    const r = iconForMime("application/octet-stream")
    expect(r.Icon).toBe(FileIcon)
    expect(r.color).toBe("text-sc-muted")
    expect(iconForMime("").Icon).toBe(FileIcon)
  })
})

describe("formatBytes", () => {
  it("formats bytes under 1 KiB", () => {
    expect(formatBytes(0)).toBe("0 B")
    expect(formatBytes(512)).toBe("512 B")
    expect(formatBytes(1023)).toBe("1023 B")
  })

  it("formats kilobytes", () => {
    expect(formatBytes(1024)).toBe("1.0 KB")
    expect(formatBytes(1536)).toBe("1.5 KB")
    expect(formatBytes(1024 * 1024 - 1)).toBe("1024.0 KB")
  })

  it("formats megabytes", () => {
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB")
    expect(formatBytes(Math.round(1024 * 1024 * 2.5))).toBe("2.5 MB")
  })

  it("formats gigabytes", () => {
    expect(formatBytes(1024 * 1024 * 1024)).toBe("1.00 GB")
    expect(formatBytes(1024 * 1024 * 1024 * 3)).toBe("3.00 GB")
  })
})
