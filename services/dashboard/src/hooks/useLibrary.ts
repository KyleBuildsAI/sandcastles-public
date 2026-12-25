import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"

// Mirrors hooks/useTasks.ts: a typed filter shape, a buildParams() that walks a
// URLSearchParams, and a single useQuery keyed on ["library", filters].

export type LibraryCategory = "image" | "video" | "audio" | "file"
export type LibrarySort = "name" | "modified" | "size"
export type LibraryOrder = "asc" | "desc"

export interface LibraryFilters {
  category?: LibraryCategory
  sort?: LibrarySort
  order?: LibraryOrder
  q?: string
  limit?: number
  offset?: number
}

export interface LibraryItem {
  id: string
  kind: "file" | "artifact"
  name: string
  category: "image" | "video" | "audio" | "file"
  mime_type: string | null
  // size_bytes can arrive as a string because Postgres bigint is serialized
  // as text by node-postgres; callers Number() it before formatting.
  size_bytes: number | string
  created_at: string
  privacy_tier: string
  conversation_id: string | null
  project_id: string | null
  serve_url: string
}

export interface LibraryResponse {
  items: LibraryItem[]
  total: number
  limit: number
  offset: number
}

function buildParams(filters?: LibraryFilters): string {
  const p = new URLSearchParams()
  if (filters?.category) p.set("category", filters.category)
  if (filters?.sort) p.set("sort", filters.sort)
  if (filters?.order) p.set("order", filters.order)
  if (filters?.q) p.set("q", filters.q)
  p.set("limit", String(filters?.limit ?? 50))
  p.set("offset", String(filters?.offset ?? 0))
  return p.toString()
}

export function useLibrary(filters?: LibraryFilters) {
  return useQuery({
    queryKey: ["library", filters],
    queryFn: () => apiFetch<LibraryResponse>(`/v1/library?${buildParams(filters)}`),
  })
}
