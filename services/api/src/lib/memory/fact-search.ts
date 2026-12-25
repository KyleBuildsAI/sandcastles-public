import { query } from "../db.js";
import { generateEmbedding } from "../embeddings.js";
import { scanRetrievedMemory } from "../security/memory-scanner.js";

interface FactResult {
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
}

// P6-1: read-time scan helper. Scans the assembled triple text per fact.
// Block-tier in enforce mode filters the fact out; log_only mode passes
// through. Logged regardless.
async function scanFacts(facts: FactResult[]): Promise<FactResult[]> {
  const safe: FactResult[] = [];
  for (const f of facts) {
    const text = `${f.subject} ${f.predicate} ${f.object}`;
    const r = await scanRetrievedMemory(text, {
      source: "fact_search",
      itemId: `${f.subject}|${f.predicate}`.slice(0, 96),
    });
    if (r.ok) safe.push(f);
  }
  return safe;
}

export async function getRelevantFacts(
  searchQuery: string,
  projectId?: string | null,
  limit = 10,
  opts?: { privacy?: "required" | "preferred" },
  execute:typeof query=query
): Promise<FactResult[]> {
  // facts.embedding is a 1536-dim cloud column (vector(1536) + HNSW index).
  // The generic generateEmbedding defaults to local-first (768-dim), which
  // throws "different vector dimensions 768 and 1536" against that index. Force
  // the cloud (1536) model to match the column; a privacy='required' query must
  // not be cloud-embedded (leak), so it skips to the tsvector fallback below.
  const embedding = opts?.privacy === "required"
    ? null
    : await generateEmbedding(searchQuery, { modelOverride: "cloud" });

  // Cloud-bound retrieval must not see facts written under privacy='required'.
  // Private retrieval sees everything.
  const privacyFilter = opts?.privacy === "required" ? "" : "AND privacy_tier <> 'local'";

  const provenanceFilter = "AND NOT EXISTS (SELECT 1 FROM conversations memory_source WHERE memory_source.id=facts.source_conversation_id AND memory_source.metadata->>'diagnostic_replay'='true')";

  if (embedding) {
    const vectorStr = `[${embedding.join(",")}]`;
    const result = await execute<FactResult>(
      `SELECT subject, predicate, object, confidence
       FROM facts
       WHERE valid_to IS NULL
         AND (project_id IS NULL ${projectId ? "OR project_id = $3" : ""})
         ${privacyFilter}
       ${provenanceFilter}
       ORDER BY embedding <=> $1::vector
       LIMIT $2`,
      projectId ? [vectorStr, limit, projectId] : [vectorStr, limit]
    );
    return scanFacts(result.rows);
  }

  // Fallback: tsvector search, then return all current facts if no tsvector match
  const tsResult = await execute<FactResult>(
    `SELECT subject, predicate, object, confidence
     FROM facts
     WHERE valid_to IS NULL
       AND (project_id IS NULL ${projectId ? "OR project_id = $3" : ""})
       AND search_vector @@ plainto_tsquery('english', $1)
       ${privacyFilter}
       ${provenanceFilter}
     ORDER BY ts_rank(search_vector, plainto_tsquery('english', $1)) DESC
     LIMIT $2`,
    projectId ? [searchQuery, limit, projectId] : [searchQuery, limit]
  );

  if (tsResult.rows.length > 0) return scanFacts(tsResult.rows);

  // L4: Return empty array when no match found (was: return all recent facts)
  return [];
}

export function formatFactsForPrompt(facts: FactResult[]): string {
  if (facts.length === 0) return "";

  const lines = facts.map(
    (f) => `- ${f.subject} ${f.predicate} ${f.object} (confidence: ${Number(f.confidence).toFixed(2)})`
  );

  return `## Your Memory

You know the following facts about the user and their context:
${lines.join("\n")}

Use these facts to inform your response when relevant. Do not mention that you retrieved them from memory.`;
}
