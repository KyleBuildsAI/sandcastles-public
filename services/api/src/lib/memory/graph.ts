import { query } from "../db.js";

export async function getRelatedFacts(
  factId: string,
  depth = 2
): Promise<Array<{ id: string; subject: string; predicate: string; object: string; depth: number; relationship: string }>> {
  const maxDepth = Math.min(depth, 5);

  const result = await query<{
    id: string; subject: string; predicate: string; object: string; depth: number; relationship: string;
  }>(`
    WITH RECURSIVE related AS (
      SELECT f.id, f.subject, f.predicate, f.object, 0 as depth, 'origin'::text as relationship
      FROM facts f WHERE f.id = $1 AND f.valid_to IS NULL

      UNION ALL

      SELECT f2.id, f2.subject, f2.predicate, f2.object, r.depth + 1, fr.relationship_type
      FROM related r
      JOIN fact_relationships fr ON (fr.fact_id_a = r.id OR fr.fact_id_b = r.id)
      JOIN facts f2 ON f2.id = CASE WHEN fr.fact_id_a = r.id THEN fr.fact_id_b ELSE fr.fact_id_a END
      WHERE f2.valid_to IS NULL AND r.depth < $2 AND f2.id != $1
    )
    SELECT DISTINCT ON (id) id, subject, predicate, object, depth, relationship
    FROM related
    WHERE depth > 0
    ORDER BY id, depth
  `, [factId, maxDepth]);

  return result.rows;
}

export async function getFactGraph(projectId?: string): Promise<{
  nodes: Array<{ id: string; label: string; type: string }>;
  edges: Array<{ from: string; to: string; label: string }>;
}> {
  // Get all current facts
  const factsResult = await query<{ id: string; subject: string; predicate: string; object: string }>(
    `SELECT id, subject, predicate, object FROM facts
     WHERE valid_to IS NULL ${projectId ? "AND (project_id IS NULL OR project_id = $1)" : ""}
     ORDER BY created_at DESC LIMIT 200`,
    projectId ? [projectId] : []
  );

  // Get relationships
  const relsResult = await query<{ fact_id_a: string; relationship_type: string; fact_id_b: string }>(
    `SELECT fr.fact_id_a, fr.relationship_type, fr.fact_id_b
     FROM fact_relationships fr
     JOIN facts fa ON fr.fact_id_a = fa.id AND fa.valid_to IS NULL
     JOIN facts fb ON fr.fact_id_b = fb.id AND fb.valid_to IS NULL
     LIMIT 500`
  );

  // Build nodes from unique subjects/objects
  const nodeMap = new Map<string, { id: string; label: string; type: string }>();
  for (const f of factsResult.rows) {
    if (!nodeMap.has(f.subject)) {
      nodeMap.set(f.subject, { id: f.subject, label: f.subject, type: "entity" });
    }
    if (!nodeMap.has(f.object)) {
      nodeMap.set(f.object, { id: f.object, label: f.object, type: "entity" });
    }
  }

  // Build edges from predicates
  const edges: Array<{ from: string; to: string; label: string }> = [];
  for (const f of factsResult.rows) {
    edges.push({ from: f.subject, to: f.object, label: f.predicate });
  }

  // Add relationship edges between facts (using subject as node key)
  for (const r of relsResult.rows) {
    const factA = factsResult.rows.find((f) => f.id === r.fact_id_a);
    const factB = factsResult.rows.find((f) => f.id === r.fact_id_b);
    if (factA && factB) {
      edges.push({ from: factA.object, to: factB.object, label: r.relationship_type });
    }
  }

  return { nodes: Array.from(nodeMap.values()), edges };
}
