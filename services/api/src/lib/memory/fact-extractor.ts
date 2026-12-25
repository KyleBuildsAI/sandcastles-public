import {isDiagnosticConversation} from "../voice/conversation-provenance.js";
/**
 * Fact extractor - autonomous BullMQ writer.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   This module MUST NOT call invalidateSessionPrompt. Fact writes persist
 *   to the database immediately and become visible in the system prompt
 *   only when the next session starts. See lib/prompt/system-prompt-cache.ts.
 */
import { chatCompletion } from "../llm.js";
import { query } from "../db.js";
import { generateEmbeddingDetailed } from "../embeddings.js";
import { logEvent } from "../observability/logger.js";
import { scanMemoryContent, toLogPayload } from "../security/memory-scanner.js";

const EXTRACTION_PROMPT = `You are a fact extraction engine. Analyze the conversation and extract factual statements as subject-predicate-object triples.

Rules:
- Only extract CLEAR, STATED facts - do not infer or guess.
- Each fact must have: subject, predicate, object, confidence (0.0-1.0).
- If a fact contradicts a previously known fact (e.g., "favorite language" changing), set "supersedes": true.
- Confidence: 1.0 for explicit statements ("I live in LA"), 0.7-0.9 for strong implications, below 0.7 skip.
- Keep subjects as proper nouns or "user" for the human.
- Keep predicates as short verb phrases.
- Skip greetings, pleasantries, and meta-conversation.
- If no facts are extractable, return an empty array.

Also extract relationships between facts if they exist. Relationship types: "uses", "used_for", "part_of", "related_to", "created_by", "depends_on", "prefers_over", "located_in", "works_at", "associated_with".

Respond with valid JSON only. No markdown fences.

{"facts": [{"subject": "string", "predicate": "string", "object": "string", "confidence": 0.9, "supersedes": false}], "relationships": [{"from_fact_index": 0, "relationship": "used_for", "to_fact_index": 1, "confidence": 0.8}]}`;

export async function extractFacts(
  inputMessage: string,
  outputMessage: string,
  taskId: string | null,
  conversationId: string | null,
  projectId?: string | null,
  opts?: { privacy?: "required" | "preferred" }
): Promise<void> {
  if (process.env.FACT_EXTRACTION_ENABLED === "false") return;

  try {
    // Also guard already-queued work before any inference or personal fact write.
    if(await isDiagnosticConversation(conversationId))return;
    const messages = [
      { role: "system" as const, content: EXTRACTION_PROMPT },
      { role: "user" as const, content: `User said: "${inputMessage}"\n\nAssistant replied: "${outputMessage.slice(0, 2000)}"` },
    ];

    const response = await chatCompletion(messages, undefined, {
      routingContext: { assistantTier: "fast", context: "fact-extraction", privacy: opts?.privacy },
      maxTokens: 1024,
      temperature: 0.1,
      privacy: opts?.privacy,
    });

    let parsed: {
      facts: Array<{ subject: string; predicate: string; object: string; confidence: number; supersedes?: boolean }>;
      relationships?: Array<{ from_fact_index: number; relationship: string; to_fact_index: number; confidence: number }>;
    };
    try {
      const cleaned = response.content.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
      parsed = JSON.parse(cleaned);
    } catch {
      // fire-and-forget
      return; // Parsing failed - not critical
    }

    if (!Array.isArray(parsed.facts)) return;

    const insertedIds: string[] = [];

    for (const fact of parsed.facts) {
      if (!fact.subject || !fact.predicate || !fact.object) continue;
      if (fact.confidence < 0.7) { insertedIds.push(""); continue; }

      if (fact.supersedes) {
        const existing = await query<{ id: string }>(
          "SELECT id FROM facts WHERE subject = $1 AND predicate = $2 AND valid_to IS NULL",
          [fact.subject, fact.predicate]
        );
        const newFactId = await insertFact(fact, taskId, conversationId, projectId, opts);
        // Scanner rejects skip persistence - record an empty placeholder so
        // downstream relationship indexing can detect the skip.
        insertedIds.push(newFactId ?? "");
        if (newFactId) {
          for (const old of existing.rows) {
            await query("UPDATE facts SET valid_to = NOW(), superseded_by = $1 WHERE id = $2", [newFactId, old.id]);
          }
          if (existing.rows.length > 0) {
            logEvent("warn", "memory", `Fact superseded: ${fact.subject} ${fact.predicate}`, { taskId: taskId ?? undefined, metadata: { old_count: existing.rows.length } });
          }
        }
      } else {
        const id = await insertFact(fact, taskId, conversationId, projectId, opts);
        insertedIds.push(id ?? "");
      }
    }

    const extractedCount = insertedIds.filter(Boolean).length;
    if (extractedCount > 0) {
      logEvent("info", "memory", `Facts extracted: ${extractedCount}`, { taskId: taskId ?? undefined, metadata: { count: extractedCount } });
    }

    // Insert relationships
    if (Array.isArray(parsed.relationships)) {
      for (const rel of parsed.relationships) {
        const fromId = insertedIds[rel.from_fact_index];
        const toId = insertedIds[rel.to_fact_index];
        if (!fromId || !toId || !rel.relationship) continue;
        await query(
          "INSERT INTO fact_relationships (fact_id_a, relationship_type, fact_id_b, confidence) VALUES ($1, $2, $3, $4)",
          [fromId, rel.relationship, toId, rel.confidence ?? 0.8]
        );
      }
    }
  } catch (err) {
    console.error(JSON.stringify({
      level: "error",
      msg: "Fact extraction failed",
      error: err instanceof Error ? err.message : String(err),
    }));
  }
}

