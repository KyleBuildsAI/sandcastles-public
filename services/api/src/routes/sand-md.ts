import { Router } from "express";
import { readSandMd, writeSandMd, ensureSandMd, DEFAULT_SAND_MD } from "../lib/prompt/sand-md.js";

const router = Router();

// GET /v1/sand-md - the system's soul file (created with the default if absent).
router.get("/v1/sand-md", async (_req, res) => {
  try {
    await ensureSandMd();
    res.json({ content: await readSandMd(), default_content: DEFAULT_SAND_MD });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/sand-md - update the soul; applies to every new conversation prompt.
router.put("/v1/sand-md", async (req, res) => {
  const { content } = (req.body ?? {}) as { content?: string };
  if (typeof content !== "string") { res.status(400).json({ error: "content (string) is required" }); return; }
  try {
    await writeSandMd(content);
    res.json({ content: await readSandMd() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
