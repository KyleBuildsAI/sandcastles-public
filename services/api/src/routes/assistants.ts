import { Router } from "express";
import pool, { query } from "../lib/db.js";
import type { AssistantListItem, Assistant } from "../types/index.js";
import { UUID_REGEX, SLUG_REGEX, MODEL_TIERS } from "../lib/validation.js";
const VALID_TIERS: string[] = [...MODEL_TIERS];

const router = Router();


interface AssistantInput {
  name?: string;
  slug?: string;
  description?: string;
  system_prompt?: string;
  model?: string;
  temperature?: number;
  max_tokens?: number;
  routing_tier?: string;
  is_default?: boolean;
}

function validateAssistantInput(body: AssistantInput, isUpdate: boolean): string | null {
  if (!isUpdate) {
    if (!body.name || !body.slug || !body.description || !body.system_prompt || !body.model || !body.routing_tier) {
      return "name, slug, description, system_prompt, model, routing_tier are required";
    }
  }

  if (body.name !== undefined) {
    if (typeof body.name !== "string" || body.name.length < 1 || body.name.length > 100) {
      return "name must be 1-100 characters";
    }
  }

  if (body.slug !== undefined) {
    if (typeof body.slug !== "string" || !SLUG_REGEX.test(body.slug)) {
      return "slug must be 2-40 chars, lowercase letters/digits/hyphens, starting with a letter";
    }
  }

  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length < 1 || body.description.length > 500) {
      return "description must be 1-500 characters";
    }
  }

  if (body.system_prompt !== undefined) {
    if (typeof body.system_prompt !== "string" || body.system_prompt.length < 1 || body.system_prompt.length > 50000) {
      return "system_prompt must be 1-50000 characters";
    }
  }

  if (body.temperature !== undefined) {
    if (typeof body.temperature !== "number" || body.temperature < 0 || body.temperature > 2) {
      return "temperature must be a number between 0.0 and 2.0";
    }
  }

  if (body.max_tokens !== undefined) {
    if (typeof body.max_tokens !== "number" || body.max_tokens < 100 || body.max_tokens > 200000) {
      return "max_tokens must be between 100 and 200000";
    }
  }

  if (body.routing_tier !== undefined) {
    if (typeof body.routing_tier !== "string" || !VALID_TIERS.includes(body.routing_tier)) {
      return `routing_tier must be one of: ${VALID_TIERS.join(", ")}`;
    }
  }

  return null;
}

async function modelExists(model: string): Promise<boolean> {
  const result = await query<{ exists: boolean }>(
    "SELECT EXISTS(SELECT 1 FROM model_registry WHERE name = $1) as exists",
    [model]
  );
  return result.rows[0]?.exists ?? false;
}

async function resolveAssistant(idOrSlug: string): Promise<Assistant | null> {
  const isUuid = UUID_REGEX.test(idOrSlug);
  const result = await query<Assistant>(
    isUuid ? "SELECT * FROM assistants WHERE id = $1" : "SELECT * FROM assistants WHERE slug = $1",
    [idOrSlug]
  );
  return result.rows[0] ?? null;
}

