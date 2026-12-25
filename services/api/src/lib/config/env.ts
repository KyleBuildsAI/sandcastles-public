/**
 * Validated configuration - the single source of truth for environment
 * config in the API service.
 *
 * Responsibilities:
 *   1. Hydrate defaults from config/sandcastles.yaml (via loader.ts) BEFORE
 *      reading process.env, so YAML-provided values are validated too. Env
 *      always wins over YAML (loader only fills unset keys).
 *   2. Validate the whole environment against a zod schema: required vars
 *      must be present and well-formed; optional secrets are format-checked
 *      only when set; tuning knobs are typed and defaulted.
 *   3. Fail fast. On any validation error the process prints EVERY offending
 *      variable (name + rule, never the value - values may embed secrets) and
 *      exits 1. No service limps along with missing or malformed config.
 *
 * Import this module for config instead of reading process.env directly:
 *   import { config } from "./lib/config/env.js";
 *   new Pool({ connectionString: config.DATABASE_URL });
 *
 * Test-safety: under a test runner (node --test / vitest / NODE_ENV=test, or
 * SC_SKIP_CONFIG_VALIDATION=1) validation still runs and reports, but never
 * calls process.exit, and `config` falls back to a lenient parse so imports
 * don't crash when a suite hasn't set every production var.
 */
import { z } from "zod";
import { loadConfig, type ConfigLoadResult } from "./loader.js";

// Hydrate YAML defaults into process.env first (env wins on conflict).
// Runs at module-evaluation time; index.ts imports this module first so the
// hydration happens before any other module reads process.env.
export const configLoadResult: ConfigLoadResult = loadConfig();

// ── env coercion helpers ─────────────────────────────────────────────────

/** Boolean from an env string: true/1/yes/on -> true; false/0/no/off/"" ->
 *  false. An unrecognized value is left as-is so z.boolean() reports it. */
function envBool(def: boolean) {
  return z.preprocess((v) => {
    if (v === undefined || v === "") return def;
    if (typeof v === "boolean") return v;
    const s = String(v).trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(s)) return true;
    if (["false", "0", "no", "off"].includes(s)) return false;
    return v;
  }, z.boolean());
}

/** Integer from an env string, with default and optional bounds. Empty ->
 *  default; non-numeric -> left as-is so z.number() reports it. */
function envInt(def: number, min?: number, max?: number) {
  let schema = z.number().int();
  if (min !== undefined) schema = schema.min(min);
  if (max !== undefined) schema = schema.max(max);
  return z.preprocess((v) => {
    if (v === undefined || v === "") return def;
    if (typeof v === "number") return v;
    const n = Number(v);
    return Number.isFinite(n) ? n : v;
  }, schema);
}

/** Optional secret/string: empty string is treated as "not set" (undefined).
 *  When a `pattern` is given it is enforced ONLY when the value is present. */
function optStr(pattern?: RegExp, message?: string) {
  return z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z
      .string()
      .min(1)
      .refine((v) => pattern === undefined || pattern.test(v), {
        message: message ?? "has an invalid format",
      })
      .optional(),
  );
}

// ── schema ───────────────────────────────────────────────────────────────

