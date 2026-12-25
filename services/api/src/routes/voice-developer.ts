import {createDiagnosticConversation,DiagnosticInputError} from "../lib/voice/conversation-provenance.js";
import {getConversationSettings,saveConversationSettings,conversationSettingsView,ConversationSettingsError} from "../lib/voice/conversation-backend.js";
import {SandyControlError} from "../lib/voice/control-errors.js";
import {getVoiceAvailability} from "../lib/voice/availability.js";
import {computerStatus,computerOperation} from "../lib/browser-agent/sandy-computer.js";
import {controlVoiceJob} from "../lib/voice/job-control.js";
import {projectPlans,controlProjectPlan} from "../lib/voice/job-plans.js";
import {assistantControls,changeAssistantControls} from "../lib/voice/assistant-control.js";
import { memoryStatus,updateMemory } from "../lib/voice/persistent-memory.js";
import { conversationLog } from "../lib/voice/conversation-log.js";
import { jevStatus, saveJevSettings, testJev, JevSettingsError } from "../lib/voice/jev.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { config } from "../lib/config/env.js";
import { logEvent } from "../lib/observability/logger.js";
import { DeveloperInputError, saveDeveloperSettings, type DeveloperSettings } from "../lib/voice/developer-settings.js";
import { developerStatus, setDeveloperQueue } from "../lib/voice/developer-status.js";
import { setVoiceJobConcurrency } from "../lib/voice/jobs.js";

