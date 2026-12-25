import { query } from "../db.js";
import { config } from "../config/env.js";
import { registerPreHook, runPreHooks, runPostHooks, type PreToolHook } from "./hooks.js";
import { hardLimitGate, type ToolCall, type TaskContext } from "../security/trust-rules.js";
import { executeCode } from "./code-execute.js";
import { fileRead, fileWrite, fileList } from "./file-ops.js";
import { webFetch } from "./web-fetch.js";
import { webSearch } from "./web-search.js";
import { executeCalendarTool } from "./calendar.js";
import { executeContextTool } from "./context.js";
import { executeEmailTool } from "./email.js";
import { getRelevantFacts } from "../memory/fact-search.js";
import { searchSimilar } from "../embeddings.js";
import { skillLoad, skillResource } from "./skills.js";
import { recallSearch } from "./recall.js";
import { generateImage, ImageProviderError } from "../images/generate.js";
import { generateVideo, VideoProviderError } from "../video/generate.js";
import { generateMusic, MusicProviderError } from "../music/suno.js";
import { transcribeAudio, isTranscribeErr } from "../artifacts/transcription.js";
import { validateVisualArtifact } from "./emit-visual.js";
import { imageSearch } from "./image-search.js";
import { invokeWidget } from "./widget-invoke.js";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

export interface ToolInput {
  [key: string]: unknown;
}

export interface ToolContext {
  taskId?: string;
  subtaskId?: string;
  assistantId: string;
  workspaceDir: string;
  /** Conversation id (= session id). Optional because legacy callers
   *  (subtask executor, agent runner) don't carry one. The progressive-
   *  disclosure tools record loaded-skill metrics keyed on this. */
  conversationId?: string;
  /** Privacy mode for the calling session. Drives mode-based skill
   *  visibility ('private' when 'required'; 'cloud' otherwise). */
  privacy?: "required" | "preferred";
  /** Memory boundary: "shared" marks surfaces other people can see
   *  (Discord channels, Telegram groups). Personal-data tools refuse to
   *  run there - see PRIVATE_ONLY_TOOLS. Unset = resolved from the
   *  conversation row, defaulting to private. */
  contextScope?: "private" | "shared";
  /** Bypass the per-assistant tool_permissions gate. Reserved for
   *  the workflow executor - a workflow's saved spec already
   *  represents the user's authorization for the listed tools. */
  bypassPermissions?: boolean;
}

export interface ToolOutput {
  success: boolean;
  result: string;
  error?: string;
  duration_ms: number;
}

interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

