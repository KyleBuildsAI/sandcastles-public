import type { PoolClient } from "pg";
import type { WidgetManifest } from "../../types/index.js";

/**
 * Register (or refresh) a widget's invocation tool. Upserts a `tools` row with
 * handler 'widget:<slug>' and copies manifest.inputs into tools.config, then
 * grants it to every assistant that lacks the grant. This is the migrate-074
 * seeding idiom executed at runtime, because widget slugs are not known at
 * migration-author time. Runs inside the caller's transaction. Shared by
 * routes/widgets.ts (CRUD) and lib/widgets/synthesizer.ts (approve) so the
 * seeded tool is identical on both paths.
 */
export async function seedWidgetTool(
  client: PoolClient,
  slug: string,
  name: string,
  description: string | null,
  manifest: WidgetManifest
): Promise<void> {
  const toolName = `widget_${slug}`;
  await client.query(
    `INSERT INTO tools (name, description, handler, config, enabled)
     VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (name) DO UPDATE SET
       description = EXCLUDED.description,
       handler     = EXCLUDED.handler,
       config      = EXCLUDED.config,
       enabled     = true`,
    [toolName, description ?? `Widget: ${name}`, `widget:${slug}`, JSON.stringify({ inputs: manifest.inputs })]
  );
  await client.query(
    `INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
     SELECT a.id, t.id, true FROM assistants a CROSS JOIN tools t
      WHERE t.name = $1
        AND NOT EXISTS (
          SELECT 1 FROM tool_permissions tp
           WHERE tp.assistant_id = a.id AND tp.tool_id = t.id
        )`,
    [toolName]
  );
}
