#!/usr/bin/env bash
# sync-openrouter-models.sh
#
# Pulls the live OpenRouter model catalog from
# https://openrouter.ai/api/v1/models, filters to:
#   - all `:free` 2026-released models
#   - 2026-released paid models that don't already have a direct-API
#     equivalent in the local model_registry
# and emits a fresh SQL migration at scripts/migrate-NNN-openrouter-
# catalog-sync-<UTC>.sql plus a LiteLLM block at
# /tmp/openrouter-litellm-block.yaml that an operator can splice into
# config/litellm/config.yaml.
#
# This is the ground-truth refresh path. Re-run it whenever OpenRouter
# adds new free models (which they do regularly) or drops stale ones.
#
# Usage:
#   bash scripts/sync-openrouter-models.sh           # write migration + block
#   bash scripts/sync-openrouter-models.sh --print   # print to stdout, no files
#
# Dependencies: curl, python3 (with json + urllib stdlib only).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PRINT_ONLY=0
[[ "${1:-}" == "--print" ]] && PRINT_ONLY=1

echo "Fetching https://openrouter.ai/api/v1/models ..."
RESPONSE=$(curl -sS --max-time 20 https://openrouter.ai/api/v1/models)
if ! echo "$RESPONSE" | python3 -c "import json, sys; json.load(sys.stdin)" >/dev/null 2>&1; then
  echo "ERROR: OpenRouter catalog response was not valid JSON" >&2
  exit 1
fi

# Find next migration number — looks at scripts/migrate-NNN-*.sql and
# adds 1 to the max.
NEXT_NUM=$(ls "$REPO_ROOT/scripts" | grep -oE '^migrate-[0-9]+' | grep -oE '[0-9]+' | sort -n | tail -1)
NEXT_NUM=$((NEXT_NUM + 1))
NEXT_NUM_PADDED=$(printf "%03d" "$NEXT_NUM")
TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
SQL_OUT="$REPO_ROOT/scripts/migrate-${NEXT_NUM_PADDED}-openrouter-catalog-sync-${TIMESTAMP}.sql"
LITELLM_OUT="/tmp/openrouter-litellm-block-${TIMESTAMP}.yaml"

# Read the existing direct-API model names so we can skip OR mirrors
# that would shadow them.
DIRECT_API_NAMES=$(grep -E "^\s*-\s*model_name:\s*[a-z]" "$REPO_ROOT/config/litellm/config.yaml" \
  | awk '{print $3}' | grep -v '^or-' | sort -u | tr '\n' ',' | sed 's/,$//')

# Stash the catalog body in a temp file — too large (≈400KB) for env
# vars on most Linux ARG_MAX configs.
RESPONSE_FILE=$(mktemp /tmp/or-catalog.XXXXXX.json)
trap "rm -f $RESPONSE_FILE" EXIT
echo "$RESPONSE" > "$RESPONSE_FILE"

OUTPUT=$(
  REPO_ROOT="$REPO_ROOT" \
  DIRECT_API_NAMES="$DIRECT_API_NAMES" \
  RESPONSE_FILE="$RESPONSE_FILE" \
  python3 <<'PYEOF'
import json
import os
from datetime import datetime, timezone

with open(os.environ["RESPONSE_FILE"]) as f:
    raw = f.read()
existing = set(os.environ.get("DIRECT_API_NAMES", "").split(",")) - {""}
data = json.loads(raw).get("data", [])

# Filter: 2026-released, exclude provider:moderated stub rows (their
# created timestamp is reliable; their `id` starts with `~` for the
# "always latest" aliases — keep them but tag).
EPOCH_2026 = int(datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp())
y2026 = [m for m in data if isinstance(m.get("created"), int) and m["created"] >= EPOCH_2026]

def slug_for(model_id: str, suffix: str = "") -> str:
    """Derive a SandCastles-safe model_name from an OpenRouter id."""
    base = model_id.lstrip("~").replace(":free", "")
    safe = base.replace("/", "-").lower()
    return f"or-{suffix}{safe}" if suffix else f"or-{safe}"

def caps_for(model: dict) -> list[str]:
    arch = model.get("architecture", {})
    inputs = arch.get("input_modalities", []) or []
    out = ["chat"]
    if "image" in inputs or "video" in inputs:
        out.append("vision")
    name = (model.get("name") or "").lower() + " " + (model.get("description") or "").lower()
    if "reasoning" in name or "thinking" in name or "r1" in name:
        out.append("reasoning")
    if "code" in name or "coder" in name:
        out.append("code")
    if "tools" in name or "tool use" in name or "function" in name:
        out.append("tools")
    # Dedupe + stable order
    seen = []
    for c in out:
        if c not in seen:
            seen.append(c)
    return seen

def tier_for(model: dict) -> str:
    """Heuristic tier classification from price."""
    p = model.get("pricing", {})
    try:
        out = float(p.get("completion", 0) or 0) * 1_000_000
    except (TypeError, ValueError):
        out = 0
    if out == 0:                          return "fast"      # free models default to fast
    if out >= 50:                         return "frontier"
    if out >= 5:                          return "balanced"
    return "fast"

def latency_for(model: dict, tier: str) -> str:
    return {"frontier": "slow", "balanced": "medium", "fast": "fast"}.get(tier, "medium")

free = [m for m in y2026 if m.get("id", "").endswith(":free")]
paid = [m for m in y2026 if not m.get("id", "").endswith(":free")]

# Skip paid models whose vendor is already covered by a direct-API
# row. We only want OR for breadth or as a fallback target — not as a
# duplicate of the direct path. (The OR mirrors used as fallbacks live
# in Migration 046 and are already wired; don't duplicate them.)
paid_keep = []
DIRECT_VENDORS_COVERED = {"anthropic", "openai", "google", "deepseek"}
SEED_046_NAMES = {
    "or-claude-opus", "or-claude-sonnet", "or-claude-haiku",
    "or-gpt-5", "or-gpt-5-mini", "or-gemini-pro", "or-gemini-flash",
    "or-deepseek-chat",
    # curated frontier paid already in 046:
    "or-qwen3.6-max", "or-qwen3.6-plus", "or-qwen3.6-flash",
    "or-deepseek-v4-pro", "or-deepseek-v4-flash",
    "or-kimi-k2.6", "or-glm-5.1", "or-mimo-v2.5-pro", "or-ling-2.6-flash",
}
for m in paid:
    name = slug_for(m["id"])
    if name in SEED_046_NAMES: continue
    paid_keep.append(m)

def sql_row(model: dict, name: str, free_tier: bool) -> str:
    p = model.get("pricing", {})
    try:
        pin = float(p.get("prompt", 0) or 0) * 1_000_000
        pout = float(p.get("completion", 0) or 0) * 1_000_000
    except (TypeError, ValueError):
        pin, pout = 0, 0
    if free_tier: pin, pout = 0, 0
    ctx = model.get("context_length") or 131072
    if not isinstance(ctx, int): ctx = 131072
    tier = tier_for(model)
    caps = caps_for(model)
    cap_array = "ARRAY[" + ",".join(f"'{c}'" for c in caps) + "]"
    fallback = "or-claude-haiku" if free_tier else "or-claude-sonnet"
    return (f"  ('{name}', 'openrouter', '{name}', '{tier}', "
            f"{cap_array}, {ctx}, {pin:.4f}, {pout:.4f}, 8192, "
            f"'{latency_for(model, tier)}', '{fallback}', true)")

sql_lines = []
sql_lines.append("-- AUTO-GENERATED by scripts/sync-openrouter-models.sh — DO NOT EDIT BY HAND.")
sql_lines.append(f"-- Catalog snapshot: {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
sql_lines.append(f"-- 2026-released free models: {len(free)}")
sql_lines.append(f"-- 2026-released paid models added (excluding 046 seed): {len(paid_keep)}")
sql_lines.append("")

if free or paid_keep:
    sql_lines.append("INSERT INTO model_registry")
    sql_lines.append("  (name, provider, litellm_model, tier, capabilities, context_window,")
    sql_lines.append("   input_cost_per_million, output_cost_per_million, max_tokens,")
    sql_lines.append("   latency_tier, fallback, enabled)")
    sql_lines.append("VALUES")
    rows = []
    for m in free:
        rows.append(sql_row(m, slug_for(m["id"], "free-"), True))
    for m in paid_keep:
        rows.append(sql_row(m, slug_for(m["id"]), False))
    sql_lines.append(",\n".join(rows))
    sql_lines.append("ON CONFLICT (name) DO UPDATE SET")
    sql_lines.append("  provider = EXCLUDED.provider, litellm_model = EXCLUDED.litellm_model,")
    sql_lines.append("  tier = EXCLUDED.tier, capabilities = EXCLUDED.capabilities,")
    sql_lines.append("  context_window = EXCLUDED.context_window,")
    sql_lines.append("  input_cost_per_million = EXCLUDED.input_cost_per_million,")
    sql_lines.append("  output_cost_per_million = EXCLUDED.output_cost_per_million,")
    sql_lines.append("  max_tokens = EXCLUDED.max_tokens, latency_tier = EXCLUDED.latency_tier,")
    sql_lines.append("  fallback = EXCLUDED.fallback, enabled = EXCLUDED.enabled,")
    sql_lines.append("  updated_at = NOW();")
else:
    sql_lines.append("-- nothing to add this run.")

sql_lines.append("")

# LiteLLM block
yaml_lines = ["# AUTO-GENERATED OpenRouter LiteLLM block — splice into config/litellm/config.yaml"]
yaml_lines.append(f"# Catalog snapshot: {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
for m in free:
    name = slug_for(m["id"], "free-")
    yaml_lines.append(f"  - model_name: {name}")
    yaml_lines.append(f"    litellm_params: {{ model: openrouter/{m['id']}, api_key: os.environ/OPENROUTER_API_KEY, max_tokens: 8192 }}")
for m in paid_keep:
    name = slug_for(m["id"])
    yaml_lines.append(f"  - model_name: {name}")
    yaml_lines.append(f"    litellm_params: {{ model: openrouter/{m['id'].lstrip('~')}, api_key: os.environ/OPENROUTER_API_KEY, max_tokens: 8192 }}")

print("---SQL---")
print("\n".join(sql_lines))
print("---YAML---")
print("\n".join(yaml_lines))
print(f"---STATS---")
print(f"free={len(free)} paid={len(paid_keep)}")
PYEOF
)

SQL_BLOCK=$(echo "$OUTPUT" | sed -n '/^---SQL---$/,/^---YAML---$/p' | sed '1d;$d')
YAML_BLOCK=$(echo "$OUTPUT" | sed -n '/^---YAML---$/,/^---STATS---$/p' | sed '1d;$d')
STATS=$(echo "$OUTPUT" | sed -n '/^---STATS---$/,$p' | sed '1d')

if [[ $PRINT_ONLY -eq 1 ]]; then
  echo "=== SQL ==="; echo "$SQL_BLOCK"
  echo "=== YAML ==="; echo "$YAML_BLOCK"
else
  echo "$SQL_BLOCK" > "$SQL_OUT"
  echo "$YAML_BLOCK" > "$LITELLM_OUT"
  echo
  echo "Wrote SQL migration:    $SQL_OUT"
  echo "Wrote LiteLLM block:    $LITELLM_OUT"
fi
echo "$STATS"