// Exported so v1.4.0 capability preflight can read the canonical name
// set without going through the assistant-grant filter (which is what
// getToolDefinitions does).
export const TOOL_DEFINITIONS: Record<string, ToolDefinition> = {
  code_execute: {
    type: "function",
    function: {
      name: "code_execute",
      description: "Execute Python, JavaScript, or Bash code in an isolated sandbox",
      parameters: {
        type: "object",
        properties: {
          language: { type: "string", enum: ["python", "javascript", "bash"], description: "Programming language" },
          code: { type: "string", description: "The code to execute" },
        },
        required: ["language", "code"],
      },
    },
  },
  file_read: {
    type: "function",
    function: {
      name: "file_read",
      description: "Read a file from the workspace directory",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to workspace" },
          maxBytes: { type: "number", description: "Maximum bytes to read (default 100KB)" },
        },
        required: ["path"],
      },
    },
  },
  file_write: {
    type: "function",
    function: {
      name: "file_write",
      description: "Create or overwrite a file in the workspace directory",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path relative to workspace" },
          content: { type: "string", description: "Content to write" },
        },
        required: ["path", "content"],
      },
    },
  },
  file_list: {
    type: "function",
    function: {
      name: "file_list",
      description: "List files and directories in the workspace",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path relative to workspace (default: root)" },
        },
        required: [],
      },
    },
  },
  web_fetch: {
    type: "function",
    function: {
      name: "web_fetch",
      description:
        "Fetch the content of a URL (HTML, JSON, or plain text). " +
        "You CANNOT construct URLs from memory or guess them - every URL " +
        "must come from a verifiable source. The wrapper rejects URLs " +
        "without a valid `source` field. Acceptable sources: " +
        "search_result (from a web_search call), user_provided (in the " +
        "user's prompt), allowlist (a configured trusted domain), " +
        "sitemap_discovered (followed from a fetched page's sitemap).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL to fetch (must start with http:// or https://)" },
          source: {
            type: "string",
            enum: ["search_result", "user_provided", "allowlist", "sitemap_discovered"],
            description:
              "Where this URL came from. Required. URLs without a valid " +
              "source are rejected at the wrapper before the HTTP call.",
          },
          maxBytes: { type: "number", description: "Maximum response size (default 100KB)" },
          format: { type: "string", enum: ["text", "html", "json"], description: "Response format" },
        },
        required: ["url", "source"],
      },
    },
  },
  web_search: {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the web via SearXNG (self-hosted metasearch over Google, Bing, " +
        "DuckDuckGo, Wikipedia, Qwant, Mojeek) with Brave Search API as a " +
        "strict-failure fallback. Returns a list of {title, url, snippet} " +
        "with the engine that produced each result. " +
        "IMPORTANT: every URL returned by web_search carries an implicit " +
        "search_result provenance - when you later call web_fetch on any of " +
        "those URLs, you MUST pass source: \"search_result\" (Phase D " +
        "provenance enforcement; see web_fetch's description). " +
        "Empty results are a real signal - they mean nothing was indexed " +
        "for the query, not that search is broken. Do not loop on empty " +
        "results; refine the query or change approach.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "The search query." },
          max_results: { type: "number", description: "Max results to return (default 10, max 25)." },
        },
        required: ["query"],
      },
    },
  },
  calendar_list_events: {
    type: "function",
    function: {
      name: "calendar_list_events",
      description: "List Google Calendar events for a date range",
      parameters: { type: "object", properties: { date: { type: "string", description: "Start date (YYYY-MM-DD, default today)" }, days: { type: "number", description: "Number of days (default 1)" }, max_results: { type: "number", description: "Max events (default 20)" } }, required: [] },
    },
  },
  calendar_create_event: {
    type: "function",
    function: {
      name: "calendar_create_event",
      description: "Create a new Google Calendar event",
      parameters: { type: "object", properties: { summary: { type: "string", description: "Event title" }, start: { type: "string", description: "Start time (ISO 8601)" }, end: { type: "string", description: "End time (ISO 8601)" }, description: { type: "string" }, location: { type: "string" } }, required: ["summary", "start", "end"] },
    },
  },
  calendar_update_event: {
    type: "function",
    function: {
      name: "calendar_update_event",
      description: "Update an existing Google Calendar event",
      parameters: { type: "object", properties: { event_id: { type: "string", description: "Event ID" }, summary: { type: "string" }, start: { type: "string" }, end: { type: "string" }, description: { type: "string" }, location: { type: "string" } }, required: ["event_id"] },
    },
  },
  calendar_delete_event: {
    type: "function",
    function: {
      name: "calendar_delete_event",
      description: "Delete a Google Calendar event",
      parameters: { type: "object", properties: { event_id: { type: "string", description: "Event ID to delete" } }, required: ["event_id"] },
    },
  },
  email_list_unread: {
    type: "function",
    function: {
      name: "email_list_unread",
      description: "List unread emails from inbox",
      parameters: { type: "object", properties: { limit: { type: "number", description: "Max emails to return (default 10)" } }, required: [] },
    },
  },
  email_read: {
    type: "function",
    function: {
      name: "email_read",
      description: "Read a specific email by UID",
      parameters: { type: "object", properties: { uid: { type: "number", description: "Email UID (from list_unread or search)" } }, required: ["uid"] },
    },
  },
  email_search: {
    type: "function",
    function: {
      name: "email_search",
      description: "Search emails by query text",
      parameters: { type: "object", properties: { query: { type: "string", description: "Search query" }, limit: { type: "number", description: "Max results (default 10)" } }, required: ["query"] },
    },
  },
  email_send: {
    type: "function",
    function: {
      name: "email_send",
      description: "Send a new email (requires approval)",
      parameters: { type: "object", properties: { to: { type: "string", description: "Recipient email" }, subject: { type: "string" }, body: { type: "string", description: "Email body text" }, cc: { type: "string", description: "CC recipients (optional)" } }, required: ["to", "subject", "body"] },
    },
  },
  email_reply: {
    type: "function",
    function: {
      name: "email_reply",
      description: "Reply to an email by UID (requires approval)",
      parameters: { type: "object", properties: { uid: { type: "number", description: "UID of email to reply to" }, body: { type: "string", description: "Reply text" } }, required: ["uid", "body"] },
    },
  },
  memory_search: {
    type: "function",
    function: {
      name: "memory_search",
      description: "Search past conversations, tasks, and stored facts for relevant context",
      parameters: { type: "object", properties: { query: { type: "string", description: "What to search for" }, scope: { type: "string", enum: ["facts", "tasks", "all"], description: "Search scope (default: all)" } }, required: ["query"] },
    },
  },
  skill_load: {
    type: "function",
    function: {
      name: "skill_load",
      description: "Load the full instructions for a skill from the catalog. Use when the catalog description is not enough detail to perform the task. The loaded content stays in this conversation; you do not need to re-load.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The skill name (kebab-case slug from the catalog)." },
        },
        required: ["name"],
      },
    },
  },
  skill_resource: {
    type: "function",
    function: {
      name: "skill_resource",
      description: "Load a reference file, asset, or script bundled with a skill. Use only after skill_load tells you a resource exists. Path is relative to the skill root.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The skill name." },
          path: { type: "string", description: "Relative path to the resource (e.g. 'references/REFERENCE.md', 'scripts/extract.py'). Must not contain '..'." },
        },
        required: ["name", "path"],
      },
    },
  },
  get_current_datetime: {
    type: "function",
    function: {
      name: "get_current_datetime",
      description: "Get the current local date and time. Resolves the timezone from (param > stored user_location.timezone > env TZ > America/Los_Angeles). Returns iso, weekday, date_human, time_human, tz, tz_abbr, unix.",
      parameters: {
        type: "object",
        properties: {
          timezone: { type: "string", description: "Optional IANA timezone (e.g. 'America/New_York'). Defaults to the user's stored timezone." },
        },
        required: [],
      },
    },
  },
  get_user_location: {
    type: "function",
    function: {
      name: "get_user_location",
      description: "Get the user's stored location (city, region, country, coordinates, timezone). If unconfigured, returns { configured: false } with a hint. Set in Settings > Context.",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  recall_search: {
    type: "function",
    function: {
      name: "recall_search",
      description: "Search past conversation history. Combines lexical (exact phrase) and semantic (conceptual) matching, then summarizes results. Use when the user references something from a previous session that isn't in your current context.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Natural-language query. Will be matched both lexically and semantically against past messages." },
          project_id: { type: "string", description: "Optional. Restrict results to a specific project's conversations." },
          conversation_id: { type: "string", description: "Optional. Restrict results to a specific conversation." },
          from_date: { type: "string", description: "Optional ISO-8601 date. Only return messages on or after this date." },
          to_date: { type: "string", description: "Optional ISO-8601 date. Only return messages on or before this date." },
          limit: { type: "integer", description: "Max number of raw hits to consider (default 8, max 20)." },
          summarize: { type: "boolean", description: "If true (default), pass results through a summarizer (Gemini 2.5 Flash with Haiku 4.5 fallback). If false, return raw hits only." },
        },
        required: ["query"],
      },
    },
  },
  image_generate: {
    type: "function",
    function: {
      name: "image_generate",
      description: "Generate an image from a text prompt using OpenAI gpt-image-1 (DALL-E 3 successor) or Google gemini-2.5-flash-image (Nano Banana). The image is persisted to the files store and attached to the active conversation as an image artifact, then opens automatically in Canvas.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "What to draw. Be specific - composition, style, lighting." },
          model: { type: "string", enum: ["auto", "openai", "gemini"], description: "Provider preference. 'auto' uses whichever has a configured API key, preferring Gemini for cost." },
          size: { type: "string", enum: ["1024x1024", "1792x1024", "1024x1792"], description: "Output dimensions. Default 1024x1024 (square)." },
        },
        required: ["prompt"],
      },
    },
  },
  video_generate: {
    type: "function",
    function: {
      name: "video_generate",
      description: "Generate a short video from a text prompt. Uses Higgsfield (a text-to-image then image-to-video pipeline) when configured, otherwise Google Veo. Generation is asynchronous and takes 1-3 minutes. The MP4 is persisted to the files store and attached to the active conversation as a video artifact, then opens automatically in Canvas. This tool DOES work - use it for any request to create, make, or generate a video.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "What the video should depict - subject, motion, camera, style, lighting." },
          aspect_ratio: { type: "string", enum: ["16:9", "9:16"], description: "Landscape (16:9, default) or portrait (9:16)." },
        },
        required: ["prompt"],
      },
    },
  },
  music_generate: {
    type: "function",
    function: {
      name: "music_generate",
      description: "Generate a song or instrumental from a text prompt using Suno. Generation is asynchronous and takes 1-2 minutes. The audio is persisted to the files store and attached to the active conversation as an audio artifact, then opens automatically in Canvas. Requires SUNO_API_KEY to be configured.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Describe the song - mood, genre, instruments, and (for songs) lyrics or theme." },
          instrumental: { type: "boolean", description: "true for an instrumental with no vocals. Default false." },
        },
        required: ["prompt"],
      },
    },
  },
  doc_create: {
    type: "function",
    function: {
      name: "doc_create",
      description: "Create a new rich-text document artifact in the active conversation. Opens in Canvas. Pass initial HTML content or leave blank for an empty editor.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Document title (defaults to 'Untitled Document')." },
          content: { type: "string", description: "Initial HTML body. Use <h1>/<h2>/<p>/<ul>/<ol>/<strong>/<em>/<u>." },
        },
      },
    },
  },
  sheet_create: {
    type: "function",
    function: {
      name: "sheet_create",
      description: "Create a new spreadsheet artifact in the active conversation. Opens in Canvas. Pass headers + rows or leave empty for a blank grid.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Sheet title (defaults to 'Untitled Spreadsheet')." },
          cols: { type: "array", items: { type: "string" }, description: "Optional column headers, e.g. ['Item','Qty','Price']." },
          rows: { type: "array", items: { type: "array", items: { type: "string" } }, description: "Optional 2D array of cell values. Each inner array is one row. Cells starting with '=' are treated as formulas (=SUM, =AVG, =MIN, =MAX, =COUNT)." },
        },
      },
    },
  },
  transcribe_audio: {
    type: "function",
    function: {
      name: "transcribe_audio",
      description: "Transcribe an audio file uploaded to the workspace into text. Returns text on success or a not-configured hint when no provider is wired (browser-native dictation in chat is the user-facing fallback).",
      parameters: {
        type: "object",
        properties: {
          file_id: { type: "string", description: "UUID of an uploaded file (from /v1/files/upload). The file's MIME must be audio/*." },
          language: { type: "string", description: "BCP-47 tag, e.g. 'en-US'. Optional." },
        },
        required: ["file_id"],
      },
    },
  },
  telegram_send_message: {
    type: "function",
    function: {
      name: "telegram_send_message",
      description: "Send a Telegram message via the SandCastles bot. Use the chat_id of a user who has spoken to the bot at least once.",
      parameters: {
        type: "object",
        properties: {
          chat_id: { type: "string", description: "Numeric Telegram chat id." },
          text: { type: "string", description: "Markdown-flavored text body. Max ~4000 chars." },
          parse_mode: { type: "string", enum: ["MarkdownV2", "HTML", "none"], description: "Optional formatting mode." },
        },
        required: ["chat_id", "text"],
      },
    },
  },
  postgres_query: {
    type: "function",
    function: {
      name: "postgres_query",
      description: "Run a read-only SQL SELECT against the SandCastles Postgres. Mutations (INSERT/UPDATE/DELETE/DROP/ALTER/TRUNCATE/CREATE) are rejected. Returns rows + columns.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "SQL - must start with SELECT (or WITH ... SELECT)." },
          params: { type: "array", items: {}, description: "Optional bind parameters as a JSON array. References them via $1, $2, …" },
          limit: { type: "integer", description: "Max rows to return. Default 100, hard cap 1000." },
        },
        required: ["query"],
      },
    },
  },
  image_search: {
    type: "function",
    function: {
      name: "image_search",
      description:
        "Find REAL photographs / images on the web via SearXNG (default install: Google + DuckDuckGo + Bing + Qwant + Startpage image engines, aggregated). " +
        "Use this when the user asks for 'a photo of', 'a picture of', 'show me what X looks like', or 'find images of'. " +
        "Returns up to N results with {title, page_url, image_url, thumbnail_url, source_engine}. ALL image_urls are https. " +
        "The image_url can be embedded directly in an emit_visual HTML artifact as <img src=\"…\">. " +
        "Cite the page_url in your spoken reply so the user knows the source.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to search for, e.g. 'red panda' or 'Eiffel Tower at night'." },
          count: { type: "integer", description: "How many results to return. Default 4, max 8. Pick smaller for a single image, larger for a gallery." },
          safesearch: { type: "integer", enum: [0, 1, 2], description: "0=off, 1=moderate (default), 2=strict." },
        },
        required: ["query"],
      },
    },
  },
  emit_visual: {
    type: "function",
    function: {
      name: "emit_visual",
      description:
        "Sandy voice-only. Emit a self-contained visual artifact (HTML / SVG / Markdown) that will render in a sandboxed iframe alongside your spoken reply. " +
        "Use this AFTER you have decided what to draw. The wrapper validates the markup and replies 'ok' or a SPECIFIC error string (parse_error / oversized / external_script / external_stylesheet / mixed_content). " +
        "On error, fix the issue and call emit_visual again in the same turn (you have multiple tool rounds). " +
        "Rules: no <script src=...>, no <link rel=stylesheet>, no http:// refs (https only - page is served https). Inline CSS via <style>/style= is fine. SVG must be well-formed (balanced tags). 64 KB max.",
      parameters: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["html", "markdown", "svg"], description: "Output format. SVG for diagrams/charts, HTML for layouts/colored blocks, Markdown for tables/lists." },
          content: { type: "string", description: "Self-contained markup. No network calls - the iframe sandbox is null-origin." },
        },
        required: ["format", "content"],
      },
    },
  },
  widget_synthesize: {
    type: "function",
    function: {
      name: "widget_synthesize",
      description:
        "Author a new Tier A widget (a sandboxed mini-app UI plus Postgres-backed state) from a natural-language request. " +
        "Use when the user asks you to make or build a widget (for example a habit tracker, a countdown, a checklist). " +
        "It generates and self-tests a candidate, then returns a candidate_id; the USER must approve it on the Widgets page before it goes live. Do not claim the widget is live until the user approves it.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "What the widget should do, in the user's words." },
        },
        required: ["prompt"],
      },
    },
  },
};

