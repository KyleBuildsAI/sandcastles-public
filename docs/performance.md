# SandCastles Performance Assessment

## Container Memory Usage

| Container | Memory | Notes |
|---|---|---|
| sandcastles-litellm | ~806 MB | Python process, largest consumer |
| sandcastles-caddy | ~88 MB | Reverse proxy + TLS |
| sandcastles-api | ~46 MB | Node.js, BullMQ worker, all services |
| sandcastles-postgres | ~31 MB | PostgreSQL 17 + pgvector |
| sandcastles-redis | ~7 MB | Redis 7 with AOF persistence |
| **Total** | **~978 MB** | Of 6 GB container RAM |

## 1. LiteLLM Memory (806 MB)

### Findings

- **Version:** 1.82.3 (image: `ghcr.io/berriai/litellm:v1.82.3-stable.patch.2`)
- **Memory:** 806 MB, stable (does not grow under load)
- **`set_verbose: false`** is configured and honored (no debug log spam)
- **No memory limit** set on the container (Docker `Memory: 0`)

### Root Cause

LiteLLM is a Python application that loads the full `litellm` library (400+ provider SDKs), FastAPI, Uvicorn, and SQLAlchemy at startup. The 800 MB footprint is the baseline cost of the Python runtime + library imports, not a leak.

### Alternatives Considered

| Option | Memory | Trade-off |
|---|---|---|
| LiteLLM (current) | ~800 MB | Full provider support, routing, fallbacks |
| Direct Anthropic SDK | ~50 MB | Loses multi-provider support, no OpenAI embedding proxy |
| Custom proxy (Node.js) | ~30 MB | Must re-implement auth, retries, model mapping |

### Recommendation

**Accept as-is.** The 806 MB is a fixed baseline cost (not growing). With 6 GB container RAM and ~1 GB total usage, there's 5 GB headroom. The benefits (multi-provider routing, embedding proxy, API compatibility) outweigh the memory cost.

If RAM becomes constrained, the first target would be switching to direct Anthropic SDK calls (saving ~750 MB) and handling OpenAI embeddings separately.

## 2. Fact Extraction

### Throttle

A 10-word minimum filter was added to skip fact extraction for trivial messages (e.g., "Say hello", "What time is it?"). This reduces:
- Haiku API calls (~$0.001 each)
- Background BullMQ job queue load
- Unnecessary fact table growth

### Growth Rate

| Metric | Current | Projected (1 year) |
|---|---|---|
| Facts | 158 | ~2,000 (assuming 5-10 facts/day) |
| Facts table size | < 1 MB | ~5-10 MB |
| Embedding storage | 0 (OpenAI quota exhausted) | ~12 MB (at 1536 dims × 4 bytes × 2,000 rows) |

Growth is well within PostgreSQL's capacity. No partitioning or archival needed.

## 3. Log Table

- **Current entries:** 325
- **Pruning:** Active via BullMQ daily job at 3 AM Pacific
- **Retention:** 30 days (`LOG_RETENTION_DAYS`)
- **Projected steady state:** ~3,000-5,000 entries (100-150/day × 30 days)
- **Storage impact:** < 5 MB at steady state

No action needed. The auto-prune keeps the table bounded.

## 4. pgvector Indexes

Three HNSW indexes were created on embedding columns:

```
idx_facts_embedding_hnsw  (facts.embedding)
idx_tasks_embedding_hnsw  (tasks.embedding)
idx_skills_embedding_hnsw (skills.embedding)
```

### Why HNSW over IVFFlat

- **HNSW** works on empty/small tables (no training data needed)
- **IVFFlat** requires a minimum number of rows for cluster training
- HNSW has slightly higher memory overhead but better recall at small scale

### Expected Improvement

At current scale (< 200 rows), the index has minimal impact - sequential scan is fast. At 10,000+ rows, HNSW will provide ~10-100x speedup for similarity queries (from O(n) scan to O(log n) graph traversal).

## 5. Database Size

| Metric | Value |
|---|---|
| Current DB size | 11 MB |
| Tables | 28 |
| Largest table | tasks (~170 rows) |
| Projected (1 year) | ~50-100 MB |

PostgreSQL can efficiently handle databases up to several GB. No optimization needed.

## 6. API Server

- **Memory:** 46 MB (Node.js process)
- **CPU:** < 0.1% at idle
- **BullMQ concurrency:** 3 workers
- **Startup time:** ~3 seconds

The API server is well within resource limits. Node.js memory grows slowly with connection count but is bounded.