interface Dependencies {
  getToken: () => string | undefined;
  getVoiceToken: () => string | undefined;
  status: () => Promise<unknown>;
  history?: (session?:string,offset?:number,execute?:undefined,ownerOnly?:boolean) => Promise<unknown>;
  availability?: () => Promise<unknown>;
  save: (body: unknown) => Promise<DeveloperSettings>;
  queue: (paused: boolean) => Promise<unknown>;
}
function sameToken(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}
export function createVoiceDeveloperRouter(deps: Dependencies = {
  getToken: () => config.SANDY_CONTROL_TOKEN,
  getVoiceToken: () => config.SANDY_VOICE_TOKEN,
  status: developerStatus,
  save: body => saveDeveloperSettings(body, settings => setVoiceJobConcurrency(settings.job_concurrency)),
  queue: setDeveloperQueue,
}): Router {
  const router = Router();
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const expected = deps.getToken();
    // Separate credentials are mandatory, including when configured by hand.
    if (!expected || (deps.getVoiceToken() && sameToken(expected, deps.getVoiceToken()!))) {
      res.status(503).json({ error: "Sandy developer controls are not configured" }); return;
    }
    const supplied = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ")
      ? req.headers.authorization.slice(7) : "";
    if (!supplied || !sameToken(supplied, expected)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({ error: "Unauthorized" }); return;
    }
    next();
  });
  router.get("/status", async (_req, res) => {
    try { res.json(await deps.status()); }
    catch { res.status(503).json({ error: "Developer status is unavailable" }); }
  });
  router.get("/conversation",async(_req,res)=>{
    try{res.json(conversationSettingsView(await getConversationSettings()));}
    catch{res.status(503).json({error:"Conversation settings are unavailable."});}
  });
  router.post("/conversation",async(req,res)=>{
    try{const settings=await saveConversationSettings(req.body);void logEvent("info","sandy-developer","Sandy conversation backend updated");res.json(conversationSettingsView(settings));}
    catch(error){res.status(error instanceof ConversationSettingsError?400:503).json({error:error instanceof ConversationSettingsError?error.message:"Conversation settings could not be saved."});}
  });
  router.get("/availability",async(_req,res)=>{
    try{res.json(await (deps.availability??getVoiceAvailability)());}
    catch{res.status(503).json({error:"Conversation service status is unavailable."});}
  });
  router.post("/diagnostic-conversation",async(req,res)=>{
    try{res.json(await createDiagnosticConversation(req.body));}
    catch(error){res.status(error instanceof DiagnosticInputError?400:503).json({error:error instanceof DiagnosticInputError?error.message:"Diagnostic conversation could not be created."});}
  });
  router.get("/conversations", async (req,res) => {
    const session=req.query.session_id, offset=req.query.offset??"0", ownerOnly=req.query.owner_only;
    if(Object.keys(req.query).some(k=>!["session_id","offset","owner_only"].includes(k)) || (ownerOnly!==undefined && ownerOnly!=="1") ||
      (session!==undefined && (typeof session!=="string" || !/^[A-Za-z0-9:._-]{1,128}$/.test(session))) ||
      typeof offset!=="string" || !/^\d{1,6}$/.test(offset)) {
      res.status(400).json({error:"Choose a valid conversation and page."});return;
    }
    try {res.json(await (deps.history??conversationLog)(session as string|undefined,Number(offset),undefined,ownerOnly==="1"));}
    catch {res.status(503).json({error:"Conversation history is unavailable."});}
  });
  router.get("/computer",async(_req,res)=>{try{res.json(await computerStatus());}catch{res.status(503).json({error:"Computer status is unavailable."});}});
  router.post("/computer",async(req,res)=>{try{res.json(await computerOperation(req.body));}catch(e){res.status(400).json({error:e instanceof SandyControlError?e.message:"The computer operation could not be completed. Check its status before retrying."});}});
  router.post("/job-control",async(req,res)=>{try{res.json(await controlVoiceJob(req.body));}catch(e){res.status(400).json({error:e instanceof SandyControlError?e.message:"The job operation could not be completed. Check jobs before retrying."});}});
  router.get("/project-plans",async(_req,res)=>{try{res.json(await projectPlans());}catch{res.status(503).json({error:"Saved project plans are unavailable."});}});
  router.post("/project-plans",async(req,res)=>{try{res.json(await controlProjectPlan(req.body));}catch(e){res.status(400).json({error:e instanceof SandyControlError?e.message:"The stage operation could not be completed. Refresh plans before retrying."});}});
  router.get("/assistant",async(_req,res)=>{try{res.json(await assistantControls());}catch{res.status(503).json({error:"Assistant controls are unavailable."});}});
  router.post("/assistant",async(req,res)=>{try{res.json(await changeAssistantControls(req.body));}catch{res.status(400).json({error:"Choose a supported Sandy capability block."});}});
  // Jev (TypeSafe's quick-think model): whether a key is saved, saving or clearing it, and a live test call.
  router.get("/jev",async(_req,res)=>{try{res.json(await jevStatus());}catch{res.status(503).json({error:"Jev status is unavailable."});}});
  router.post("/jev",async(req,res)=>{try{await saveJevSettings(req.body);res.json(await jevStatus());}catch(e){res.status(400).json({error:e instanceof JevSettingsError?e.message:"Jev settings could not be saved."});}});
  router.post("/jev/test",async(_req,res)=>{try{res.json(await testJev());}catch{res.status(503).json({error:"Jev could not be tested."});}});
  router.get("/memory",async(_req,res)=>{try{res.json(await memoryStatus());}catch{res.status(503).json({error:"Memory is unavailable"});}});
  router.post("/memory",async(req,res)=>{try{res.json(await updateMemory(req.body));}catch{res.status(400).json({error:"Choose a valid Sandy note to save or forget."});}});
  router.post("/settings", async (req, res) => {
    try {
      const settings = await deps.save(req.body);
      void logEvent("info", "sandy-developer", "Sandy developer settings updated");
      res.json({ settings });
    } catch (error) {
      res.status(error instanceof DeveloperInputError ? 400 : 503).json({
        error: error instanceof DeveloperInputError ? error.message : "Settings could not be saved. Please retry.",
      });
    }
  });
  router.post("/queue", async (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)
      || Object.keys(req.body).length !== 1 || typeof req.body.paused !== "boolean") {
      res.status(400).json({ error: "paused must be a boolean, with no other fields" }); return;
    }
    try {
      const queue = await deps.queue(req.body.paused);
      void logEvent("info", "sandy-developer", req.body.paused ? "Sandy coding queue paused" : "Sandy coding queue resumed");
      res.json({ queue });
    } catch { res.status(503).json({ error: "The coding queue is unavailable" }); }
  });
  router.use((_req, res) => { res.status(404).json({ error: "Developer endpoint not found" }); });
  return router;
}
export default createVoiceDeveloperRouter();
