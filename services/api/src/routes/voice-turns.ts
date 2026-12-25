import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { config } from "../lib/config/env.js";
import { validateBody } from "../lib/validate.js";
import { logEvent } from "../lib/observability/logger.js";
import { answerVoiceTurn, warmVoiceTurn } from "../lib/voice/text-orchestrator.js";
import { confirmVoiceTurn } from "../lib/voice/execute-decision.js";
import { ConfirmationError } from "../lib/voice/confirmations.js";
import { operatorStatus, operatorShot, operatorLiveTicket } from "../lib/voice/operator.js";
import { googleConnectStatus, issueConnectLink, disconnectGoogle, useConnectOrigin, GoogleConnectError } from "../lib/security/google-connect.js";
import { VoiceConfirmRequest, type VoiceConfirmInput, VoiceTurnRequest, type VoiceTurnInput, type VoiceTurnResponse } from "../contracts/voice-turns.js";

interface VoiceTurnDependencies {
  getToken: () => string | undefined;
  turn: (body: VoiceTurnInput) => Promise<VoiceTurnResponse>;
  confirm?: (body: VoiceConfirmInput) => Promise<VoiceTurnResponse>;
  warm?: () => Promise<boolean>;
}

export function voiceBearerAuth(getToken: () => string | undefined = () => config.SANDY_VOICE_TOKEN): RequestHandler {
  return (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const expected = getToken();
    if (!expected) {
      res.status(503).json({ error: "Voice API is not configured" });
      return;
    }
    const header = req.headers.authorization;
    const supplied = typeof header === "string" && header.startsWith("Bearer ")
      ? header.slice(7) : "";
    const digest = (value: string) => createHash("sha256").update(value).digest();
    if (!supplied || !timingSafeEqual(digest(supplied), digest(expected))) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  };
}

export function createVoiceTurnRouter(deps: VoiceTurnDependencies = {
  getToken: () => config.SANDY_VOICE_TOKEN,
  turn: answerVoiceTurn,
}): Router {
  const router = Router();
  router.use(voiceBearerAuth(deps.getToken));

  router.post("/turn", validateBody(VoiceTurnRequest), async (req, res) => {
    try {
      res.json(await deps.turn(req.body as VoiceTurnInput));
    } catch {
      // Provider errors can contain URLs, credentials or user text. Expose
      // only a generic error; the shared LLM client owns provider telemetry.
      void logEvent("warn", "voice-orchestrator", "Voice turn unavailable");
      res.status(503).json({ speech: "I can't answer right now. Please try again in a moment." });
    }
  });

  // The bridge calls this as soon as the owner starts speaking. It answers at once; the client starts in the background.
  router.post("/warm", (_req, res) => {
    void (deps.warm ?? warmVoiceTurn)().catch(() => {
      void logEvent("warn", "voice-orchestrator", "Warming the conversation client failed");
    });
    res.status(202).json({ warming: true });
  });

  router.post("/confirm", validateBody(VoiceConfirmRequest), async (req, res) => {
    try { res.json(await (deps.confirm ?? confirmVoiceTurn)(req.body as VoiceConfirmInput)); }
    catch (error) {
      if (error instanceof ConfirmationError) {
        res.status(409).json({ speech: "That confirmation has expired, was already used, or belongs to another session. Please ask again." });
      } else {
        void logEvent("warn", "voice-orchestrator", "Voice confirmation unavailable");
        res.status(503).json({ speech: "I couldn't verify the action outcome. Check its status before asking again." });
      }
    }
  });

  // The bridge polls this to announce the operator's questions and results.
  // The Sandy app opens Sandy's browser in place with this ticket (single use, two minutes, this session only).
  router.post("/operator/live", async (_req, res) => {
    try {
      const ticket = await operatorLiveTicket();
      if (!ticket) { res.status(404).json({ error: "Sandy hasn't opened her browser yet." }); return; }
      res.json(ticket);
    } catch { res.status(503).json({ error: "Sandy's browser is unavailable." }); }
  });

  // Sign in with Google: the bridge asks for a single-use link and opens it in the owner's browser.
  // The bridge reports SandCastles' tailnet address with each call; Google's redirect has to use it.
  router.post("/google/status", async (req, res) => {
    useConnectOrigin((req.body as { origin?: unknown } | undefined)?.origin);
    try { res.json(await googleConnectStatus()); }
    catch { res.status(503).json({ error: "Google connection status is unavailable." }); }
  });
  router.post("/google/connect", async (req, res) => {
    useConnectOrigin((req.body as { origin?: unknown } | undefined)?.origin);
    try { res.json(await issueConnectLink()); }
    catch (error) { res.status(error instanceof GoogleConnectError ? 409 : 503).json({ error: error instanceof GoogleConnectError ? error.message : "Google sign-in is unavailable right now." }); }
  });
  router.post("/google/disconnect", async (_req, res) => {
    try { await disconnectGoogle(); res.json(await googleConnectStatus()); }
    catch { res.status(503).json({ error: "Google couldn't be disconnected right now." }); }
  });

  router.get("/operator", async (_req, res) => {
    try { res.json(await operatorStatus()); }
    catch { res.status(503).json({ error: "Operator status unavailable" }); }
  });

  // Step screenshots of the operator browser, so the owner can follow along inside the chat.
  router.get("/operator/shot/:file", async (req, res) => {
    try {
      const file = await operatorShot(req.params.file);
      if (!file) { res.status(404).json({ error: "Screenshot not found" }); return; }
      res.sendFile(file, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=300" } }, error => {
        if (error && !res.headersSent) res.status(404).json({ error: "Screenshot not found" });
      });
    } catch { res.status(503).json({ error: "Operator status unavailable" }); }
  });

  router.use((_req, res) => { res.status(404).json({ error: "Voice endpoint not found" }); });
  return router;
}

export default createVoiceTurnRouter();
