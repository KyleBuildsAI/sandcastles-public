import { Router } from "express";
import { getCachedCert } from "../lib/cert-cache.js";

const router = Router();

// GET /v1/cert - public endpoint that serves the Caddy self-signed cert as a
// downloadable PEM. Mounted BEFORE authMiddleware in index.ts so the user can
// fetch it before logging in (the whole point is to fix the cert-trust flow
// that gates the rest of the app).
router.get("/v1/cert", async (_req, res) => {
  const pem = await getCachedCert();
  if (!pem) {
    res.status(500).json({ error: "cert unavailable" });
    return;
  }
  res.setHeader("Content-Type", "application/x-x509-ca-cert");
  res.setHeader("Content-Disposition", 'attachment; filename="sandcastles.crt"');
  res.send(pem);
});

export default router;