// GET /v1/assistants - list, optionally include disabled
router.get("/v1/assistants", async (req, res) => {
  try {
    const includeDisabled = req.query.include_disabled === "true";
    const result = await query<AssistantListItem>(
      `SELECT id, name, slug, description, model, is_default, favorite, enabled, routing_tier, avatar_url
       FROM assistants
       WHERE ($1::boolean OR enabled = true)
       ORDER BY favorite DESC, is_default DESC, name`,
      [includeDisabled]
    );
    res.json({ assistants: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/assistants/:idOrSlug - full detail
router.get("/v1/assistants/:idOrSlug", async (req, res) => {
  try {
    const assistant = await resolveAssistant(req.params.idOrSlug);
    if (!assistant) {
      res.status(404).json({ error: "assistant not found" });
      return;
    }
    res.json(assistant);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/assistants - create
router.post("/v1/assistants", async (req, res) => {
  try {
    const body = req.body as AssistantInput;

    const validationError = validateAssistantInput(body, false);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    if (!(await modelExists(body.model!))) {
      res.status(400).json({ error: `Model '${body.model}' does not exist in model_registry` });
      return;
    }

    // Check duplicate slug or name
    const existing = await query<{ slug: string; name: string; enabled: boolean }>(
      "SELECT slug, name, enabled FROM assistants WHERE slug = $1 OR name = $2",
      [body.slug, body.name]
    );

    const isDefault = body.is_default === true;

    if (existing.rows.length > 0) {
      const match = existing.rows[0];
      // If the slug conflict is against a disabled row, treat this POST as
      // an "undelete" - UPDATE the existing row with the new body and
      // re-enable it. This avoids the 409 that confused the Playwright suite
      // and real users who soft-delete and then recreate with the same slug.
      if (match.slug === body.slug && !match.enabled) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          if (isDefault) {
            await client.query("UPDATE assistants SET is_default = false WHERE is_default = true");
          }
          const updateResult = await client.query<Assistant>(
            `UPDATE assistants SET
               name = $1, description = $2, system_prompt = $3, model = $4,
               temperature = $5, max_tokens = $6, routing_tier = $7,
               is_default = $8, enabled = true, updated_at = NOW()
             WHERE slug = $9
             RETURNING *`,
            [body.name, body.description, body.system_prompt, body.model,
             body.temperature ?? 0.7, body.max_tokens ?? 8192, body.routing_tier,
             isDefault, body.slug]
          );
          await client.query("COMMIT");
          res.json(updateResult.rows[0]);
          return;
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      }
      // Real conflict - the slug or name matches an enabled row
      const conflict = match.slug === body.slug ? "slug" : "name";
      res.status(409).json({ error: `Assistant with this ${conflict} already exists` });
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      if (isDefault) {
        await client.query("UPDATE assistants SET is_default = false WHERE is_default = true");
      }

      const insertResult = await client.query<Assistant>(
        `INSERT INTO assistants (name, slug, description, system_prompt, model, temperature, max_tokens, routing_tier, is_default, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
         RETURNING *`,
        [
          body.name,
          body.slug,
          body.description,
          body.system_prompt,
          body.model,
          body.temperature ?? 0.7,
          body.max_tokens ?? 8192,
          body.routing_tier,
          isDefault,
        ]
      );

      await client.query("COMMIT");
      res.status(201).json(insertResult.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/assistants/:idOrSlug - update
router.put("/v1/assistants/:idOrSlug", async (req, res) => {
  try {
    const body = req.body as AssistantInput;
    const existing = await resolveAssistant(req.params.idOrSlug);
    if (!existing) {
      res.status(404).json({ error: "assistant not found" });
      return;
    }

    // Reject slug changes
    if ("slug" in (req.body as object) && body.slug !== undefined && body.slug !== existing.slug) {
      res.status(400).json({ error: "slug cannot be changed after creation" });
      return;
    }

    const validationError = validateAssistantInput(body, true);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    if (body.model !== undefined && !(await modelExists(body.model))) {
      res.status(400).json({ error: `Model '${body.model}' does not exist in model_registry` });
      return;
    }

    // Refuse to un-set default
    if (body.is_default === false && existing.is_default) {
      res.status(400).json({ error: "Cannot un-set default. Set another assistant as default first." });
      return;
    }

    // Check name conflict
    if (body.name !== undefined && body.name !== existing.name) {
      const nameCheck = await query<{ id: string }>("SELECT id FROM assistants WHERE name = $1 AND id != $2", [body.name, existing.id]);
      if (nameCheck.rows.length > 0) {
        res.status(409).json({ error: "Assistant with this name already exists" });
        return;
      }
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Handle is_default switching atomically
      if (body.is_default === true && !existing.is_default) {
        await client.query("UPDATE assistants SET is_default = false WHERE is_default = true");
      }

      // Build dynamic UPDATE
      const updates: string[] = [];
      const params: unknown[] = [];
      let idx = 1;

      const editableFields: Array<keyof AssistantInput> = [
        "name", "description", "system_prompt", "model", "temperature", "max_tokens", "routing_tier", "is_default",
      ];
      for (const field of editableFields) {
        if (body[field] !== undefined) {
          updates.push(`${field} = $${idx++}`);
          params.push(body[field]);
        }
      }

      if (updates.length === 0) {
        await client.query("ROLLBACK");
        res.status(400).json({ error: "No fields to update" });
        return;
      }

      updates.push("updated_at = NOW()");
      params.push(existing.id);

      const updateResult = await client.query<Assistant>(
        `UPDATE assistants SET ${updates.join(", ")} WHERE id = $${idx} RETURNING *`,
        params
      );

      await client.query("COMMIT");
      res.json(updateResult.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/assistants/:idOrSlug - archive (soft, enabled=false) by default, or
// permanently remove the row with ?hard=true (assistant_mcp_servers cascade).
router.delete("/v1/assistants/:idOrSlug", async (req, res) => {
  try {
    const existing = await resolveAssistant(req.params.idOrSlug);
    if (!existing) {
      res.status(404).json({ error: "assistant not found" });
      return;
    }

    const hard = req.query.hard === "true";
    if (existing.is_default) {
      res.status(400).json({ error: `Cannot ${hard ? "delete" : "archive"} the default assistant. Set another assistant as default first.` });
      return;
    }

    if (hard) {
      await query("DELETE FROM assistants WHERE id = $1", [existing.id]);
      res.json({ ok: true, deleted: existing.id });
      return;
    }

    const result = await query<Assistant>(
      "UPDATE assistants SET enabled = false, updated_at = NOW() WHERE id = $1 RETURNING *",
      [existing.id]
    );

    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/assistants/:idOrSlug/favorite - toggle the favorite star.
router.post("/v1/assistants/:idOrSlug/favorite", async (req, res) => {
  try {
    const existing = await resolveAssistant(req.params.idOrSlug);
    if (!existing) {
      res.status(404).json({ error: "assistant not found" });
      return;
    }
    const result = await query<Assistant>(
      "UPDATE assistants SET favorite = NOT favorite, updated_at = NOW() WHERE id = $1 RETURNING *",
      [existing.id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/assistants/:idOrSlug/enable - re-enable
router.post("/v1/assistants/:idOrSlug/enable", async (req, res) => {
  try {
    const existing = await resolveAssistant(req.params.idOrSlug);
    if (!existing) {
      res.status(404).json({ error: "assistant not found" });
      return;
    }

    const result = await query<Assistant>(
      "UPDATE assistants SET enabled = true, updated_at = NOW() WHERE id = $1 RETURNING *",
      [existing.id]
    );

    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/avatar/models - list available image generation models
router.get("/v1/avatar/models", async (_req, res) => {
  const { AVATAR_MODELS } = await import("../lib/avatar-gen.js");
  res.json({
    models: AVATAR_MODELS,
    available: {
      openai: !!process.env.OPENAI_API_KEY,
      google: !!process.env.GOOGLE_API_KEY,
    },
  });
});

// POST /v1/assistants/:idOrSlug/avatar/generate - generate avatar via OpenAI/Gemini
router.post("/v1/assistants/:idOrSlug/avatar/generate", async (req, res) => {
  const param = req.params.idOrSlug;
  const { prompt, model } = req.body as { prompt?: string; model?: string };

  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const aResult = await query<{ id: string; slug: string; name: string; description: string | null; avatar_prompt: string | null }>(
      `SELECT id, slug, name, description, avatar_prompt FROM assistants WHERE ${col} = $1`, [param]
    );
    if (aResult.rows.length === 0) { res.status(404).json({ error: "Assistant not found" }); return; }
    const assistant = aResult.rows[0];

    // Priority: explicit new prompt > saved prompt (regenerate) > default from name+description
    const finalPrompt = prompt?.trim() || assistant.avatar_prompt?.trim() || `AI assistant named "${assistant.name}". ${assistant.description ?? ""}`;

    const { generateAvatar } = await import("../lib/avatar-gen.js");
    const result = await generateAvatar(assistant.slug, finalPrompt, (model as Parameters<typeof generateAvatar>[2]) ?? "fast");

    // Bust cache by appending a version query param
    const versionedUrl = `${result.url}?v=${Date.now()}`;
    await query(
      "UPDATE assistants SET avatar_url = $1, avatar_prompt = $2, updated_at = NOW() WHERE id = $3",
      [versionedUrl, finalPrompt, assistant.id]
    );

    res.json({ avatar_url: versionedUrl, provider: result.provider });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/assistants/:idOrSlug/avatar - clear avatar
router.delete("/v1/assistants/:idOrSlug/avatar", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query(
      `UPDATE assistants SET avatar_url = NULL, avatar_prompt = NULL, updated_at = NOW() WHERE ${col} = $1 RETURNING id`,
      [param]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Assistant not found" }); return; }
    res.json({ cleared: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/assistants/:idOrSlug/mcps - list MCP servers assigned to an assistant
router.get("/v1/assistants/:idOrSlug/mcps", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const aResult = await query<{ id: string }>(
      `SELECT id FROM assistants WHERE ${col} = $1`, [param]
    );
    if (aResult.rows.length === 0) { res.status(404).json({ error: "Assistant not found" }); return; }
    const assistantId = aResult.rows[0].id;

    const mcps = await query(
      `SELECT m.id, m.name, m.description, m.category, m.enabled
       FROM mcp_servers m
       INNER JOIN assistant_mcp_servers am ON am.mcp_server_id = m.id
       WHERE am.assistant_id = $1
       ORDER BY m.category, m.name`,
      [assistantId]
    );
    res.json({ mcps: mcps.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/assistants/:idOrSlug/mcps - set the full list of MCP server IDs for an assistant
router.put("/v1/assistants/:idOrSlug/mcps", async (req, res) => {
  const param = req.params.idOrSlug;
  const { mcp_ids } = req.body as { mcp_ids?: string[] };
  if (!Array.isArray(mcp_ids)) { res.status(400).json({ error: "mcp_ids must be an array of UUIDs" }); return; }
  for (const id of mcp_ids) {
    if (!UUID_REGEX.test(id)) { res.status(400).json({ error: `Invalid UUID: ${id}` }); return; }
  }
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const aResult = await query<{ id: string }>(
      `SELECT id FROM assistants WHERE ${col} = $1`, [param]
    );
    if (aResult.rows.length === 0) { res.status(404).json({ error: "Assistant not found" }); return; }
    const assistantId = aResult.rows[0].id;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM assistant_mcp_servers WHERE assistant_id = $1", [assistantId]);
      for (const mcpId of mcp_ids) {
        await client.query(
          "INSERT INTO assistant_mcp_servers (assistant_id, mcp_server_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [assistantId, mcpId]
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    // Return updated list
    const mcps = await query(
      `SELECT m.id, m.name, m.description, m.category, m.enabled
       FROM mcp_servers m
       INNER JOIN assistant_mcp_servers am ON am.mcp_server_id = m.id
       WHERE am.assistant_id = $1
       ORDER BY m.category, m.name`,
      [assistantId]
    );
    res.json({ mcps: mcps.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
