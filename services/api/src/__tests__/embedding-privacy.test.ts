/**
 * Phase 4b: privacy-routing for embeddings + cross-contamination filter.
 *
 * Mocks db + workstation-manager + LiteLLM. Exercises:
 *   - privacy=required + workstation available → uses local-nomic-embed
 *   - privacy=required + workstation offline → throws (no OpenAI fallback)
 *   - privacy unset / "preferred" → unchanged OpenAI path
 *   - cross-contamination: private fact NOT surfaced to a cloud-bound query
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";

const litellmCalls: Array<{ model: string; url: string }> = [];
let litellmSrv: Server;

function startLitellm(port: number): Server {
  return createServer((req, res) => {
    if (req.url?.startsWith("/v1/embeddings")) {
      let body = "";
      req.on("data", (c) => body += c);
      req.on("end", () => {
        const parsed = JSON.parse(body) as { model: string };
        litellmCalls.push({ model: parsed.model, url: req.url ?? "" });
        const dim = parsed.model.startsWith("local-") ? 768 : 1536;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ embedding: Array(dim).fill(0.01) }] }));
      });
      return;
    }
    res.writeHead(404); res.end();
  }).listen(port, "127.0.0.1");
}

const LITELLM_PORT = 39_236;
litellmSrv = startLitellm(LITELLM_PORT);
process.env.LITELLM_URL = `http://127.0.0.1:${LITELLM_PORT}`;
process.env.LITELLM_API_KEY = "test";
process.env.EMBEDDING_MODEL = "text-embedding-3-small";
process.env.OPENAI_API_KEY = "test";

// Stub the workstation manager: tests flip its return value.
const wmStub = { available: true };
mock.module("../lib/workstation-manager.js", {
  namedExports: {
    getWorkstationManager: () => ({
      isAvailable: () => wmStub.available,
      waitForAvailable: async () => wmStub.available,
    }),
  },
});

// Capture facts table state for cross-contamination test.
interface FactRow { id: string; subject: string; predicate: string; object: string; confidence: number; privacy_tier: string; project_id: string | null }
const dbState: { facts: FactRow[] } = { facts: [] };

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      // Fact retrieval - getRelevantFacts vector path
      if (sql.includes("FROM facts") && sql.includes("ORDER BY embedding")) {
        const includesPrivateFilter = sql.includes("privacy_tier <> 'local'");
        const rows = dbState.facts.filter((f) => !includesPrivateFilter || f.privacy_tier !== "local");
        return { rows };
      }
      // Fact retrieval - fulltext fallback
      if (sql.includes("FROM facts") && sql.includes("plainto_tsquery")) {
        return { rows: [] };
      }
      // Fact insert (with privacy_tier + embedding_model)
      if (sql.startsWith("INSERT INTO facts")) {
        const [subject, predicate, object, confidence, , , projectId, , , privacy_tier] = (params ?? []) as [string, string, string, number, unknown, unknown, string | null, unknown, unknown, string];
        const id = `fact-${dbState.facts.length + 1}`;
        dbState.facts.push({ id, subject, predicate, object, confidence: Number(confidence), privacy_tier, project_id: projectId });
        return { rows: [{ id }] };
      }
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});

const stamp = Date.now();
const embeddings = await import(`../lib/embeddings.js?t=${stamp}`);
const factSearch = await import(`../lib/memory/fact-search.js?t=${stamp}`);

test("privacy=required + workstation available → local-nomic-embed", async () => {
  litellmCalls.length = 0;
  wmStub.available = true;
  const result = await embeddings.generateEmbeddingDetailed("hello world", { privacy: "required" });
  assert.equal(result?.model, "local-nomic-embed");
  assert.equal(litellmCalls.at(-1)?.model, "local-nomic-embed");
});

test("privacy=required + workstation offline → throws clean error, NO OpenAI fallback", async () => {
  litellmCalls.length = 0;
  wmStub.available = false;
  await assert.rejects(
    embeddings.generateEmbeddingDetailed("hello world", { privacy: "required" }),
    /Local inference unavailable/
  );
  assert.equal(litellmCalls.length, 0, "OpenAI must not be called when workstation is offline in Private Mode");
});

test("privacy unset → OpenAI path (text-embedding-3-small)", async () => {
  litellmCalls.length = 0;
  wmStub.available = false; // workstation state must be irrelevant here
  const result = await embeddings.generateEmbeddingDetailed("hello world");
  assert.equal(result?.model, "text-embedding-3-small");
  assert.equal(litellmCalls.at(-1)?.model, "text-embedding-3-small");
});

test("cross-contamination: private fact NOT surfaced to cloud-bound retrieval", async () => {
  // Seed a private fact and a cloud fact directly into the mock DB.
  dbState.facts = [
    { id: "f1", subject: "user", predicate: "dislikes", object: "secret-topic", confidence: 0.9, privacy_tier: "local", project_id: null },
    { id: "f2", subject: "user", predicate: "likes", object: "public-topic", confidence: 0.9, privacy_tier: "cloud", project_id: null },
  ];
  wmStub.available = true;

  // Cloud-bound query: must only see the cloud fact.
  const cloudResults = await factSearch.getRelevantFacts("any", null, 10) as Array<{ object: string }>;
  const cloudObjects = cloudResults.map((f: { object: string }) => f.object);
  assert.ok(!cloudObjects.includes("secret-topic"), "private fact leaked to cloud retrieval");
  assert.ok(cloudObjects.includes("public-topic"));

  // Private query: must see both.
  const privateResults = await factSearch.getRelevantFacts("any", null, 10, { privacy: "required" }) as Array<{ object: string }>;
  const privateObjects = privateResults.map((f: { object: string }) => f.object);
  assert.ok(privateObjects.includes("secret-topic"));
  assert.ok(privateObjects.includes("public-topic"));
});

test("cleanup", async () => {
  await new Promise<void>((r) => { litellmSrv.closeAllConnections?.(); litellmSrv.close(() => r()); });
});
