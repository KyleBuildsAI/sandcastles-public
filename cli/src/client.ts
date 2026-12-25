import { readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveApiUrl, shouldSkipTlsVerification } from "./config.js";

const TOKEN_DIR = join(homedir(), ".sandcastles");
const TOKEN_PATH = join(TOKEN_DIR, "token");

export function saveToken(token: string): void {
  mkdirSync(TOKEN_DIR, { recursive: true, mode: 0o700 });
  // C6: Restrict token file to owner-only read/write (0600).
  writeFileSync(TOKEN_PATH, token, { encoding: "utf-8", mode: 0o600 });
}

export function loadToken(): string | null {
  try {
    if (existsSync(TOKEN_PATH)) {
      return readFileSync(TOKEN_PATH, "utf-8").trim();
    }
  } catch { /* ignore */ }
  return null;
}

export function clearToken(): void {
  try {
    if (existsSync(TOKEN_PATH)) unlinkSync(TOKEN_PATH);
  } catch { /* ignore */ }
}

interface HealthResponse {
  status: "ok" | "error";
  timestamp?: string;
  service?: string;
  error?: string;
}

interface ChatResponse {
  response: string;
  conversation_id: string;
  task_id: string;
  model_used: string;
  assistant_id: string;
  assistant_slug: string;
  tokens: { input: number; output: number };
  latency_ms: number;
}

interface ErrorResponse {
  error: string;
  task_id?: string;
}

interface AssistantListItem {
  id: string;
  name: string;
  slug: string;
  description: string;
  model: string;
  is_default: boolean;
  enabled: boolean;
  routing_tier: string;
}

interface TaskSubmitResponse {
  task_id: string;
  status: string;
  conversation_id: string;
  message: string;
}

interface TaskStatusResponse {
  id: string;
  status: string;
  is_orchestrated: boolean;
  message: string;
  plan: { reasoning: string; subtasks: Array<{ key: string; description: string; assistant: string; depends_on: string[]; approval: unknown }> } | null;
  subtasks: Array<{
    key: string;
    description: string;
    assistant_slug: string;
    status: string;
    output: string | null;
    depends_on: string[];
    latency_ms: number | null;
  }>;
  result: string | null;
  approval_pending: {
    id: string;
    tier: number;
    category: string;
    summary: string;
    pin_required: boolean;
  } | null;
  conversation_id: string;
  model_used: string | null;
  created_at: string;
  completed_at: string | null;
}

interface TaskListItem {
  id: string;
  status: string;
  is_orchestrated: boolean;
  message: string;
  created_at: string;
  completed_at: string | null;
}

interface ApprovalItem {
  id: string;
  subtask_id: string;
  task_id: string;
  tier: number;
  category: string;
  summary: string;
  pin_required: boolean;
  created_at: string;
}

export class SandcastlesClient {
  private baseUrl: string;

  constructor(baseUrl?: string) {
    // Resolution order is centralized in config.ts: explicit override →
    // SANDCASTLES_API_URL env → ~/.sandcastles/config.json → localhost.
    this.baseUrl = resolveApiUrl(baseUrl);
    if (shouldSkipTlsVerification()) {
      // Lazy-init the global undici dispatcher only when we actually need to
      // accept self-signed certs. undici is bundled with Node ≥18.
      void this.installInsecureDispatcher();
    }
  }