const schema = z.object({
  // Runtime
  NODE_ENV: z.enum(["production", "development", "test"]).default("production"),
  PORT: envInt(3000, 1, 65535),
  SERVICE_NAME: z.string().min(1).default("sandcastles-api"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  LOG_PROMPTS: envBool(false),
  WORKSPACE_DIR: z.string().min(1).default("/workspace"),

  // ── REQUIRED infrastructure (no default: missing or malformed => exit) ──
  DATABASE_URL: z
    .string({ error: "is required (Postgres connection string)" })
    .min(1, "is required")
    .refine((v) => /^postgres(ql)?:\/\//.test(v), {
      message: "must be a postgresql:// connection URL",
    }),
  REDIS_URL: z
    .string({ error: "is required (Redis connection string)" })
    .min(1, "is required")
    .refine((v) => /^rediss?:\/\//.test(v), {
      message: "must be a redis:// (or rediss://) connection URL",
    }),
  JWT_SECRET: z
    .string({ error: "is required (session signing secret)" })
    .min(32, "must be at least 32 characters (use a long random string)"),
  // Optional deploy-time admin credential: a bcrypt hash. Wins over the
  // database-stored password. Generate with:
  //   node -e "console.log(require('bcryptjs').hashSync(process.argv[1], 12))" 'your-password'
  ADMIN_PASSWORD_HASH: optStr(/^\$2[aby]\$/, "must be a bcrypt hash ($2b$...)"),
  LITELLM_API_KEY: z
    .string({ error: "is required (LiteLLM master key)" })
    .min(8, "must be at least 8 characters"),

  // Required-with-default infrastructure
  LITELLM_URL: z
    .string()
    .refine((v) => /^https?:\/\//.test(v), { message: "must be an http(s):// URL" })
    .default("http://localhost:4000"),
  SEARXNG_URL: optStr(/^https?:\/\//, "must be an http(s):// URL"),
  JWT_EXPIRY: z.string().min(1).default("never"),

  // Voice orchestrator: unset token disables its dedicated HTTP API.
  SANDY_VOICE_TOKEN: optStr(/^[A-Za-z0-9_-]{32,}$/, "must contain at least 32 URL-safe characters"),
  SANDY_CONTROL_TOKEN: optStr(/^[A-Za-z0-9_-]{32,}$/, "must contain at least 32 URL-safe characters"),
  SANDY_ACTION_PROVIDER_URL: z.preprocess(value => value === "" ? undefined : value, z.string().url().optional()),
  SANDY_ACTION_PROVIDER_TOKEN: optStr(/^[A-Za-z0-9_-]{32,}$/, "must contain at least 32 URL-safe characters"),
  SANDY_VOICE_ROUTER_MODEL: z.string().trim().min(1).default("claude-haiku"),
  SANDY_VOICE_JOBS_ENABLED: envBool(false),
  SANDY_VOICE_JOB_CONCURRENCY: envInt(2, 1, 8),
  SANDY_VOICE_JOB_TIMEOUT_SECONDS: envInt(1800, 10, 7200),
  SANDY_VOICE_WORKER_IMAGE: z.string().min(1).default("sandcastles-voice-worker:local"),
  SANDY_CODEX_AUTH_VOLUME: z.string().min(1).default("sandcastles-voice-codex"),
  SANDY_CLAUDE_AUTH_VOLUME: z.string().min(1).default("sandcastles-voice-claude"),
  SANDY_CLAUDE_MONTHLY_LIMIT_USD: z.coerce.number().finite().min(0).default(0),
  SANDY_CLAUDE_JOB_LIMIT_USD: z.coerce.number().finite().min(0.01).default(1),
  SANDY_CLAUDE_WARN_USD: z.coerce.number().finite().min(0).default(0),
  SANDY_VOICE_PROJECT_WORKERS: z.string().default("{}").refine(value => {
    try { return z.record(z.string(), z.enum(["codex","claude"])).safeParse(JSON.parse(value)).success; }
    catch { return false; }
  }, "must be a JSON object mapping project slugs to codex or claude"),

  // ── Optional secrets: format-checked only when present ──────────────────
  ANTHROPIC_API_KEY: optStr(/^sk-ant-/, "must start with 'sk-ant-'"),
  OPENAI_API_KEY: optStr(/^sk-/, "must start with 'sk-'"),
  OPENROUTER_API_KEY: optStr(/^sk-or-/, "must start with 'sk-or-'"),
  DEEPSEEK_API_KEY: optStr(/^sk-/, "must start with 'sk-'"),
  XAI_API_KEY: optStr(),
  GOOGLE_API_KEY: optStr(),
  BRAVE_API_KEY: optStr(),
  FIRECRAWL_API_KEY: optStr(),
  FIRECRAWL_API_KEY_BACKUP: optStr(),
  ELEVENLABS_API_KEY: optStr(),
  HIGGSFIELD_API_KEY_ID: optStr(),
  HIGGSFIELD_API_KEY_SECRET: optStr(),
  GITHUB_TOKEN: optStr(),
  SECRETS_ENC_KEY: optStr(/.{16,}/, "must be at least 16 characters when set"),
  TELEGRAM_BOT_TOKEN: optStr(/^\d{6,}:[A-Za-z0-9_-]{30,}$/, "must look like '<digits>:<token>' from BotFather"),
  SENTRY_DSN: optStr(/^https?:\/\/.+@.+\/.+$/, "must be a Sentry/GlitchTip DSN URL"),

  // Web Push (VAPID). Public key is public by design; private key is secret.
  // Both optional: push is disabled unless the pair is set.
  VAPID_PUBLIC_KEY: optStr(),
  VAPID_PRIVATE_KEY: optStr(),
  VAPID_SUBJECT: optStr(/^(mailto:|https?:\/\/)/, "must be a mailto: or http(s):// subject"),

  // Optional non-secret integrations
  GMAIL_ADDRESS: optStr(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, "must be an email address"),
  GMAIL_APP_PASSWORD: optStr(),
  GOOGLE_CALENDAR_ID: optStr(),
  GOOGLE_SERVICE_ACCOUNT_PATH: optStr(),
  PUBLIC_API_URL: optStr(/^https?:\/\//, "must be an http(s):// URL"),
  LM_STUDIO_BASE_URL: optStr(/^https?:\/\//, "must be an http(s):// URL"),
  EMBEDDING_MODEL: optStr(),
  DEFAULT_MODEL: z.string().min(1).default("claude-sonnet"),

  // Sandbox (code execution) - safety-relevant, so typed + bounded
  SANDBOX_NETWORK: z.enum(["none", "bridge", "host"]).default("none"),
  SANDBOX_MEMORY_MB: envInt(512, 64, 8192),
  SANDBOX_TIMEOUT_S: envInt(30, 1, 600),
});

export type AppConfig = z.infer<typeof schema>;

// ── parse + fail-fast ────────────────────────────────────────────────────

function isTestRuntime(): boolean {
  if (process.env.SC_SKIP_CONFIG_VALIDATION === "1") return true;
  if (process.env.NODE_ENV === "test") return true;
  if (process.env.VITEST) return true;
  // node:test sets NODE_TEST_CONTEXT in the test worker process.
  if (process.env.NODE_TEST_CONTEXT) return true;
  const argv = [...process.execArgv, ...process.argv];
  return argv.some((a) => a === "--test" || a.startsWith("--test="));
}

function reportAndExit(error: z.ZodError): never {
  // Name every offending variable and the rule it broke. NEVER print the
  // received value: connection strings and keys embed secrets.
  const lines = error.issues.map((issue) => {
    const name = issue.path.join(".") || "(root)";
    return `  - ${name}: ${issue.message}`;
  });
  const msg =
    "\n✖ Invalid configuration. Fix these environment variables (see .env.example), then restart:\n" +
    lines.join("\n") +
    "\n";
  process.stderr.write(msg);
  process.exit(1);
}

const parsed = schema.safeParse(process.env);

// Fail fast in real runtimes. Under a test runner, stay quiet and fall back to
// a lenient config so suites that haven't set every production var can import
// modules that read config.
if (!parsed.success && !isTestRuntime()) {
  reportAndExit(parsed.error);
}

/**
 * Validated, typed, frozen config. In production a failed parse has already
 * exited the process above, so this is always the validated data there. Under
 * a test runner it falls back to a lenient parse (defaults applied, missing
 * required vars left undefined) so importing modules don't crash.
 */
export const config: AppConfig = parsed.success
  ? Object.freeze(parsed.data)
  : Object.freeze(lenientParse());

function lenientParse(): AppConfig {
  // Test-only path: apply the schema with required fields relaxed so a suite
  // that didn't set every production var can still import modules.
  const lenient = schema.partial().safeParse(process.env);
  const base = lenient.success ? lenient.data : {};
  return {
    NODE_ENV: (process.env.NODE_ENV as AppConfig["NODE_ENV"]) ?? "test",
    PORT: 3000,
    SERVICE_NAME: process.env.SERVICE_NAME ?? "sandcastles-api",
    LOG_LEVEL: (process.env.LOG_LEVEL as AppConfig["LOG_LEVEL"]) ?? "info",
    LOG_PROMPTS: false,
    WORKSPACE_DIR: process.env.WORKSPACE_DIR ?? "/workspace",
    DATABASE_URL: process.env.DATABASE_URL ?? "",
    REDIS_URL: process.env.REDIS_URL ?? "",
    JWT_SECRET: process.env.JWT_SECRET ?? "",
    LITELLM_API_KEY: process.env.LITELLM_API_KEY ?? "",
    LITELLM_URL: process.env.LITELLM_URL ?? "http://localhost:4000",
    JWT_EXPIRY: process.env.JWT_EXPIRY ?? "never",
    DEFAULT_MODEL: process.env.DEFAULT_MODEL ?? "claude-sonnet",
    SANDBOX_NETWORK: (process.env.SANDBOX_NETWORK as AppConfig["SANDBOX_NETWORK"]) ?? "none",
    SANDBOX_MEMORY_MB: 512,
    SANDBOX_TIMEOUT_S: 30,
    ...base,
  } as AppConfig;
}

/**
 * Explicit re-validation entry point. index.ts calls this at the top of its
 * body so the fatal message is unmistakable in the boot log even though the
 * parse above already ran at import time. Idempotent.
 */
export function validateConfigOrExit(): void {
  const result = schema.safeParse(process.env);
  if (!result.success) reportAndExit(result.error);
}