async function dispatchTool(toolName: string, input: ToolInput, context: ToolContext): Promise<{ success: boolean; result: string; error?: string }> {
  switch (toolName) {
    case "code_execute":
      return executeCode(input as { language: "python" | "javascript" | "bash"; code: string; timeout?: number });
    // File tools resolve relative paths against the caller's workspaceDir
    // (an agent run's own folder) so outputs land where the run lives.
    case "file_read":
      return fileRead(input as { path: string; maxBytes?: number }, context.workspaceDir);
    case "file_write":
      return fileWrite(input as { path: string; content: string }, context.workspaceDir);
    case "file_list":
      return fileList(input as { path?: string }, context.workspaceDir);
    case "web_fetch":
      return webFetch(input as { url: string; source?: string; maxBytes?: number; format?: "text" | "html" | "json" });
    case "web_search":
      return webSearch(input as { query: string; max_results?: number });
    case "calendar_list_events":
    case "calendar_create_event":
    case "calendar_update_event":
    case "calendar_delete_event": {
      const result = await executeCalendarTool(toolName, input);
      const isError = result.startsWith("Error:") || result.startsWith("Calendar error:");
      return { success: !isError, result, error: isError ? result : undefined };
    }
    case "get_current_datetime":
    case "get_user_location":
      return executeContextTool(toolName, input as { timezone?: string });
    case "email_list_unread":
    case "email_read":
    case "email_search":
    case "email_send":
    case "email_reply": {
      const emailResult = await executeEmailTool(toolName, input);
      const emailErr = emailResult.startsWith("Error:") || emailResult.startsWith("Email error:");
      return { success: !emailErr, result: emailResult, error: emailErr ? emailResult : undefined };
    }
    case "skill_load": {
      const activation = {
        availableTools: [] as string[],
        availableToolsets: [] as string[],
        activeModes: [context.privacy === "required" ? "private" : "cloud"],
      };
      const r = await skillLoad(input as { name?: unknown }, { conversationId: context.conversationId, activation });
      return { success: r.success, result: JSON.stringify(r), error: r.success ? undefined : (r.error ?? "skill_load failed") };
    }
    case "skill_resource": {
      const activation = {
        availableTools: [] as string[],
        availableToolsets: [] as string[],
        activeModes: [context.privacy === "required" ? "private" : "cloud"],
      };
      const r = await skillResource(input as { name?: unknown; path?: unknown }, { conversationId: context.conversationId, activation });
      return { success: r.success, result: JSON.stringify(r), error: r.success ? undefined : (r.error ?? "skill_resource failed") };
    }
    case "recall_search": {
      const r = await recallSearch(input as Parameters<typeof recallSearch>[0], { conversationId: context.conversationId, privacy: context.privacy });
      return { success: r.success, result: JSON.stringify(r), error: r.success ? undefined : (r.error ?? "recall_search failed") };
    }
    case "memory_search": {
      const searchQuery = (input.query as string) ?? "";
      const scope = (input.scope as string) ?? "all";
      const parts: string[] = [];
      if (scope === "facts" || scope === "all") {
        const facts = await getRelevantFacts(searchQuery, undefined, 5);
        if (facts.length > 0) parts.push("## Facts\n" + facts.map((f) => `- ${f.subject} ${f.predicate} ${f.object}`).join("\n"));
      }
      if (scope === "tasks" || scope === "all") {
        const taskResults = await searchSimilar("tasks", searchQuery, 5);
        if (taskResults.length > 0) {
          const taskDetails = await Promise.all(taskResults.map(async (r) => {
            const t = await query<{ input_message: string; result: string | null }>("SELECT input_message, result FROM tasks WHERE id = $1", [r.id]);
            return t.rows[0];
          }));
          const valid = taskDetails.filter(Boolean);
          if (valid.length > 0) parts.push("## Past Tasks\n" + valid.map((t) => `- ${t.input_message?.slice(0, 100)}: ${(t.result ?? "no result").slice(0, 200)}`).join("\n"));
        }
      }
      const memResult = parts.join("\n\n") || "No relevant results found.";
      return { success: true, result: memResult };
    }
    case "image_generate":   return dispatchImageGenerate(input, context);
    case "video_generate":   return dispatchVideoGenerate(input, context);
    case "music_generate":   return dispatchMusicGenerate(input, context);
    case "doc_create":       return dispatchDocCreate(input, context);
    case "sheet_create":     return dispatchSheetCreate(input, context);
    case "transcribe_audio": return dispatchTranscribeAudio(input);
    case "telegram_send_message": return dispatchTelegramSend(input);
    case "postgres_query":   return dispatchPostgresQuery(input);
    case "image_search": {
      // SearXNG image search - same provider as web_search but with
      // category=images and https-only filtering. Returns clean
      // {title, page_url, image_url, thumbnail_url, source_engine}.
      const r = await imageSearch(input as { query: string; count?: number; safesearch?: number });
      return { success: r.success, result: r.result, error: r.success ? undefined : r.result };
    }
    case "emit_visual": {
      // emit_visual is voice-only - the validator runs synchronously
      // and returns a specific status string. The chat-bridge captures
      // the validated artifact via its own onToolCall wrapper (see
      // lib/voice/chat-bridge.ts smart-turn path); when called through
      // this generic dispatch path the validated artifact is dropped
      // and only the status string is returned to the caller.
      const r = validateVisualArtifact(input);
      return { success: r.success, result: r.result };
    }
    case "synthesizer_enumerate_palette": return dispatchSynthesizerEnumeratePalette();
    case "synthesizer_draft_workflow":    return dispatchSynthesizerDraftWorkflow(input);
    case "synthesizer_mock_execute":      return dispatchSynthesizerMockExecute(input);
    case "synthesizer_submit_gap":        return dispatchSynthesizerSubmitGap(input);
    case "synthesizer_draft_project":     return dispatchSynthesizerDraftProject(input);
    case "widget_synthesize":             return dispatchWidgetSynthesize(input);
    default:
      return { success: false, result: "", error: `Unknown tool: ${toolName}` };
  }
}