  private async installInsecureDispatcher(): Promise<void> {
    // Set the env var first - Node's TLS layer honors it on every subsequent
    // handshake, including the bundled fetch. This is the native, dependency-
    // free path. We then opportunistically try the standalone `undici` package
    // for finer-grained control if it happens to be installed.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      // @ts-expect-error - undici types not installed; package is optional
      const undici = await import("undici");
      undici.setGlobalDispatcher(new undici.Agent({ connect: { rejectUnauthorized: false } }));
    } catch { /* undici package not installed - env var fallback covers it */ }
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    const token = loadToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    return headers;
  }

  private handleAuthError(status: number, msg: string): never {
    if (status === 401) {
      throw Object.assign(new Error("Session expired. Run 'sandcastles login' to re-authenticate."), { statusCode: 401 });
    }
    throw Object.assign(new Error(msg), { statusCode: status });
  }

  // --- Health (public, no auth) ---
  async getHealth(): Promise<HealthResponse> { return this.get<HealthResponse>("/health"); }
  async getHealthDb(): Promise<HealthResponse> { return this.get<HealthResponse>("/health/db"); }
  async getHealthRedis(): Promise<HealthResponse> { return this.get<HealthResponse>("/health/redis"); }
  async getHealthLlm(): Promise<HealthResponse> { return this.get<HealthResponse>("/health/llm"); }

  // --- Auth ---
  async login(pin: string): Promise<{ token: string; expires_in: string }> {
    return this.post<{ token: string; expires_in: string }>("/v1/auth/login", { pin });
  }

  async verifyToken(): Promise<{ valid: boolean; expires_at: string }> {
    return this.post<{ valid: boolean; expires_at: string }>("/v1/auth/verify", {});
  }

  /** Whether the server enforces PIN auth. Public endpoint (no token needed),
   *  so the CLI can decide up front whether to prompt for a PIN at all. */
  async authStatus(): Promise<{ authEnabled: boolean; authRequired: boolean }> {
    return this.get<{ authEnabled: boolean; authRequired: boolean }>("/v1/auth/status");
  }

  // --- Assistants ---
  async getAssistants(includeDisabled?: boolean): Promise<{ assistants: AssistantListItem[] }> {
    const qs = includeDisabled ? "?include_disabled=true" : "";
    return this.get<{ assistants: AssistantListItem[] }>(`/v1/assistants${qs}`);
  }

  async getAssistant(slug: string): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>(`/v1/assistants/${slug}`);
  }

  async deleteAssistant(slug: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.baseUrl}/v1/assistants/${slug}`, {
      method: "DELETE",
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as ErrorResponse;
      this.handleAuthError(response.status, err.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<Record<string, unknown>>;
  }

  async enableAssistant(slug: string): Promise<Record<string, unknown>> {
    return this.postJson<Record<string, unknown>>(`/v1/assistants/${slug}/enable`, {});
  }

  // --- Chat ---
  // privacy: "required" pins routing to the local workstation (UI label
  // "Private"); "preferred" or absent leaves the routing engine free to
  // use cloud (UI label "Standard"). The wire field is the same one
  // every interface produces - no interface-specific code in the API.
  async chat(
    message: string,
    options?: { model?: string; conversationId?: string; assistant?: string; mode?: "plan" | "act"; privacy?: "required" | "preferred" }
  ): Promise<ChatResponse> {
    const body: Record<string, string> = { message };
    if (options?.model) body.model = options.model;
    if (options?.conversationId) body.conversation_id = options.conversationId;
    if (options?.assistant) body.assistant = options.assistant;
    if (options?.mode) body.mode = options.mode;
    if (options?.privacy) body.privacy = options.privacy;
    return this.post<ChatResponse>("/v1/chat", body);
  }

  // --- Workstation status (Layer 16 / Prompt 1) ---
  async getWorkstationStatus(): Promise<{ available: boolean; reason: string | null; lastChecked: string; loadedModels: string[] }> {
    return this.get<{ available: boolean; reason: string | null; lastChecked: string; loadedModels: string[] }>("/v1/workstation/status");
  }

  // --- Tasks ---
  async submitTask(message: string, options?: { assistant?: string; conversationId?: string }): Promise<TaskSubmitResponse> {
    const body: Record<string, string> = { message };
    if (options?.assistant) body.assistant = options.assistant;
    if (options?.conversationId) body.conversation_id = options.conversationId;
    return this.post<TaskSubmitResponse>("/v1/tasks", body, 202);
  }

  async getTaskStatus(taskId: string): Promise<TaskStatusResponse> {
    return this.get<TaskStatusResponse>(`/v1/tasks/${taskId}`);
  }

  async listTasks(limit?: number, offset?: number): Promise<{ tasks: TaskListItem[]; total: number }> {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set("limit", String(limit));
    if (offset !== undefined) params.set("offset", String(offset));
    const qs = params.toString();
    return this.get<{ tasks: TaskListItem[]; total: number }>(`/v1/tasks${qs ? `?${qs}` : ""}`);
  }

  // --- Approvals ---
  async getPendingApprovals(): Promise<{ approvals: ApprovalItem[] }> {
    return this.get<{ approvals: ApprovalItem[] }>("/v1/approvals/pending");
  }

  async resolveApproval(id: string, decision: "approved" | "rejected", pin?: string): Promise<{ status: string; subtask_id: string; message: string }> {
    const body: Record<string, string> = { decision };
    if (pin) body.pin = pin;
    return this.post<{ status: string; subtask_id: string; message: string }>(`/v1/approvals/${id}`, body);
  }

  async setPin(newPin: string, currentPin?: string): Promise<{ message: string }> {
    const body: Record<string, string> = currentPin
      ? { current_pin: currentPin, new_pin: newPin }
      : { pin: newPin };
    return this.post<{ message: string }>("/v1/config/pin", body);
  }

  async getPinStatus(): Promise<{ configured: boolean }> {
    return this.get<{ configured: boolean }>("/v1/config/pin/status");
  }

  async getCost(period?: string): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>(`/v1/cost?period=${period ?? "day"}`);
  }

  async getModels(): Promise<{ models: Array<{ name: string; tier: string; input_cost_per_million: number; output_cost_per_million: number; enabled: boolean }> }> {
    return this.get("/v1/models");
  }

  async getIntegrations(): Promise<{ integrations: Array<{ display_name: string; status: string; tools: Array<{ name: string }> }> }> {
    return this.get("/v1/integrations");
  }

  // --- Facts + Core Memory + Projects ---
  async getFacts(params?: { q?: string }): Promise<{ facts: Array<{ subject: string; predicate: string; object: string; confidence: number }> }> {
    const qs = params?.q ? `?q=${encodeURIComponent(params.q)}` : "?limit=20";
    return this.get(`/v1/facts${qs}`);
  }

  async getCoreMemoryItems(): Promise<{ items: Array<{ key: string; value: string; category: string }> }> {
    return this.get("/v1/memory/core");
  }

  async setCoreMemoryItem(key: string, value: string, category?: string): Promise<unknown> {
    return this.postJson("/v1/memory/core", { key, value, category });
  }

  async deleteCoreMemoryItem(key: string): Promise<unknown> {
    const response = await fetch(`${this.baseUrl}/v1/memory/core/${key}`, { method: "DELETE", headers: this.authHeaders() });
    if (!response.ok) { const err = await response.json().catch(() => ({})) as { error?: string }; throw new Error(err.error ?? `HTTP ${response.status}`); }
    return response.json();
  }

  async getProjectsList(): Promise<{ projects: Array<{ name: string; slug: string; description: string | null; memory_scope: string }> }> {
    return this.get("/v1/projects");
  }

  async createProject(data: { name: string; slug: string; description?: string }): Promise<unknown> {
    return this.postJson("/v1/projects", data);
  }

  // --- Observability ---
  async getLogs(params?: { level?: string; component?: string; taskId?: string; limit?: number }): Promise<{ entries: Array<{ id: string; level: string; component: string; message: string; task_id: string | null; created_at: string }>; total: number }> {
    const qs = new URLSearchParams();
    if (params?.level) qs.set("level", params.level);
    if (params?.component) qs.set("component", params.component);
    if (params?.taskId) qs.set("task_id", params.taskId);
    qs.set("limit", String(params?.limit ?? 50));
    return this.get(`/v1/logs?${qs.toString()}`);
  }

  async getMetrics(period?: string): Promise<{
    period: string;
    tasks: { total: number; completed: number; failed: number; success_rate: number; avg_latency_ms: number };
    cost: { total_usd: number; avg_per_task: number };
    models: Array<{ name: string; calls: number; avg_latency_ms: number; cost_usd: number; error_rate: number }>;
    assistants: Array<{ slug: string; tasks: number; success_rate: number; cost_usd: number }>;
    tools: Array<{ name: string; executions: number; success_rate: number; avg_duration_ms: number }>;
    errors: { total: number; by_component: Record<string, number>; top_categories: Array<{ category: string; count: number }> };
  }> {
    return this.get(`/v1/metrics?period=${period ?? "day"}`);
  }

  async getReports(): Promise<{ reports: Array<{ id: string; report_type: string; period_start: string; period_end: string; summary: string; created_at: string }>; total: number }> {
    return this.get("/v1/reports");
  }

  async generateReport(): Promise<{ id: string; summary: string; data: unknown }> {
    return this.postJson("/v1/reports/generate", {});
  }

  // --- Experiments ---
  async getExperiments(status?: string): Promise<{ experiments: Array<{ id: string; name: string; experiment_type: string; target: string; status: string; traffic_split: number; min_samples: number; results: { a: { samples: number; success_rate: number; avg_latency_ms: number; avg_cost_usd: number }; b: { samples: number; success_rate: number; avg_latency_ms: number; avg_cost_usd: number }; recommendation: string } | null; winner: string | null; created_at: string }>; total: number }> {
    const qs = status ? `?status=${status}` : "";
    return this.get(`/v1/experiments${qs}`);
  }

  async getExperiment(id: string): Promise<Record<string, unknown>> {
    return this.get(`/v1/experiments/${id}`);
  }

  async promoteExperiment(id: string, winner: string): Promise<{ status: string; winner: string }> {
    return this.postJson(`/v1/experiments/${id}/promote`, { winner });
  }

  async revertExperiment(id: string): Promise<{ status: string }> {
    return this.postJson(`/v1/experiments/${id}/revert`, {});
  }

  // --- AutoSkill ---
  async getAutoskillCandidates(status?: string): Promise<{ candidates: Array<{ id: string; name: string; slug: string; description: string; status: string; test_passed: boolean | null; category: string | null; pattern: { task_count: number; pattern_description: string | null }; created_at: string }>; total: number }> {
    const qs = status ? `?status=${status}` : "";
    return this.get(`/v1/autoskill/candidates${qs}`);
  }

  async getAutoskillPatterns(): Promise<{ patterns: Array<{ id: string; pattern_description: string | null; task_count: number; status: string; created_at: string }>; total: number }> {
    return this.get("/v1/autoskill/patterns");
  }

  async approveAutoskillCandidate(id: string): Promise<{ status: string; message: string }> {
    return this.postJson(`/v1/autoskill/candidates/${id}/approve`, {});
  }

  async rejectAutoskillCandidate(id: string, reason?: string): Promise<{ status: string; message: string }> {
    return this.postJson(`/v1/autoskill/candidates/${id}/reject`, { reason });
  }

  // --- Tools ---
  async getTools(): Promise<{ tools: Array<{ name: string; description: string; enabled: boolean }> }> {
    return this.get<{ tools: Array<{ name: string; description: string; enabled: boolean }> }>("/v1/tools");
  }

  async executeTool(name: string, input: Record<string, unknown>, assistant: string): Promise<{ success: boolean; result: string; error?: string; duration_ms: number }> {
    return this.postJson<{ success: boolean; result: string; error?: string; duration_ms: number }>(`/v1/tools/${name}/execute`, { input, assistant });
  }

  // --- Skills ---
  async getSkills(): Promise<{ skills: Array<{ slug: string; name: string; description: string; category: string | null; required_tools: string[]; version: number }> }> {
    return this.get<{ skills: Array<{ slug: string; name: string; description: string; category: string | null; required_tools: string[]; version: number }> }>("/v1/skills");
  }

  async getSkillDetail(slug: string): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>(`/v1/skills/${slug}`);
  }

  async deleteSkill(slug: string): Promise<{ deleted: boolean; slug: string }> {
    const response = await fetch(`${this.baseUrl}/v1/skills/${slug}`, {
      method: "DELETE",
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as ErrorResponse;
      this.handleAuthError(response.status, err.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<{ deleted: boolean; slug: string }>;
  }

  async searchSkills(q: string): Promise<{ results: Array<{ slug: string; name: string; description: string }> }> {
    return this.get<{ results: Array<{ slug: string; name: string; description: string }> }>(`/v1/skills/search?q=${encodeURIComponent(q)}`);
  }

  // --- Schedules ---
  async listSchedules(): Promise<{ schedules: Array<{ id: string; name: string; description: string | null; cron: string; timezone: string; prompt: string; enabled: boolean; last_run_at: string | null; next_run_at: string | null; run_count: number; assistant_id: string | null; project_id: string | null }> }> {
    return this.get("/v1/schedules");
  }

  async getSchedule(id: string): Promise<{ schedule: Record<string, unknown>; recent_runs: Array<{ id: string; status: string; created_at: string; completed_at: string | null }> }> {
    return this.get(`/v1/schedules/${id}`);
  }

  async createSchedule(body: { name: string; cron: string; prompt: string; description?: string; timezone?: string; assistant_id?: string; project_id?: string; enabled?: boolean }): Promise<Record<string, unknown>> {
    return this.postJson("/v1/schedules", body);
  }

  async deleteSchedule(id: string): Promise<{ deleted: boolean; id: string }> {
    const response = await fetch(`${this.baseUrl}/v1/schedules/${id}`, {
      method: "DELETE",
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as ErrorResponse;
      this.handleAuthError(response.status, err.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<{ deleted: boolean; id: string }>;
  }

  async enableSchedule(id: string): Promise<Record<string, unknown>> {
    return this.postJson(`/v1/schedules/${id}/enable`, {});
  }

  async disableSchedule(id: string): Promise<Record<string, unknown>> {
    return this.postJson(`/v1/schedules/${id}/disable`, {});
  }

  async runScheduleNow(id: string): Promise<{ ok: boolean; task_id: string }> {
    return this.postJson(`/v1/schedules/${id}/run-now`, {});
  }

  // --- Memory ---
  async searchMemory(q: string, limit?: number): Promise<{ results: Array<{ task_id: string; message: string; result: string | null; score: number; created_at: string }>; search_mode: string }> {
    const params = new URLSearchParams({ q });
    if (limit) params.set("limit", String(limit));
    return this.get(`/v1/memory/search?${params.toString()}`);
  }

  // --- MCP ---
  async listMcpServers(category?: string, enabled?: boolean): Promise<{ servers: Array<{ id: string; name: string; description: string; category: string; transport: string; install_command: string; source_url: string | null; enabled: boolean; status: string }> }> {
    const params = new URLSearchParams();
    if (category) params.set("category", category);
    if (enabled !== undefined) params.set("enabled", String(enabled));
    return this.get(`/v1/mcp?${params.toString()}`);
  }
  async enableMcpServer(id: string): Promise<Record<string, unknown>> {
    return this.postJson(`/v1/mcp/${id}/enable`, {});
  }
  async disableMcpServer(id: string): Promise<Record<string, unknown>> {
    return this.postJson(`/v1/mcp/${id}/disable`, {});
  }

  // --- WebSocket ---
  // C4: Token sent as first message after connect, not in the URL.
  connectWebSocket(onEvent: (event: Record<string, unknown>) => void): { close: () => void } | null {
    const token = loadToken();
    if (!token) return null;
    const wsUrl = this.baseUrl.replace(/^http/, "ws") + "/ws";
    try {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => { ws.send(JSON.stringify({ type: "auth", token })); };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.type === "auth_ok") return;
          onEvent(msg);
        } catch { /* intentionally empty: ignore parse errors */ }
      };
      ws.onerror = () => { /* intentionally empty: silent reconnect handled by caller */ };
      return { close: () => ws.close() };
    } catch {
      // fire-and-forget
      return null;
    }
  }

  // --- Private HTTP helpers ---
  private async get<T>(path: string): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, { headers: this.authHeaders() });
    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as ErrorResponse;
      this.handleAuthError(response.status, err.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<T>;
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.authHeaders() },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as ErrorResponse;
      this.handleAuthError(response.status, err.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<T>;
  }

  private async post<T>(path: string, body: Record<string, string>, expectedStatus?: number): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.authHeaders() },
      body: JSON.stringify(body),
    });
    const ok = expectedStatus ? response.status === expectedStatus : response.ok;
    if (!ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as ErrorResponse;
      this.handleAuthError(response.status, err.error ?? `HTTP ${response.status}`);
    }
    return response.json() as Promise<T>;
  }
}
