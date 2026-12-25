import { Router } from "express";
import { runBackup, listBackups } from "../lib/backup.js";

const router = Router();

// POST /v1/admin/backup - trigger manual backup
router.post("/v1/admin/backup", async (_req, res) => {
  try {
    const result = await runBackup();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/admin/backups - list available backups
router.get("/v1/admin/backups", async (_req, res) => {
  try {
    const backups = await listBackups();
    res.json({ backups });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
