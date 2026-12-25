import { Router } from "express";
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { query } from "../lib/db.js";

const router = Router();
const AVATAR_DIR = "/workspace/avatars";
function ensureDir(): void { if (!existsSync(AVATAR_DIR)) mkdirSync(AVATAR_DIR, { recursive: true }); }

// GET /v1/profile - single-user profile
router.get("/v1/profile", async (_req, res) => {
  try {
    const result = await query<{
      username: string;
      avatar_url: string | null;
      avatar_prompt: string | null;
      email: string | null;
      context_inject_datetime: boolean;
      context_inject_location: boolean;
      context_verbosity: string;
    }>(
      `SELECT username, avatar_url, avatar_prompt, email,
              context_inject_datetime, context_inject_location, context_verbosity
         FROM user_profile WHERE id = 1`
    );
    res.json(result.rows[0] ?? {
      username: "User", avatar_url: null, avatar_prompt: null, email: null,
      context_inject_datetime: true, context_inject_location: false, context_verbosity: "minimal",
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/profile - update username and/or context toggles
router.put("/v1/profile", async (req, res) => {
  const body = req.body as {
    username?: string;
    email?: string | null;
    context_inject_datetime?: boolean;
    context_inject_location?: boolean;
    context_verbosity?: string;
  };

  if (body.username !== undefined) {
    if (typeof body.username !== "string" || body.username.trim().length === 0 || body.username.length > 64) {
      res.status(400).json({ error: "username must be 1-64 characters" });
      return;
    }
  }
  if (body.email !== undefined && body.email !== null && body.email !== "") {
    if (typeof body.email !== "string" || body.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())) {
      res.status(400).json({ error: "email must be a valid address" });
      return;
    }
  }
  if (body.context_verbosity !== undefined && body.context_verbosity !== "minimal" && body.context_verbosity !== "detailed") {
    res.status(400).json({ error: "context_verbosity must be 'minimal' or 'detailed'" });
    return;
  }

  const sets: string[] = [];
  const args: unknown[] = [];
  if (body.username !== undefined)                sets.push(`username = $${sets.length + 1}`),                args.push(body.username.trim());
  if (body.email !== undefined)                   sets.push(`email = $${sets.length + 1}`),                   args.push(body.email && body.email.trim() !== "" ? body.email.trim() : null);
  if (typeof body.context_inject_datetime === "boolean") sets.push(`context_inject_datetime = $${sets.length + 1}`), args.push(body.context_inject_datetime);
  if (typeof body.context_inject_location === "boolean") sets.push(`context_inject_location = $${sets.length + 1}`), args.push(body.context_inject_location);
  if (body.context_verbosity !== undefined)        sets.push(`context_verbosity = $${sets.length + 1}`),       args.push(body.context_verbosity);

  if (sets.length === 0) {
    res.status(400).json({ error: "no editable fields provided" });
    return;
  }
  sets.push("updated_at = NOW()");

  try {
    const result = await query<{
      username: string; avatar_url: string | null; email: string | null;
      context_inject_datetime: boolean; context_inject_location: boolean; context_verbosity: string;
    }>(
      `UPDATE user_profile SET ${sets.join(", ")}
        WHERE id = 1
       RETURNING username, avatar_url, email, context_inject_datetime, context_inject_location, context_verbosity`,
      args,
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/profile/location - single-row user_location
router.get("/v1/profile/location", async (_req, res) => {
  try {
    const r = await query<{
      label: string | null; city: string | null; region: string | null; country: string | null;
      latitude: string | null; longitude: string | null; timezone: string; updated_at: Date;
    }>(
      "SELECT label, city, region, country, latitude, longitude, timezone, updated_at FROM user_location WHERE id = 1"
    );
    const row = r.rows[0];
    if (!row) {
      res.json({ configured: false, timezone: "America/Los_Angeles" });
      return;
    }
    res.json({
      configured: !!(row.city || row.country),
      label: row.label,
      city: row.city,
      region: row.region,
      country: row.country,
      latitude: row.latitude !== null ? parseFloat(row.latitude) : null,
      longitude: row.longitude !== null ? parseFloat(row.longitude) : null,
      timezone: row.timezone,
      updated_at: row.updated_at,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/profile/location - upsert the single-row location
router.put("/v1/profile/location", async (req, res) => {
  const body = req.body as {
    label?: string | null; city?: string | null; region?: string | null; country?: string | null;
    latitude?: number | null; longitude?: number | null; timezone?: string;
  };

  if (body.timezone !== undefined) {
    try { new Intl.DateTimeFormat("en-US", { timeZone: body.timezone }); }
    catch { res.status(400).json({ error: "timezone must be a valid IANA name" }); return; }
  }
  if (body.latitude !== undefined && body.latitude !== null && (body.latitude < -90 || body.latitude > 90)) {
    res.status(400).json({ error: "latitude must be in [-90, 90]" }); return;
  }
  if (body.longitude !== undefined && body.longitude !== null && (body.longitude < -180 || body.longitude > 180)) {
    res.status(400).json({ error: "longitude must be in [-180, 180]" }); return;
  }
  for (const f of ["label", "city", "region", "country"] as const) {
    const v = body[f];
    if (v !== undefined && v !== null && (typeof v !== "string" || v.length > 128)) {
      res.status(400).json({ error: `${f} must be a string up to 128 chars` });
      return;
    }
  }

  const sets: string[] = [];
  const args: unknown[] = [];
  const include = (col: string, val: unknown) => { sets.push(`${col} = $${sets.length + 1}`); args.push(val); };
  if (body.label     !== undefined) include("label",     body.label);
  if (body.city      !== undefined) include("city",      body.city);
  if (body.region    !== undefined) include("region",    body.region);
  if (body.country   !== undefined) include("country",   body.country);
  if (body.latitude  !== undefined) include("latitude",  body.latitude);
  if (body.longitude !== undefined) include("longitude", body.longitude);
  if (body.timezone  !== undefined) include("timezone",  body.timezone);

  if (sets.length === 0) { res.status(400).json({ error: "no fields provided" }); return; }
  sets.push("updated_at = NOW()");

  try {
    // Upsert via the seeded row (migration 078 inserts id=1 by default).
    const r = await query<{
      label: string | null; city: string | null; region: string | null; country: string | null;
      latitude: string | null; longitude: string | null; timezone: string; updated_at: Date;
    }>(
      `UPDATE user_location SET ${sets.join(", ")}
        WHERE id = 1
       RETURNING label, city, region, country, latitude, longitude, timezone, updated_at`,
      args,
    );
    const row = r.rows[0];
    res.json({
      configured: !!(row.city || row.country),
      label: row.label,
      city: row.city,
      region: row.region,
      country: row.country,
      latitude: row.latitude !== null ? parseFloat(row.latitude) : null,
      longitude: row.longitude !== null ? parseFloat(row.longitude) : null,
      timezone: row.timezone,
      updated_at: row.updated_at,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/profile/location/reverse-geocode - best-effort lat/lon → city/region/country
// using OpenStreetMap Nominatim. No API key, public usage policy applies
// (we send a User-Agent identifying SandCastles). Result is server-decoded
// to keep the user's lat/lon out of any third-party analytics path the
// browser would touch. Returned as an object only - the dashboard chooses
// whether to fill the fields.
router.post("/v1/profile/location/reverse-geocode", async (req, res) => {
  const { latitude, longitude } = req.body as { latitude?: number; longitude?: number };
  if (typeof latitude !== "number" || latitude < -90 || latitude > 90) {
    res.status(400).json({ error: "latitude must be a number in [-90, 90]" });
    return;
  }
  if (typeof longitude !== "number" || longitude < -180 || longitude > 180) {
    res.status(400).json({ error: "longitude must be a number in [-180, 180]" });
    return;
  }
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=10&addressdetails=1`;
    const response = await fetch(url, {
      headers: {
        "User-Agent": "SandCastles/1.6 (https://github.com/KyleBuildsAI/sandcastles-public)",
        "Accept-Language": "en",
      },
    });
    if (!response.ok) {
      res.status(502).json({ error: `Nominatim returned ${response.status}` });
      return;
    }
    const json = await response.json() as {
      address?: { city?: string; town?: string; village?: string; state?: string; country?: string; country_code?: string };
    };
    const addr = json.address ?? {};
    res.json({
      city: addr.city ?? addr.town ?? addr.village ?? null,
      region: addr.state ?? null,
      country: addr.country ?? null,
      country_code: addr.country_code ?? null,
    });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/profile/avatar/generate - generate via Fast/Gemini/ChatGPT
router.post("/v1/profile/avatar/generate", async (req, res) => {
  const { prompt, model } = req.body as { prompt?: string; model?: string };
  try {
    const profile = await query<{ username: string; avatar_prompt: string | null }>(
      "SELECT username, avatar_prompt FROM user_profile WHERE id = 1"
    );
    const username = profile.rows[0]?.username ?? "User";
    const savedPrompt = profile.rows[0]?.avatar_prompt;

    // Priority: explicit new prompt > saved prompt (regenerate) > default
    const finalPrompt = prompt?.trim() || savedPrompt?.trim() || `Profile avatar for a user named "${username}"`;

    const { generateAvatar } = await import("../lib/avatar-gen.js");
    const result = await generateAvatar("user-profile", finalPrompt, (model as Parameters<typeof generateAvatar>[2]) ?? "fast");
    const versionedUrl = `${result.url}?v=${Date.now()}`;
    await query(
      "UPDATE user_profile SET avatar_url = $1, avatar_prompt = $2, updated_at = NOW() WHERE id = 1",
      [versionedUrl, finalPrompt]
    );
    res.json({ avatar_url: versionedUrl, provider: result.provider });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/profile/avatar/upload - base64 image upload
router.post("/v1/profile/avatar/upload", async (req, res) => {
  const { image_base64, mime_type } = req.body as { image_base64?: string; mime_type?: string };
  if (!image_base64 || typeof image_base64 !== "string") {
    res.status(400).json({ error: "image_base64 is required" });
    return;
  }
  if (image_base64.length > 10 * 1024 * 1024) {
    res.status(413).json({ error: "image too large (max ~7MB decoded)" });
    return;
  }
  const validMimes = ["image/png", "image/jpeg", "image/webp", "image/gif"];
  const mime = mime_type && validMimes.includes(mime_type) ? mime_type : "image/png";
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "png";

  try {
    ensureDir();
    // Strip data URI prefix if present
    const base64 = image_base64.includes(",") ? image_base64.split(",")[1] : image_base64;
    const filePath = `${AVATAR_DIR}/user-profile.${ext}`;
    writeFileSync(filePath, Buffer.from(base64, "base64"));

    const versionedUrl = `/avatars/user-profile.${ext}?v=${Date.now()}`;
    await query("UPDATE user_profile SET avatar_url = $1, updated_at = NOW() WHERE id = 1", [versionedUrl]);
    res.json({ avatar_url: versionedUrl });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/profile/avatar - clear avatar
router.delete("/v1/profile/avatar", async (_req, res) => {
  try {
    await query("UPDATE user_profile SET avatar_url = NULL, updated_at = NOW() WHERE id = 1");
    res.json({ cleared: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