// ── Synthesizer tools ────────────────────────────────────────────────
//
// Phase 1 surface area: the agent can ENUMERATE the palette (see
// what's draggable / which slugs exist) and DRAFT a workflow into the
// candidate store. Phase 2's autoworkflow.synthesize skill chains
// these together with research / mock-execution / approval-gate.

async function dispatchSynthesizerEnumeratePalette(): Promise<{ success: boolean; result: string; error?: string }> {
  try {
    const { enumeratePalette, formatPaletteForPrompt } = await import("../synthesizer/discovery.js");
    const snap = await enumeratePalette();
    const formatted = formatPaletteForPrompt(snap);
    return {
      success: true,
      result: JSON.stringify({
        formatted,
        counts: snap.counts,
        snapshot: snap,
      }),
    };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

interface SynthesizerDraftInput {
  source_prompt: string;
  summary: string;
  proposed_name: string;
  proposed_slug: string;
  proposed_description?: string;
  nodes: unknown[];
  edges: unknown[];
  project_id?: string;
  estimated_cost_min_usd?: number;
  estimated_cost_max_usd?: number;
  estimated_duration_seconds?: number;
  gap_report?: unknown[];
  mock_execution_passed?: boolean;
  mock_execution_output?: unknown;
  tier?: 1 | 2 | 3;
}

async function dispatchSynthesizerDraftWorkflow(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const i = input as unknown as SynthesizerDraftInput;
  if (!i.source_prompt || !i.summary || !i.proposed_name || !i.proposed_slug) {
    return { success: false, result: "", error: "synthesizer_draft_workflow requires source_prompt, summary, proposed_name, proposed_slug" };
  }
  if (!Array.isArray(i.nodes) || !Array.isArray(i.edges)) {
    return { success: false, result: "", error: "synthesizer_draft_workflow requires nodes[] and edges[] (the workflow graph)" };
  }
  try {
    const { saveWorkflowCandidate } = await import("../synthesizer/draft.js");
    const out = await saveWorkflowCandidate({
      source_prompt: i.source_prompt,
      summary: i.summary,
      proposed_name: i.proposed_name,
      proposed_slug: i.proposed_slug,
      proposed_description: i.proposed_description,
      nodes: i.nodes,
      edges: i.edges,
      project_id: i.project_id,
      estimated_cost_min_usd: i.estimated_cost_min_usd,
      estimated_cost_max_usd: i.estimated_cost_max_usd,
      estimated_duration_seconds: i.estimated_duration_seconds,
      gap_report: i.gap_report ?? [],
      mock_execution_passed: i.mock_execution_passed,
      mock_execution_output: i.mock_execution_output,
      tier: i.tier,
    });
    return {
      success: true,
      result: JSON.stringify({
        candidate_id: out.candidate_id,
        approval_id: out.approval_id,
        message: "Draft saved. The user must approve the candidate before it becomes a live workflow.",
      }),
    };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

async function dispatchSynthesizerMockExecute(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const i = input as { nodes?: unknown; edges?: unknown };
  if (!Array.isArray(i.nodes) || !Array.isArray(i.edges)) {
    return { success: false, result: "", error: "synthesizer_mock_execute requires nodes[] and edges[] (the workflow graph)" };
  }
  try {
    const { mockExecuteWorkflow } = await import("../synthesizer/mock.js");
    const r = await mockExecuteWorkflow(
      i.nodes as Parameters<typeof mockExecuteWorkflow>[0],
      i.edges as Parameters<typeof mockExecuteWorkflow>[1],
    );
    return { success: true, result: JSON.stringify(r) };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

async function dispatchSynthesizerSubmitGap(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const i = input as { description?: string; desired_kind?: string; source_candidate_id?: string };
  if (!i.description) return { success: false, result: "", error: "synthesizer_submit_gap requires description" };
  const kind = i.desired_kind ?? "skill";
  if (!["skill", "tool", "mcp", "agent", "model"].includes(kind)) {
    return { success: false, result: "", error: `desired_kind must be one of skill/tool/mcp/agent/model - got '${kind}'` };
  }
  try {
    const { submitGap } = await import("../synthesizer/gaps.js");
    const out = await submitGap({
      description: i.description,
      desired_kind: kind as "skill" | "tool" | "mcp" | "agent" | "model",
      source_candidate_id: i.source_candidate_id,
    });
    return { success: true, result: JSON.stringify(out) };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

interface SynthesizerProjectDraftInput {
  source_prompt: string;
  summary: string;
  proposed_name: string;
  proposed_slug: string;
  proposed_description?: string;
  proposed_goals?: string[];
  proposed_folder_path?: string;
  proposed_memory_scope?: string;
  memory_seed?: unknown[];
  child_workflow_candidate_ids?: string[];
  recommended_skill_slugs?: string[];
  estimated_cost_min_usd?: number;
  estimated_cost_max_usd?: number;
  estimated_duration_seconds?: number;
  gap_report?: unknown[];
  tier?: 1 | 2 | 3;
}

async function dispatchSynthesizerDraftProject(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const i = input as unknown as SynthesizerProjectDraftInput;
  if (!i.source_prompt || !i.summary || !i.proposed_name || !i.proposed_slug) {
    return { success: false, result: "", error: "synthesizer_draft_project requires source_prompt, summary, proposed_name, proposed_slug" };
  }
  try {
    const { saveProjectCandidate } = await import("../synthesizer/project-draft.js");
    const out = await saveProjectCandidate({
      source_prompt: i.source_prompt,
      summary: i.summary,
      proposed_name: i.proposed_name,
      proposed_slug: i.proposed_slug,
      proposed_description: i.proposed_description,
      proposed_goals: i.proposed_goals,
      proposed_folder_path: i.proposed_folder_path,
      proposed_memory_scope: i.proposed_memory_scope,
      memory_seed: i.memory_seed as Parameters<typeof saveProjectCandidate>[0]["memory_seed"],
      child_workflow_candidate_ids: i.child_workflow_candidate_ids,
      recommended_skill_slugs: i.recommended_skill_slugs,
      estimated_cost_min_usd: i.estimated_cost_min_usd,
      estimated_cost_max_usd: i.estimated_cost_max_usd,
      estimated_duration_seconds: i.estimated_duration_seconds,
      gap_report: i.gap_report,
      tier: i.tier,
    });
    return {
      success: true,
      result: JSON.stringify({
        candidate_id: out.candidate_id,
        approval_id: out.approval_id,
        message: "Project draft saved. The user must approve the project_candidate before the projects row + child workflows are created.",
      }),
    };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

async function dispatchWidgetSynthesize(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) {
    return { success: false, result: "", error: "widget_synthesize requires a non-empty prompt" };
  }
  try {
    const { generateWidgetCandidate } = await import("../widgets/synthesizer.js");
    const out = await generateWidgetCandidate(prompt);
    return {
      success: true,
      result: JSON.stringify({
        candidate_id: out.candidate_id,
        test_passed: out.test_passed,
        message: "Widget candidate generated. The user must approve it on the Widgets page before it goes live.",
      }),
    };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

// ── Workspace tools (image / doc / sheet / transcribe) ──────────────

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";

async function dispatchImageGenerate(input: ToolInput, context: ToolContext): Promise<{ success: boolean; result: string; error?: string }> {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) return { success: false, result: "", error: "prompt is required" };
  const provider = (input.model === "openai" || input.model === "gemini") ? input.model : "auto";
  const size = (input.size === "1792x1024" || input.size === "1024x1792") ? input.size : "1024x1024";

  let bytes: Buffer; let mime: string; let providerUsed: string; let model: string;
  try {
    const r = await generateImage({ prompt, provider: provider as "auto" | "openai" | "gemini", size: size as "1024x1024" | "1792x1024" | "1024x1792" });
    bytes = r.bytes; mime = r.mime; providerUsed = r.provider; model = r.model;
  } catch (err) {
    if (err instanceof ImageProviderError) return { success: false, result: "", error: `${err.provider}: ${err.message}` };
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }

  // Persist to files table.
  const now = new Date();
  const subdir = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
  await mkdir(join(WORKSPACE_DIR, "files", subdir), { recursive: true });
  const safeName = (prompt.replace(/[^a-zA-Z0-9 _-]+/g, "").trim().slice(0, 40).replace(/\s+/g, "_") || "image") + ".png";
  const ins = await query<{ id: string }>(
    `INSERT INTO files (conversation_id, original_filename, stored_filename, mime_type, file_extension, size_bytes, storage_path, scope, status, metadata, created_by)
     VALUES ($1,$2,'__pending__',$3,'png',$4,'__pending__','chat','ready',$5,'agent') RETURNING id`,
    [context.conversationId ?? null, safeName, mime, bytes.length,
     JSON.stringify({ provider: providerUsed, model, prompt, size })],
  );
  const fileId = ins.rows[0].id;
  const stored = `${fileId}__${safeName}`;
  const relPath = `files/${subdir}/${stored}`;
  await writeFile(join(WORKSPACE_DIR, relPath), bytes);
  await query(`UPDATE files SET stored_filename = $1, storage_path = $2 WHERE id = $3`, [stored, relPath, fileId]);

  // Create artifact when we have a conversation context.
  let artifactId: string | null = null;
  if (context.conversationId) {
    const art = await query<{ id: string }>(
      `INSERT INTO artifacts (conversation_id, title, file_path, artifact_type, mime_type, renderer_type,
                              is_previewable, is_editable, auto_open_preference, created_by, status)
       VALUES ($1,$2,$3,'image',$4,'image',true,false,'auto','agent','ready') RETURNING id`,
      [context.conversationId, `Image · ${prompt.slice(0, 80)}`, relPath, mime],
    );
    artifactId = art.rows[0].id;
  }

  return {
    success: true,
    result: JSON.stringify({
      file_id: fileId,
      artifact_id: artifactId,
      url: `/v1/files/${fileId}/serve`,
      provider: providerUsed,
      model,
      prompt,
      note: artifactId
        ? "Image generated and opened in Canvas."
        : "Image generated. No conversation context - file saved but not attached as an artifact.",
    }),
  };
}

async function dispatchVideoGenerate(input: ToolInput, context: ToolContext): Promise<{ success: boolean; result: string; error?: string }> {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) return { success: false, result: "", error: "prompt is required" };
  const aspectRatio = input.aspect_ratio === "9:16" ? "9:16" : "16:9";

  // Route to the user's preferred video model (media_models · video modality).
  // Higgsfield rows (dop/kling/seedance/minimax) use Higgsfield; a gemini row
  // (Veo) uses Veo. Falls back to the env-based default if the table is empty.
  let selProvider: "higgsfield" | "gemini" | undefined;
  let selModel: string | undefined;
  try {
    const fav = await query<{ name: string; provider: string }>(
      "SELECT name, provider FROM media_models WHERE modality='video' AND enabled=true ORDER BY favorited DESC, sort LIMIT 1",
    );
    const row = fav.rows[0];
    if (row) {
      selProvider = row.provider === "gemini" ? "gemini" : "higgsfield";
      if (selProvider === "higgsfield") selModel = row.name;
    }
  } catch { /* fall back to env-based default */ }
  const overrideModel = typeof (input as Record<string, unknown>).model === "string"
    ? String((input as Record<string, unknown>).model).trim() : "";
  if (overrideModel) selModel = overrideModel;

  let bytes: Buffer; let mime: string; let providerUsed: string; let model: string;
  try {
    const r = await generateVideo(prompt, { aspectRatio, provider: selProvider, model: selModel });
    bytes = r.bytes; mime = r.mime; providerUsed = r.provider; model = r.model;
  } catch (err) {
    if (err instanceof VideoProviderError) return { success: false, result: "", error: `${err.provider}: ${err.message}` };
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }

  const now = new Date();
  const subdir = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
  await mkdir(join(WORKSPACE_DIR, "files", subdir), { recursive: true });
  const ext = mime.includes("webm") ? "webm" : "mp4";
  const safeName = (prompt.replace(/[^a-zA-Z0-9 _-]+/g, "").trim().slice(0, 40).replace(/\s+/g, "_") || "video") + "." + ext;
  const ins = await query<{ id: string }>(
    `INSERT INTO files (conversation_id, original_filename, stored_filename, mime_type, file_extension, size_bytes, storage_path, scope, status, metadata, created_by)
     VALUES ($1,$2,'__pending__',$3,$4,$5,'__pending__','chat','ready',$6,'agent') RETURNING id`,
    [context.conversationId ?? null, safeName, mime, ext, bytes.length, JSON.stringify({ provider: providerUsed, model, prompt, aspectRatio })],
  );
  const fileId = ins.rows[0].id;
  const stored = `${fileId}__${safeName}`;
  const relPath = `files/${subdir}/${stored}`;
  await writeFile(join(WORKSPACE_DIR, relPath), bytes);
  await query(`UPDATE files SET stored_filename = $1, storage_path = $2 WHERE id = $3`, [stored, relPath, fileId]);

  let artifactId: string | null = null;
  if (context.conversationId) {
    const art = await query<{ id: string }>(
      `INSERT INTO artifacts (conversation_id, title, file_path, artifact_type, mime_type, renderer_type,
                              is_previewable, is_editable, auto_open_preference, created_by, status)
       VALUES ($1,$2,$3,'video',$4,'video',true,false,'auto','agent','ready') RETURNING id`,
      [context.conversationId, `Video · ${prompt.slice(0, 80)}`, relPath, mime],
    );
    artifactId = art.rows[0].id;
  }

  return {
    success: true,
    result: JSON.stringify({
      file_id: fileId, artifact_id: artifactId, url: `/v1/files/${fileId}/serve`,
      provider: providerUsed, model, prompt,
      note: artifactId ? "Video generated and opened in Canvas." : "Video generated. No conversation context - file saved but not attached as an artifact.",
    }),
  };
}

async function dispatchMusicGenerate(input: ToolInput, context: ToolContext): Promise<{ success: boolean; result: string; error?: string }> {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) return { success: false, result: "", error: "prompt is required" };
  const instrumental = input.instrumental === true;

  let bytes: Buffer; let mime: string; let providerUsed: string; let model: string; let title: string | undefined;
  try {
    const r = await generateMusic(prompt, { instrumental });
    bytes = r.bytes; mime = r.mime; providerUsed = r.provider; model = r.model; title = r.title;
  } catch (err) {
    if (err instanceof MusicProviderError) return { success: false, result: "", error: `${err.provider}: ${err.message}` };
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }

  const now = new Date();
  const subdir = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
  await mkdir(join(WORKSPACE_DIR, "files", subdir), { recursive: true });
  const ext = mime.includes("wav") ? "wav" : mime.includes("mp4") || mime.includes("m4a") ? "m4a" : "mp3";
  const safeName = ((title || prompt).replace(/[^a-zA-Z0-9 _-]+/g, "").trim().slice(0, 40).replace(/\s+/g, "_") || "song") + "." + ext;
  const ins = await query<{ id: string }>(
    `INSERT INTO files (conversation_id, original_filename, stored_filename, mime_type, file_extension, size_bytes, storage_path, scope, status, metadata, created_by)
     VALUES ($1,$2,'__pending__',$3,$4,$5,'__pending__','chat','ready',$6,'agent') RETURNING id`,
    [context.conversationId ?? null, safeName, mime, ext, bytes.length, JSON.stringify({ provider: providerUsed, model, prompt, instrumental, title })],
  );
  const fileId = ins.rows[0].id;
  const stored = `${fileId}__${safeName}`;
  const relPath = `files/${subdir}/${stored}`;
  await writeFile(join(WORKSPACE_DIR, relPath), bytes);
  await query(`UPDATE files SET stored_filename = $1, storage_path = $2 WHERE id = $3`, [stored, relPath, fileId]);

  let artifactId: string | null = null;
  if (context.conversationId) {
    const art = await query<{ id: string }>(
      `INSERT INTO artifacts (conversation_id, title, file_path, artifact_type, mime_type, renderer_type,
                              is_previewable, is_editable, auto_open_preference, created_by, status)
       VALUES ($1,$2,$3,'audio',$4,'audio',true,false,'auto','agent','ready') RETURNING id`,
      [context.conversationId, `Song · ${(title || prompt).slice(0, 80)}`, relPath, mime],
    );
    artifactId = art.rows[0].id;
  }

  return {
    success: true,
    result: JSON.stringify({
      file_id: fileId, artifact_id: artifactId, url: `/v1/files/${fileId}/serve`,
      provider: providerUsed, model, title, prompt,
      note: artifactId ? "Song generated and opened in Canvas." : "Song generated. No conversation context - file saved but not attached as an artifact.",
    }),
  };
}

async function dispatchDocCreate(input: ToolInput, context: ToolContext): Promise<{ success: boolean; result: string; error?: string }> {
  if (!context.conversationId) return { success: false, result: "", error: "doc_create requires a conversation context" };
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 200) : "Untitled Document";
  const content = typeof input.content === "string" ? input.content : "";
  const r = await query<{ id: string }>(
    `INSERT INTO artifacts (conversation_id, title, content, artifact_type, mime_type, renderer_type,
                            is_previewable, is_editable, auto_open_preference, created_by, status, autosave_enabled)
     VALUES ($1,$2,$3,'document','text/html; charset=utf-8','document',true,true,'auto','agent','ready',true) RETURNING id`,
    [context.conversationId, title, content],
  );
  return { success: true, result: JSON.stringify({ artifact_id: r.rows[0].id, title, note: "Document opened in Canvas." }) };
}

async function dispatchSheetCreate(input: ToolInput, context: ToolContext): Promise<{ success: boolean; result: string; error?: string }> {
  if (!context.conversationId) return { success: false, result: "", error: "sheet_create requires a conversation context" };
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 200) : "Untitled Spreadsheet";
  const colsIn = Array.isArray(input.cols) ? (input.cols as unknown[]).map((c) => String(c ?? "")) : ["A", "B", "C", "D"];
  const rowsIn = Array.isArray(input.rows)
    ? (input.rows as unknown[]).map((row) => Array.isArray(row) ? row.map((c) => String(c ?? "")) : [])
    : Array.from({ length: 8 }, () => Array(colsIn.length).fill(""));
  // Pad rows to match cols length.
  for (const r of rowsIn) while (r.length < colsIn.length) r.push("");
  const structured = { cols: colsIn, rows: rowsIn };
  const r = await query<{ id: string }>(
    `INSERT INTO artifacts (conversation_id, title, structured_data, artifact_type, mime_type, renderer_type,
                            is_previewable, is_editable, auto_open_preference, created_by, status, autosave_enabled)
     VALUES ($1,$2,$3,'spreadsheet','application/json; charset=utf-8','spreadsheet',true,true,'auto','agent','ready',true) RETURNING id`,
    [context.conversationId, title, JSON.stringify(structured)],
  );
  return { success: true, result: JSON.stringify({ artifact_id: r.rows[0].id, title, rows: rowsIn.length, cols: colsIn.length, note: "Spreadsheet opened in Canvas." }) };
}

async function dispatchTranscribeAudio(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const fileId = typeof input.file_id === "string" ? input.file_id : "";
  if (!fileId) return { success: false, result: "", error: "file_id is required" };
  const language = typeof input.language === "string" ? input.language : "en-US";
  const f = await query<{ storage_path: string; mime_type: string }>(
    `SELECT storage_path, mime_type FROM files WHERE id = $1 AND status != 'deleted'`,
    [fileId],
  );
  if (f.rows.length === 0) return { success: false, result: "", error: "file not found" };
  if (!f.rows[0].mime_type.startsWith("audio/")) {
    return { success: false, result: "", error: `file mime is ${f.rows[0].mime_type}, expected audio/*` };
  }
  const r = await transcribeAudio({ audioPath: join(WORKSPACE_DIR, f.rows[0].storage_path), language });
  if (isTranscribeErr(r)) {
    return { success: false, result: "", error: `${r.error}${r.hint ? " - " + r.hint : ""}` };
  }
  return { success: true, result: JSON.stringify({ text: r.text, provider: r.provider, duration_s: r.duration_s }) };
}

// Telegram outbound. The bot must already be running (TELEGRAM_BOT_TOKEN
// set + connected). chat_id must be a chat the bot has been added to.
async function dispatchTelegramSend(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const chatId = typeof input.chat_id === "string" ? input.chat_id : (typeof input.chat_id === "number" ? String(input.chat_id) : "");
  const text = typeof input.text === "string" ? input.text : "";
  const parseMode = typeof input.parse_mode === "string" ? input.parse_mode : undefined;
  if (!chatId) return { success: false, result: "", error: "chat_id is required" };
  if (!text) return { success: false, result: "", error: "text is required" };
  const token = config.TELEGRAM_BOT_TOKEN;
  if (!token) return { success: false, result: "", error: "TELEGRAM_BOT_TOKEN not configured" };
  try {
    const body: Record<string, unknown> = { chat_id: chatId, text };
    if (parseMode && parseMode !== "none") body.parse_mode = parseMode;
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await r.json() as { ok: boolean; result?: { message_id: number }; description?: string };
    if (!data.ok) return { success: false, result: "", error: data.description ?? `HTTP ${r.status}` };
    return { success: true, result: JSON.stringify({ message_id: data.result?.message_id, chat_id: chatId, sent: true }) };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

// Postgres read-only query. Strict guardrails: query must START with
// SELECT or WITH ... SELECT (so CTEs work), no semicolons inside the
// query body, no DDL/DML keywords, hard row cap.
async function dispatchPostgresQuery(input: ToolInput): Promise<{ success: boolean; result: string; error?: string }> {
  const sql = typeof input.query === "string" ? input.query.trim() : "";
  const params = Array.isArray(input.params) ? input.params : [];
  const limitIn = typeof input.limit === "number" ? Math.max(1, Math.min(1000, Math.floor(input.limit))) : 100;
  if (!sql) return { success: false, result: "", error: "query is required" };
  // Reject statements that aren't read-only. Strip a single trailing
  // semicolon if present, then look for any other ones (statement-
  // chaining is rejected - one query per call).
  const stripped = sql.replace(/;+\s*$/, "");
  if (stripped.includes(";")) return { success: false, result: "", error: "Multiple statements not allowed" };
  const upper = stripped.toUpperCase();
  if (!(upper.startsWith("SELECT") || upper.startsWith("WITH") || upper.startsWith("EXPLAIN"))) {
    return { success: false, result: "", error: "Only SELECT / WITH / EXPLAIN queries are allowed" };
  }
  // Banlist of mutating keywords. Defensive - postgres-level RLS
  // would be the right answer but isn't wired up; this is single-user.
  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|COPY)\b/.test(upper)) {
    return { success: false, result: "", error: "Mutating keyword detected - postgres_query is read-only" };
  }
  // Wrap in LIMIT if the user didn't specify one.
  const wrapped = /\bLIMIT\b/.test(upper) ? stripped : `${stripped} LIMIT ${limitIn}`;
  try {
    const r = await query(wrapped, params as unknown[]);
    return {
      success: true,
      result: JSON.stringify({
        rowCount: r.rowCount ?? r.rows.length,
        columns: r.fields?.map((f) => f.name) ?? [],
        rows: r.rows,
      }),
    };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

// Resolve a subtask_id parameter to NULL unless it points at a real
// subtasks row. Defensive against caller bugs (one shipped in the
// agent-runner - see commit 8bef673) that incorrectly pass a non-
// subtask UUID. The FK on tool_executions.subtask_id will reject any
// stale UUID; this resolver fails soft to NULL so a tool execution
// still gets logged.
async function resolveSubtaskId(subtaskId: string | undefined): Promise<string | null> {
  if (!subtaskId) return null;
  const r = await query<{ id: string }>("SELECT id FROM subtasks WHERE id = $1 LIMIT 1", [subtaskId]);
  return r.rows.length > 0 ? r.rows[0].id : null;
}

// Built-in permission pre-hook (registered first, below). Reproduces the prior
// inline per-assistant permission gate EXACTLY: bypassPermissions short-circuits
// to `continue` with no handler (matching the prior skipped lookup -> undefined
// handler -> dispatchTool); otherwise the same tool_permissions SQL decides
// `allowed`, and a miss returns the verbatim deny output. The resolved widget
// `handler` rides on the `continue` result so executeTool routes dispatch
// unchanged. (SQL + message moved verbatim from the former executeTool body.)
const permissionPreHook: PreToolHook = async (toolName, _input, context) => {
  if (context.bypassPermissions) {
    return { action: "continue" };
  }
  // Captured from the permission row so widget-backed tools (handler
  // 'widget:<slug>') can be routed to the widget invoker instead of the static
  // dispatch switch.
  const permResult = await query<{ allowed: boolean; handler: string }>(
    `SELECT tp.allowed, t.handler FROM tool_permissions tp
       JOIN tools t ON tp.tool_id = t.id
       WHERE tp.assistant_id = $1 AND t.name = $2`,
    [context.assistantId, toolName]
  );
  const permitted = permResult.rows.length > 0 && permResult.rows[0].allowed;
  if (!permitted) {
    return { action: "deny", output: { success: false, result: "", error: `Permission denied: assistant does not have access to tool '${toolName}'` } };
  }
  return { action: "continue", handler: permResult.rows[0]?.handler };
};
registerPreHook(permissionPreHook);

// Sentinel task id for off-DAG calls that carry no real task. fetchActiveRules
// binds ctx.taskId to a uuid column, so an empty string would be a cast error;
// the nil uuid matches no task-scoped rule (only `always`-scoped grants apply
// off-DAG in Phase 2a, as designed).
const NO_TASK_ID = "00000000-0000-0000-0000-000000000000";

// Built-in hard-limit pre-hook (registered AFTER permissionPreHook, below).
// Phase 2a: wires the previously-dead Tier-3 hard-limit detector into a
// deterministic deny/allow gate for every NON-DAG tool path. DAG subtasks carry
// a resolved (real-subtasks-row) subtaskId - executeTool resolves it before the
// pipeline - and are governed by the worker's approval+resume flow, so the gate
// stands down for them. Absolute categories (money/deletion/production/
// system_config) are denied; grant-able categories (messaging/publishing)
// require a standing trust grant. The gate does not consult bypassPermissions:
// the safety boundary is the orchestrated-task signal, not tool permissions.
const hardLimitPreHook: PreToolHook = async (toolName, input, context) => {
  // Orchestrated DAG path: a resolved subtaskId means the worker's approval+
  // resume flow owns this call. Stand down.
  if (context.subtaskId) {
    return { action: "continue" };
  }
  const call: ToolCall = {
    tool: toolName,
    description: `${toolName} ${JSON.stringify(input)}`,
  };
  const ctx: TaskContext = { taskId: context.taskId ?? NO_TASK_ID };
  const gate = await hardLimitGate(call, ctx);
  if (gate.decision === "allow") {
    return { action: "continue" };
  }
  if (gate.reason === "absolute") {
    return {
      action: "deny",
      output: {
        success: false,
        result: "",
        error: `Blocked: '${gate.category}' actions are not permitted outside an approved orchestrated task; there is no way to confirm here.`,
      },
    };
  }
  // reason === "no_grant"
  return {
    action: "deny",
    output: {
      success: false,
      result: "",
      error: `'${toolName}' (${gate.category}) needs a standing trust grant. Add an allow rule, then retry.`,
    },
  };
};
registerPreHook(hardLimitPreHook);

/** Test seam - exposes the hard-limit pre-hook for unit tests. */
export const _testing = { hardLimitPreHook };

/** Tools that read or act on the user's personal data. In a shared context
 *  (group chats where strangers can prompt the assistant) these must never
 *  run: memory and past conversations, email, calendar, location, the raw
 *  database, local files, code execution, and messaging on the user's
 *  behalf. Mirrors OpenClaw's "MEMORY.md only in the main session" rule. */
const PRIVATE_ONLY_TOOLS = new Set([
  "memory_search", "recall_search",
  "email_list_unread", "email_read", "email_search", "email_send", "email_reply",
  "calendar_list_events", "calendar_create_event", "calendar_update_event", "calendar_delete_event",
  "get_user_location", "postgres_query", "telegram_send_message",
  "file_read", "file_write", "file_list", "code_execute",
]);

async function resolveContextScope(context: ToolContext): Promise<"private" | "shared"> {
  if (context.contextScope) return context.contextScope;
  if (context.conversationId) {
    try {
      const r = await query<{ context_scope: string | null }>(
        "SELECT context_scope FROM conversations WHERE id = $1",
        [context.conversationId],
      );
      if (r.rows[0]?.context_scope === "shared") return "shared";
    } catch { /* column may not exist yet mid-migration - fail private */ }
  }
  return "private";
}

export async function executeTool(
  toolName: string,
  input: ToolInput,
  context: ToolContext
): Promise<ToolOutput> {
  const startTime = Date.now();

  // Memory boundary gate - runs before everything else so shared surfaces
  // can never touch personal-data tools regardless of assistant permissions.
  if (PRIVATE_ONLY_TOOLS.has(toolName)) {
    const scope = await resolveContextScope(context);
    if (scope === "shared") {
      const duration = Date.now() - startTime;
      await query(
        `INSERT INTO tool_executions (subtask_id, task_id, tool_name, input, error, duration_ms, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'failed')`,
        [null, context.taskId ?? null, toolName, JSON.stringify(input), "Blocked: shared context", duration]
      ).catch(() => { /* logging must not mask the denial */ });
      return {
        success: false,
        result: "",
        error: `${toolName} is unavailable here: this is a shared conversation (group chat), and tools that touch personal data (memory, email, calendar, files, database) only run in private sessions.`,
        duration_ms: duration,
      };
    }
  }

  // Resolve subtaskId to a real subtasks row (or NULL) up front, then thread the
  // resolved value into the hook pipeline's context so pre/post hooks see the
  // orchestrated-DAG-only signal (the hard-limit gate stands down only for a
  // real subtask). The same resolved id is reused for execution logging below,
  // so resolution still happens exactly once per call. Dispatch keeps the
  // original context (tool handlers see the unchanged value).
  const safeSubtaskId = await resolveSubtaskId(context.subtaskId);
  const hookContext: ToolContext = { ...context, subtaskId: safeSubtaskId ?? undefined };

  // Pre-hook pipeline. The per-assistant permission gate is the first built-in
  // pre-hook; the hard-limit gate is second. A `deny` short-circuits dispatch, a
  // `continue` threads the possibly mutated input and the resolved widget
  // handler forward.
  const pre = await runPreHooks(toolName, input, hookContext);

  if (pre.action === "deny") {
    const duration = Date.now() - startTime;
    // Log the denied execution (subtask_id already resolved above).
    await query(
      `INSERT INTO tool_executions (subtask_id, task_id, tool_name, input, error, duration_ms, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'failed')`,
      [safeSubtaskId, context.taskId ?? null, toolName, JSON.stringify(input), "Permission denied", duration]
    );
    return { ...pre.output, duration_ms: duration };
  }

  const dispatchInput = pre.input ?? input;
  const handler = pre.handler;

  // Execute. Widget-backed tools (handler 'widget:<slug>') are dispatched to
  // the widget invoker rather than the hardcoded switch, so a deployed widget
  // is invokable without a build-time case. The bypassPermissions path
  // (workflow executor) skips the handler lookup, so widgets are not yet
  // reachable that way; that returns a clean "Unknown tool" via dispatchTool,
  // not a crash, and is a documented Phase 1 limitation.
  const dispatched = handler?.startsWith("widget:")
    ? await invokeWidget(handler.slice("widget:".length), dispatchInput, context)
    : await dispatchTool(toolName, dispatchInput, context);

  // Post-hook pipeline (none registered yet -> identity fold). The final
  // duration_ms is stamped by executeTool below, so the placeholder here is
  // always overwritten.
  const result = await runPostHooks(toolName, dispatchInput, hookContext, { ...dispatched, duration_ms: 0 });
  const duration = Date.now() - startTime;

  // Log execution (subtask_id already resolved above).
  await query(
    `INSERT INTO tool_executions (subtask_id, task_id, tool_name, input, output, error, duration_ms, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      safeSubtaskId,
      context.taskId ?? null,
      toolName,
      JSON.stringify(dispatchInput),
      result.result || null,
      result.error || null,
      duration,
      result.success ? "completed" : "failed",
    ]
  );

  return { ...result, duration_ms: duration };
}

export async function getToolDefinitions(assistantId: string): Promise<ToolDefinition[]> {
  const result = await query<{ name: string; description: string; handler: string; config: Record<string, unknown> }>(
    `SELECT t.name, t.description, t.handler, t.config FROM tool_permissions tp
     JOIN tools t ON tp.tool_id = t.id
     WHERE tp.assistant_id = $1 AND tp.allowed = true AND t.enabled = true`,
    [assistantId]
  );

  return result.rows
    .map((row): ToolDefinition | undefined => {
      // Widget-backed tools are not in the static TOOL_DEFINITIONS map; their
      // schema is synthesized from manifest.inputs, copied into tools.config at
      // seed time (see routes/widgets.ts). Every non-widget row resolves through
      // the static map exactly as before, so orphan rows are still dropped.
      if (row.handler?.startsWith("widget:")) {
        const params =
          (row.config?.inputs as Record<string, unknown> | undefined) ??
          { type: "object", properties: {} };
        return { type: "function", function: { name: row.name, description: row.description, parameters: params } };
      }
      return TOOL_DEFINITIONS[row.name];
    })
    .filter((def): def is ToolDefinition => def !== undefined);
}