async function insertFact(
  fact: { subject: string; predicate: string; object: string; confidence: number },
  taskId: string | null,
  conversationId: string | null,
  projectId?: string | null,
  opts?: { privacy?: "required" | "preferred" }
): Promise<string | null> {
  const searchText = `${fact.subject} ${fact.predicate} ${fact.object}`;
  // Scan extracted fact content. Fact extraction is autonomous (BullMQ
  // queued from chat output) - writer = "agent". Block-tier rejects skip
  // the persist; warn-tier logs and proceeds.
  const scan = scanMemoryContent(searchText, { writer: "agent" });
  if (scan.verdict === "reject") {
    logEvent("warn", "memory", "memory_scan_rejected", { metadata: toLogPayload(scan, "agent", "facts") });
    return null;
  }
  if (scan.findings.length > 0) {
    logEvent("info", "memory", "memory_scan_warning", { metadata: toLogPayload(scan, "agent", "facts") });
  }
  // facts.embedding is vector(1536) cloud; generate a cloud (1536) embedding to
  // match the column - the local-first 768 default fails the insert. A
  // privacy='required' fact must NOT be cloud-embedded (leak): leave its
  // embedding null (privacy_tier='local' below) and rely on tsvector recall.
  const result = opts?.privacy === "required"
    ? null
    : await generateEmbeddingDetailed(searchText, { modelOverride: "cloud" });
  const vectorStr = result ? `[${result.vector.join(",")}]` : null;
  const embeddingModel = result?.model ?? null;
  const privacyTier = opts?.privacy === "required" ? "local" : "cloud";

  const inserted = await query<{ id: string }>(
    `INSERT INTO facts (subject, predicate, object, confidence, source_task_id, source_conversation_id, project_id, embedding, search_vector, privacy_tier, embedding_model)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector, to_tsvector('english', $9), $10, $11)
     RETURNING id`,
    [fact.subject, fact.predicate, fact.object, fact.confidence, taskId, conversationId, projectId ?? null, vectorStr, searchText, privacyTier, embeddingModel]
  );

  return inserted.rows[0].id;
}
