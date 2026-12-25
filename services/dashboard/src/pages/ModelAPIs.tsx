import { useState, useMemo } from "react"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Search, ExternalLink, ChevronDown, ChevronRight,
  Bot, Brain, Eye, Code, MessageSquare, Image, Mic,
  FileText, Wrench, Shield, Zap, Database, Globe, Sparkles, Cpu,
} from "../components/lucide"

// ===== Types =====

interface APICapability {
  name: string
  slug: string
  description: string
  snippet: string
  models: string[]
  tier: "free" | "standard" | "premium"
  docs: string
}

interface AIProvider {
  name: string
  slug: string
  icon: React.ReactNode
  color: string
  description: string
  baseUrl: string
  docsUrl: string
  capabilities: APICapability[]
  /** Whether this provider's API key/URL is configured in THIS instance.
   *  Set at render from GET /v1/model-apis/status; undefined until loaded. */
  connected?: boolean
}

// ===== Data =====

const providers: AIProvider[] = [
  {
    name: "Anthropic", slug: "anthropic",
    icon: <Bot size={22} className="text-orange-400" />, color: "border-orange-500",
    description: "Claude models, strong at reasoning, coding, and working with long documents.",
    baseUrl: "https://api.anthropic.com", docsUrl: "https://docs.anthropic.com",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Send messages and get intelligent written replies, with full conversation memory and system instructions you control.", snippet: `const response = await anthropic.messages.create({\n  model: "claude-sonnet-4-20250514",\n  max_tokens: 8192,\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-haiku-4-5-20251001"], tier: "standard", docs: "https://docs.anthropic.com/en/api/messages" },
      { name: "Extended Thinking", slug: "thinking", description: "The model reasons through complex problems step by step before answering, for more careful, accurate results.", snippet: `const response = await anthropic.messages.create({\n  model: "claude-sonnet-4-20250514",\n  max_tokens: 16000,\n  thinking: { type: "enabled", budget_tokens: 10000 },\n  messages: [{ role: "user", content: "Solve this step by step" }]\n})`, models: ["claude-opus-4-20250514", "claude-sonnet-4-20250514"], tier: "standard", docs: "https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking" },
      { name: "Tool Use", slug: "tools", description: "Let the model call your own tools and services to fetch data, take actions, and complete multi-step tasks.", snippet: `const response = await anthropic.messages.create({\n  model: "claude-sonnet-4-20250514",\n  tools: [{\n    name: "get_weather",\n    description: "Get weather for a location",\n    input_schema: { type: "object", properties: { city: { type: "string" } } }\n  }],\n  messages: [{ role: "user", content: "Weather in LA?" }]\n})`, models: ["claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-haiku-4-5-20251001"], tier: "standard", docs: "https://docs.anthropic.com/en/docs/build-with-claude/tool-use" },
      { name: "Vision", slug: "vision", description: "Analyze images to read text, describe what's shown, or answer questions about a picture.", snippet: `const response = await anthropic.messages.create({\n  model: "claude-sonnet-4-20250514",\n  messages: [{\n    role: "user",\n    content: [\n      { type: "image", source: { type: "base64", media_type: "image/png", data: base64 } },\n      { type: "text", text: "Describe this image" }\n    ]\n  }]\n})`, models: ["claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-haiku-4-5-20251001"], tier: "standard", docs: "https://docs.anthropic.com/en/docs/build-with-claude/vision" },
      { name: "Computer Use", slug: "computer-use", description: "The model controls a virtual desktop, clicking, typing, and navigating apps to automate real workflows.", snippet: `const response = await anthropic.messages.create({\n  model: "claude-sonnet-4-20250514",\n  tools: [{ type: "computer_20250124", name: "computer",\n    display_width_px: 1024, display_height_px: 768 }],\n  messages: [{ role: "user", content: "Open the browser and search for AI news" }]\n})`, models: ["claude-sonnet-4-20250514"], tier: "premium", docs: "https://docs.anthropic.com/en/docs/agents-and-tools/computer-use" },
      { name: "Batch API", slug: "batch", description: "Submit large volumes of requests at once and get the results back later at roughly half the cost.", snippet: `const batch = await anthropic.messages.batches.create({\n  requests: items.map((item, i) => ({\n    custom_id: \`req-\${i}\`,\n    params: { model: "claude-haiku-4-5-20251001", max_tokens: 1024,\n      messages: [{ role: "user", content: item }] }\n  }))\n})`, models: ["claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-haiku-4-5-20251001"], tier: "standard", docs: "https://docs.anthropic.com/en/docs/build-with-claude/batch-processing" },
      { name: "Prompt Caching", slug: "caching", description: "Reuse long system instructions across requests to cut both response time and cost significantly.", snippet: `const response = await anthropic.messages.create({\n  model: "claude-sonnet-4-20250514",\n  system: [{ type: "text", text: longSystemPrompt,\n    cache_control: { type: "ephemeral" } }],\n  messages: [{ role: "user", content: "Quick question" }]\n})`, models: ["claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-haiku-4-5-20251001"], tier: "standard", docs: "https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching" },
      { name: "MCP (Model Context Protocol)", slug: "mcp", description: "Connect the model to your own data and tools through a standard, plug-in style protocol.", snippet: `// MCP server provides tools + resources\nconst server = new McpServer({ name: "my-server" })\nserver.tool("query_db", { sql: z.string() },\n  async ({ sql }) => ({ content: [{ type: "text", text: results }] })\n)`, models: ["claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-haiku-4-5-20251001"], tier: "standard", docs: "https://modelcontextprotocol.io" },
    ],
  },
  {
    name: "OpenAI", slug: "openai",
    icon: <Sparkles size={22} className="text-green-400" />, color: "border-green-500",
    description: "GPT and o-series models, versatile across text, images, audio, and code.",
    baseUrl: "https://api.openai.com/v1", docsUrl: "https://platform.openai.com/docs",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Hold multi-turn conversations with system instructions, tool calling, and streaming responses.", snippet: `const response = await openai.chat.completions.create({\n  model: "gpt-4o",\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["gpt-4o", "gpt-4o-mini", "o3", "o4-mini"], tier: "standard", docs: "https://platform.openai.com/docs/api-reference/chat" },
      { name: "Image Generation", slug: "images", description: "Create and edit images from a written description.", snippet: `const response = await openai.images.generate({\n  model: "gpt-image-1",\n  prompt: "A futuristic city at sunset",\n  size: "1024x1024"\n})`, models: ["gpt-image-1", "dall-e-3"], tier: "premium", docs: "https://platform.openai.com/docs/api-reference/images" },
      { name: "Text-to-Speech", slug: "tts", description: "Convert text into natural, human-sounding speech across many voices and languages.", snippet: `const audio = await openai.audio.speech.create({\n  model: "tts-1-hd",\n  voice: "nova",\n  input: "Hello, welcome to SandCastles"\n})`, models: ["tts-1", "tts-1-hd"], tier: "standard", docs: "https://platform.openai.com/docs/api-reference/audio/createSpeech" },
      { name: "Speech-to-Text", slug: "stt", description: "Transcribe audio into text, complete with timestamps and speaker labels.", snippet: `const transcription = await openai.audio.transcriptions.create({\n  model: "whisper-1",\n  file: fs.createReadStream("audio.mp3")\n})`, models: ["whisper-1", "gpt-4o-transcribe"], tier: "standard", docs: "https://platform.openai.com/docs/api-reference/audio/createTranscription" },
      { name: "Embeddings", slug: "embeddings", description: "Convert text into numerical vectors that power semantic search, recommendations, and clustering.", snippet: `const embedding = await openai.embeddings.create({\n  model: "text-embedding-3-small",\n  input: "Search query text"\n})`, models: ["text-embedding-3-small", "text-embedding-3-large"], tier: "free", docs: "https://platform.openai.com/docs/api-reference/embeddings" },
      { name: "Function Calling", slug: "functions", description: "Let the model call your own functions and return clean, structured data instead of plain text.", snippet: `const response = await openai.chat.completions.create({\n  model: "gpt-4o",\n  tools: [{ type: "function", function: {\n    name: "search", description: "Search the web",\n    parameters: { type: "object", properties: { query: { type: "string" } } }\n  }}],\n  messages: [{ role: "user", content: "Find AI news" }]\n})`, models: ["gpt-4o", "gpt-4o-mini", "o3", "o4-mini"], tier: "standard", docs: "https://platform.openai.com/docs/guides/function-calling" },
      { name: "Responses API", slug: "responses", description: "An assistant that keeps track of context and can search the web, run code, and read your files.", snippet: `const response = await openai.responses.create({\n  model: "gpt-4o",\n  tools: [{ type: "web_search_preview" }],\n  input: "What happened in AI today?"\n})`, models: ["gpt-4o", "gpt-4o-mini", "o3", "o4-mini"], tier: "standard", docs: "https://platform.openai.com/docs/api-reference/responses" },
    ],
  },
  {
    name: "Google", slug: "google",
    icon: <Globe size={22} className="text-sc-accent" />, color: "border-sc-accent",
    description: "Gemini models, with strong multimodal skills and very large context windows.",
    baseUrl: "https://generativelanguage.googleapis.com", docsUrl: "https://ai.google.dev/docs",
    capabilities: [
      { name: "Generate Content", slug: "generate", description: "Generate text and hold multi-turn conversations with Gemini, with system instructions and streaming.", snippet: `const model = genAI.getGenerativeModel({ model: "gemini-2.5-pro" })\nconst result = await model.generateContent("Explain quantum computing")`, models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash"], tier: "standard", docs: "https://ai.google.dev/gemini-api/docs/text-generation" },
      { name: "Multimodal Input", slug: "multimodal", description: "Process text, images, audio, video, and PDFs together in a single request.", snippet: `const result = await model.generateContent([\n  "Describe this video",\n  { fileData: { mimeType: "video/mp4", fileUri: uploadedUri } }\n])`, models: ["gemini-2.5-pro", "gemini-2.5-flash"], tier: "standard", docs: "https://ai.google.dev/gemini-api/docs/vision" },
      { name: "Code Execution", slug: "code-exec", description: "The model writes and runs code in a secure sandbox to compute exact answers.", snippet: `const model = genAI.getGenerativeModel({\n  model: "gemini-2.5-pro",\n  tools: [{ codeExecution: {} }]\n})\nconst result = await model.generateContent("Calculate the first 20 primes")`, models: ["gemini-2.5-pro", "gemini-2.5-flash"], tier: "standard", docs: "https://ai.google.dev/gemini-api/docs/code-execution" },
      { name: "Grounding (Search)", slug: "grounding", description: "Ground answers in live Google Search results for current, factual responses.", snippet: `const model = genAI.getGenerativeModel({\n  model: "gemini-2.5-flash",\n  tools: [{ googleSearch: {} }]\n})\nconst result = await model.generateContent("Latest AI news today")`, models: ["gemini-2.5-pro", "gemini-2.5-flash"], tier: "standard", docs: "https://ai.google.dev/gemini-api/docs/grounding" },
      { name: "Long Context (1M+)", slug: "long-context", description: "Handle up to a million tokens in one request, enough for entire codebases, long books, or hours of video.", snippet: `const model = genAI.getGenerativeModel({ model: "gemini-2.5-pro" })\n// Upload large file first\nconst file = await fileManager.uploadFile("large-codebase.zip")\nconst result = await model.generateContent([\n  "Analyze this codebase for security issues",\n  { fileData: { fileUri: file.uri, mimeType: file.mimeType } }\n])`, models: ["gemini-2.5-pro"], tier: "premium", docs: "https://ai.google.dev/gemini-api/docs/long-context" },
    ],
  },
  {
    name: "Mistral", slug: "mistral",
    icon: <Zap size={22} className="text-amber-400" />, color: "border-amber-500",
    description: "Open-weight and commercial models, with fast responses and strong multilingual support.",
    baseUrl: "https://api.mistral.ai/v1", docsUrl: "https://docs.mistral.ai",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Generate text and hold conversations, with tool calling, JSON output, and system prompts.", snippet: `const response = await mistral.chat.complete({\n  model: "mistral-large-latest",\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["mistral-large", "mistral-medium", "mistral-small", "codestral"], tier: "standard", docs: "https://docs.mistral.ai/api/#tag/chat" },
      { name: "Code Generation", slug: "code", description: "Codestral is a model built specifically for writing, completing, and explaining code.", snippet: `const response = await mistral.chat.complete({\n  model: "codestral-latest",\n  messages: [{ role: "user", content: "Write a Redis cache wrapper in TypeScript" }]\n})`, models: ["codestral"], tier: "standard", docs: "https://docs.mistral.ai/capabilities/code_generation" },
      { name: "Embeddings", slug: "embeddings", description: "Turn text in many languages into vectors for search, clustering, and retrieval.", snippet: `const response = await mistral.embeddings.create({\n  model: "mistral-embed",\n  inputs: ["Search query"]\n})`, models: ["mistral-embed"], tier: "free", docs: "https://docs.mistral.ai/capabilities/embeddings" },
      { name: "Agents API", slug: "agents", description: "Deploy persistent agents with their own tools, knowledge, and conversation history.", snippet: `const agent = await mistral.agents.create({\n  model: "mistral-large-latest",\n  name: "Research Agent",\n  instructions: "You are a research assistant",\n  tools: [{ type: "web_search" }]\n})`, models: ["mistral-large", "mistral-medium"], tier: "premium", docs: "https://docs.mistral.ai/capabilities/agents" },
    ],
  },
  {
    name: "xAI", slug: "xai",
    icon: <Brain size={22} className="text-sky-400" />, color: "border-sky-500",
    description: "Grok models, with real-time knowledge, candid responses, and strong reasoning.",
    baseUrl: "https://api.x.ai/v1", docsUrl: "https://docs.x.ai",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Chat with Grok, drawing on real-time knowledge from X (Twitter).", snippet: `const response = await fetch("https://api.x.ai/v1/chat/completions", {\n  method: "POST",\n  headers: { Authorization: "Bearer " + XAI_KEY },\n  body: JSON.stringify({\n    model: "grok-3",\n    messages: [{ role: "user", content: "What's trending right now?" }]\n  })\n})`, models: ["grok-3", "grok-3-mini", "grok-2"], tier: "standard", docs: "https://docs.x.ai/docs" },
      { name: "Vision", slug: "vision", description: "Understand and describe the contents of an image with Grok's vision models.", snippet: `const response = await fetch("https://api.x.ai/v1/chat/completions", {\n  method: "POST",\n  headers: { Authorization: "Bearer " + XAI_KEY },\n  body: JSON.stringify({\n    model: "grok-3",\n    messages: [{ role: "user", content: [\n      { type: "image_url", image_url: { url: imageUrl } },\n      { type: "text", text: "What's in this image?" }\n    ]}]\n  })\n})`, models: ["grok-3", "grok-2"], tier: "standard", docs: "https://docs.x.ai/docs" },
    ],
  },
  {
    name: "Cohere", slug: "cohere",
    icon: <Database size={22} className="text-purple-400" />, color: "border-purple-500",
    description: "Enterprise AI focused on document Q&A, search, and multilingual text.",
    baseUrl: "https://api.cohere.com/v2", docsUrl: "https://docs.cohere.com",
    capabilities: [
      { name: "Chat", slug: "chat", description: "Ask questions grounded in your own documents and get answers that cite their sources.", snippet: `const response = await cohere.chat({\n  model: "command-a",\n  messages: [{ role: "user", content: "Summarize this document" }],\n  documents: [{ title: "Report", text: docText }]\n})`, models: ["command-a", "command-r-plus", "command-r"], tier: "standard", docs: "https://docs.cohere.com/reference/chat" },
      { name: "Embed", slug: "embed", description: "Convert text across 100+ languages into vectors for search and classification.", snippet: `const response = await cohere.embed({\n  model: "embed-v4.0",\n  texts: ["search query"],\n  inputType: "search_query"\n})`, models: ["embed-v4.0", "embed-multilingual-v3.0"], tier: "free", docs: "https://docs.cohere.com/reference/embed" },
      { name: "Rerank", slug: "rerank", description: "Reorder a set of search results by true relevance, sharpening answer quality in a single call.", snippet: `const response = await cohere.rerank({\n  model: "rerank-v3.5",\n  query: "user question",\n  documents: searchResults\n})`, models: ["rerank-v3.5"], tier: "standard", docs: "https://docs.cohere.com/reference/rerank" },
    ],
  },
  {
    name: "DeepSeek", slug: "deepseek",
    icon: <Brain size={22} className="text-sc-accent" />, color: "border-sc-accent",
    description: "Open-weight frontier models, strong at coding and reasoning at very low cost.",
    baseUrl: "https://api.deepseek.com/v1", docsUrl: "https://api-docs.deepseek.com",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Generate text and hold conversations with DeepSeek's high-performance, low-cost models.", snippet: `const openai = new OpenAI({\n  baseURL: "https://api.deepseek.com/v1",\n  apiKey: DEEPSEEK_API_KEY,\n})\nconst response = await openai.chat.completions.create({\n  model: "deepseek-chat",\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["deepseek-chat", "deepseek-coder", "deepseek-v4"], tier: "free", docs: "https://api-docs.deepseek.com/api/create-chat-completion" },
      { name: "Reasoning (R1 / Reasoner)", slug: "thinking", description: "A reasoning model that shows its full thought process alongside the final answer.", snippet: `const response = await openai.chat.completions.create({\n  model: "deepseek-reasoner",\n  messages: [{ role: "user", content: "Prove the Pythagorean theorem" }]\n})\n// response.choices[0].message.reasoning_content has the chain-of-thought\nconsole.log(response.choices[0].message.reasoning_content)`, models: ["deepseek-reasoner"], tier: "standard", docs: "https://api-docs.deepseek.com/guides/reasoning_model" },
      { name: "Function Calling", slug: "functions", description: "Let the model call your own functions and return structured results.", snippet: `const response = await openai.chat.completions.create({\n  model: "deepseek-chat",\n  tools: [{ type: "function", function: {\n    name: "get_weather",\n    parameters: { type: "object", properties: { city: { type: "string" } } }\n  }}],\n  messages: [{ role: "user", content: "Weather in LA?" }]\n})`, models: ["deepseek-chat", "deepseek-v4"], tier: "standard", docs: "https://api-docs.deepseek.com/guides/function_calling" },
      { name: "Prompt Caching", slug: "caching", description: "Repeated instructions are cached automatically, so follow-up requests cost less.", snippet: `// Caching is automatic on the server side. Repeat the same\n// system prompt prefix and DeepSeek discounts cached tokens.\nconst response = await openai.chat.completions.create({\n  model: "deepseek-chat",\n  messages: [\n    { role: "system", content: largeSystemPrompt },\n    { role: "user", content: query }\n  ]\n})`, models: ["deepseek-chat", "deepseek-v4", "deepseek-reasoner"], tier: "standard", docs: "https://api-docs.deepseek.com/guides/kv_cache" },
    ],
  },
  {
    name: "OpenRouter", slug: "openrouter",
    icon: <Globe size={22} className="text-sc-accent" />, color: "border-sc-accent",
    description: "A universal gateway: one endpoint for 300+ models across every major provider, with automatic fallbacks.",
    baseUrl: "https://openrouter.ai/api/v1", docsUrl: "https://openrouter.ai/docs",
    capabilities: [
      { name: "Unified Chat", slug: "chat", description: "A single endpoint for hundreds of models from every major provider, switchable by name.", snippet: `const openai = new OpenAI({\n  baseURL: "https://openrouter.ai/api/v1",\n  apiKey: OPENROUTER_API_KEY,\n})\nconst response = await openai.chat.completions.create({\n  model: "anthropic/claude-opus-4.7",\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["anthropic/*", "openai/*", "google/*", "deepseek/*", "meta-llama/*", "qwen/*"], tier: "standard", docs: "https://openrouter.ai/docs/api-reference/chat-completion" },
      { name: "Model Catalog", slug: "responses", description: "Browse every available model with its pricing, context size, and supported input types.", snippet: `const res = await fetch("https://openrouter.ai/api/v1/models")\nconst { data } = await res.json()\n// Each row has id, name, pricing.{prompt,completion},\n// context_length, architecture.{modality,input_modalities}\nconst frontier = data.filter(m => Number(m.pricing.completion) > 0.00001)`, models: ["all"], tier: "free", docs: "https://openrouter.ai/docs/api-reference/list-available-models" },
      { name: "Provider Routing", slug: "grounding", description: "Choose or rank which provider actually runs each request, for cost, speed, or region control.", snippet: `const response = await openai.chat.completions.create({\n  model: "anthropic/claude-sonnet-4.6",\n  messages: [{ role: "user", content: "Hello" }],\n  // OR-specific extra body field\n  extra_body: { provider: { order: ["Anthropic", "Google"] } }\n})`, models: ["any"], tier: "standard", docs: "https://openrouter.ai/docs/features/provider-routing" },
      { name: "Web Search Plugin", slug: "grounding", description: "Add live web results to any model's response so it can answer about current events.", snippet: `const response = await openai.chat.completions.create({\n  model: "openai/gpt-4o:online",\n  messages: [{ role: "user", content: "What happened in AI today?" }]\n})`, models: ["any model with :online suffix"], tier: "standard", docs: "https://openrouter.ai/docs/features/web-search" },
    ],
  },
  {
    name: "Meta Llama", slug: "meta-llama",
    icon: <Bot size={22} className="text-cyan-400" />, color: "border-cyan-500",
    description: "Meta's own hosted Llama models, with vision, tool use, and a 128K context window.",
    baseUrl: "https://api.llama.com/v1", docsUrl: "https://llama.developer.meta.com/docs",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Generate text and hold conversations with Meta's Llama models.", snippet: `const response = await fetch("https://api.llama.com/v1/chat/completions", {\n  method: "POST",\n  headers: { Authorization: "Bearer " + LLAMA_API_KEY },\n  body: JSON.stringify({\n    model: "Llama-4-Maverick-17B-128E-Instruct-FP8",\n    messages: [{ role: "user", content: "Hello" }]\n  })\n})`, models: ["Llama-4-Scout", "Llama-4-Maverick", "Llama-3.3-70B-Instruct"], tier: "standard", docs: "https://llama.developer.meta.com/docs/api/chat" },
      { name: "Vision", slug: "vision", description: "Send an image alongside your prompt and Llama understands both together.", snippet: `const response = await fetch("https://api.llama.com/v1/chat/completions", {\n  method: "POST",\n  headers: { Authorization: "Bearer " + LLAMA_API_KEY },\n  body: JSON.stringify({\n    model: "Llama-4-Maverick-17B-128E-Instruct-FP8",\n    messages: [{ role: "user", content: [\n      { type: "image_url", image_url: { url: imageUrl } },\n      { type: "text", text: "Describe this" }\n    ]}]\n  })\n})`, models: ["Llama-4-Scout", "Llama-4-Maverick"], tier: "standard", docs: "https://llama.developer.meta.com/docs/features/vision" },
      { name: "Tool Use", slug: "tools", description: "Let Llama call your own functions to complete multi-step tasks.", snippet: `const response = await fetch("https://api.llama.com/v1/chat/completions", {\n  method: "POST",\n  headers: { Authorization: "Bearer " + LLAMA_API_KEY },\n  body: JSON.stringify({\n    model: "Llama-3.3-70B-Instruct",\n    tools: [{ type: "function", function: {\n      name: "search", parameters: { type: "object", properties: { q: { type: "string" } } }\n    }}],\n    messages: [{ role: "user", content: "Find AI news" }]\n  })\n})`, models: ["Llama-4-Maverick", "Llama-3.3-70B-Instruct"], tier: "standard", docs: "https://llama.developer.meta.com/docs/features/tool-calling" },
    ],
  },
  {
    name: "Qwen (Alibaba)", slug: "qwen",
    icon: <Bot size={22} className="text-lime-400" />, color: "border-lime-500",
    description: "Alibaba's Qwen models, with strong multilingual and coding performance, plus agent-tuned variants.",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", docsUrl: "https://www.alibabacloud.com/help/en/model-studio",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Chat with Alibaba's Qwen models, strong across many languages and coding tasks.", snippet: `const openai = new OpenAI({\n  baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",\n  apiKey: DASHSCOPE_API_KEY,\n})\nconst response = await openai.chat.completions.create({\n  model: "qwen3-max",\n  messages: [{ role: "user", content: "你好" }]\n})`, models: ["qwen3-max", "qwen3-plus", "qwen3-coder", "qwen3-vl"], tier: "standard", docs: "https://www.alibabacloud.com/help/en/model-studio/use-qwen-by-calling-api" },
      { name: "Reasoning Mode", slug: "thinking", description: "Qwen works through a problem step by step before giving its final answer.", snippet: `const response = await openai.chat.completions.create({\n  model: "qwen3-max",\n  messages: [{ role: "user", content: "Solve x^2 - 5x + 6 = 0 step by step" }],\n  // Qwen-specific extension\n  extra_body: { enable_thinking: true }\n})`, models: ["qwen3-max", "qwen3-plus"], tier: "standard", docs: "https://www.alibabacloud.com/help/en/model-studio/deep-thinking" },
      { name: "Vision (Qwen3-VL)", slug: "vision", description: "Understand and describe images and video with Qwen's vision models.", snippet: `const response = await openai.chat.completions.create({\n  model: "qwen3-vl-plus",\n  messages: [{ role: "user", content: [\n    { type: "image_url", image_url: { url: imageUrl } },\n    { type: "text", text: "What's in this image?" }\n  ]}]\n})`, models: ["qwen3-vl-plus", "qwen3-vl-max"], tier: "standard", docs: "https://www.alibabacloud.com/help/en/model-studio/vision-language-models" },
    ],
  },
  {
    name: "Moonshot AI (Kimi)", slug: "moonshot",
    icon: <Sparkles size={22} className="text-rose-400" />, color: "border-rose-500",
    description: "Kimi models, with very long context up to 2M tokens and strong agent skills.",
    baseUrl: "https://api.moonshot.ai/v1", docsUrl: "https://platform.moonshot.ai/docs",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Generate text and hold conversations with Kimi's capable models at a competitive price.", snippet: `const openai = new OpenAI({\n  baseURL: "https://api.moonshot.ai/v1",\n  apiKey: MOONSHOT_API_KEY,\n})\nconst response = await openai.chat.completions.create({\n  model: "kimi-k2",\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["kimi-k2", "kimi-k2-mini"], tier: "standard", docs: "https://platform.moonshot.ai/docs/api/chat" },
      { name: "Long Context (2M)", slug: "long-context", description: "Kimi handles up to two million tokens at once, enough for whole codebases or long transcripts.", snippet: `const response = await openai.chat.completions.create({\n  model: "kimi-k2",\n  messages: [{\n    role: "user",\n    content: \`\${entireCodebaseAsText}\\n\\nFind all SQL injection sites.\`\n  }]\n})`, models: ["kimi-k2"], tier: "premium", docs: "https://platform.moonshot.ai/docs/intro" },
      { name: "Tool Use", slug: "tools", description: "Kimi calls tools and coordinates several of them to complete tasks on its own.", snippet: `const response = await openai.chat.completions.create({\n  model: "kimi-k2",\n  tools: [{ type: "function", function: {\n    name: "browse", parameters: { type: "object", properties: { url: { type: "string" } } }\n  }}],\n  messages: [{ role: "user", content: "Summarize sandcastles.dev/docs" }]\n})`, models: ["kimi-k2", "kimi-k2-mini"], tier: "standard", docs: "https://platform.moonshot.ai/docs/api/tool-use" },
    ],
  },
  {
    name: "NVIDIA NIM", slug: "nvidia",
    icon: <Zap size={22} className="text-green-500" />, color: "border-green-600",
    description: "NVIDIA's hosted Nemotron and open-weight models, GPU-optimized and OpenAI-compatible.",
    baseUrl: "https://integrate.api.nvidia.com/v1", docsUrl: "https://docs.nvidia.com/nim",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Chat with NVIDIA's Nemotron models and a curated catalog of open models.", snippet: `const openai = new OpenAI({\n  baseURL: "https://integrate.api.nvidia.com/v1",\n  apiKey: NVIDIA_API_KEY,\n})\nconst response = await openai.chat.completions.create({\n  model: "nvidia/nemotron-3-super-120b",\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["nemotron-3-super-120b", "nemotron-3-nano-omni-30b"], tier: "standard", docs: "https://docs.nvidia.com/nim/large-language-models/latest/openai-api.html" },
      { name: "Multimodal (Omni)", slug: "multimodal", description: "Process text, images, audio, and video together in a single request.", snippet: `const response = await openai.chat.completions.create({\n  model: "nvidia/nemotron-3-nano-omni-30b",\n  messages: [{ role: "user", content: [\n    { type: "image_url", image_url: { url: imageUrl } },\n    { type: "text", text: "What do you see?" }\n  ]}]\n})`, models: ["nemotron-3-nano-omni-30b"], tier: "standard", docs: "https://docs.nvidia.com/nim/vision-language-models/latest/index.html" },
      { name: "Self-Hosted NIM", slug: "code-exec", description: "Run these same models on your own hardware for full control and privacy.", snippet: `# On a host with NVIDIA GPU drivers + Container Toolkit:\ndocker run --rm --gpus all -p 8000:8000 \\\n  -e NGC_API_KEY=$NGC_API_KEY \\\n  nvcr.io/nim/nvidia/nemotron-3-super-120b:latest\n\n# Then call locally with OpenAI client at http://localhost:8000/v1`, models: ["any NIM container"], tier: "premium", docs: "https://docs.nvidia.com/nim/large-language-models/latest/getting-started.html" },
    ],
  },
  {
    name: "LM Studio (Local)", slug: "lmstudio",
    icon: <Cpu size={22} className="text-teal-400" />, color: "border-teal-500",
    description: "Models hosted on your own workstation, with no per-token cost and full privacy. SandCastles connects to it whenever the machine is online.",
    baseUrl: "http://<workstation>:1234/v1", docsUrl: "https://lmstudio.ai/docs",
    capabilities: [
      { name: "Chat Completion", slug: "chat", description: "Chat with models running on your own computer. Private, free, and fully offline. SandCastles automatically uses whichever models your machine is serving.", snippet: `const openai = new OpenAI({\n  baseURL: process.env.LM_STUDIO_BASE_URL, // e.g. http://10.0.0.x:1234/v1\n  apiKey: "lm-studio", // any non-empty string\n})\nconst response = await openai.chat.completions.create({\n  model: "local-gpt-oss-20b",\n  messages: [{ role: "user", content: "Hello" }]\n})`, models: ["local-gpt-oss-20b", "local-qwen3.6-35b-a3b"], tier: "free", docs: "https://lmstudio.ai/docs/api/openai-api" },
      { name: "Local Embeddings", slug: "embeddings", description: "Generate embeddings entirely on your own machine, so private data never leaves your network.", snippet: `const res = await openai.embeddings.create({\n  model: "text-embedding-nomic-embed-text-v1.5",\n  input: "private document text"\n})`, models: ["nomic-embed-text", "bge-*"], tier: "free", docs: "https://lmstudio.ai/docs/api/endpoints/openai" },
      { name: "Served-Model List", slug: "responses", description: "See which models your computer is serving right now, which is how SandCastles keeps the local list current.", snippet: `const res = await fetch(process.env.LM_STUDIO_BASE_URL + "/models")\nconst { data } = await res.json()\n// data[].id are the loaded GGUF model ids`, models: ["any GGUF"], tier: "free", docs: "https://lmstudio.ai/docs/api/endpoints/rest" },
    ],
  },
  {
    name: "ElevenLabs", slug: "elevenlabs",
    icon: <Mic size={22} className="text-fuchsia-400" />, color: "border-fuchsia-500",
    description: "Voice AI for ultra-realistic speech and transcription. Powers SandCastles' spoken output.",
    baseUrl: "https://api.elevenlabs.io/v1", docsUrl: "https://elevenlabs.io/docs",
    capabilities: [
      { name: "Text-to-Speech", slug: "tts", description: "Turn text into remarkably lifelike speech in 70+ languages, with a large voice library and voice cloning.", snippet: `const audio = await fetch(\n  "https://api.elevenlabs.io/v1/text-to-speech/" + voiceId,\n  { method: "POST",\n    headers: { "xi-api-key": ELEVENLABS_API_KEY, "Content-Type": "application/json" },\n    body: JSON.stringify({ text: "Welcome to SandCastles", model_id: "eleven_v3" }) }\n)`, models: ["eleven_v3", "eleven_turbo_v2_5", "eleven_multilingual_v2"], tier: "standard", docs: "https://elevenlabs.io/docs/api-reference/text-to-speech" },
      { name: "Speech-to-Text", slug: "stt", description: "Transcribe audio with speaker labels and word-level timestamps.", snippet: `const form = new FormData()\nform.append("model_id", "scribe_v1")\nform.append("file", audioBlob)\nconst res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {\n  method: "POST", headers: { "xi-api-key": ELEVENLABS_API_KEY }, body: form\n})`, models: ["scribe_v1"], tier: "standard", docs: "https://elevenlabs.io/docs/api-reference/speech-to-text" },
      { name: "Voices / Cloning", slug: "agents", description: "Choose from thousands of ready-made voices, or clone a custom one from a short sample.", snippet: `const res = await fetch("https://api.elevenlabs.io/v1/voices", {\n  headers: { "xi-api-key": ELEVENLABS_API_KEY }\n})\nconst { voices } = await res.json()`, models: ["voice library"], tier: "standard", docs: "https://elevenlabs.io/docs/api-reference/voices/get-all" },
    ],
  },
  {
    name: "Higgsfield", slug: "higgsfield",
    icon: <Image size={22} className="text-indigo-400" />, color: "border-indigo-500",
    description: "AI video generation that turns a prompt into an image, then the image into video. Powers SandCastles' video features.",
    baseUrl: "https://platform.higgsfield.ai", docsUrl: "https://higgsfield.ai",
    capabilities: [
      { name: "Image → Video", slug: "multimodal", description: "Animate a still image into a short, cinematic clip with motion and camera controls.", snippet: `// Illustrative - SandCastles wraps this in lib/images + the video route\nconst res = await fetch("https://platform.higgsfield.ai/v1/video/generate", {\n  method: "POST",\n  headers: { "hf-api-key-id": HIGGSFIELD_API_KEY_ID, "hf-api-key-secret": HIGGSFIELD_API_KEY_SECRET },\n  body: JSON.stringify({ image_url, prompt: "slow dolly zoom", duration_s: 5 })\n})`, models: ["higgsfield-video"], tier: "premium", docs: "https://higgsfield.ai" },
      { name: "Text → Image", slug: "images", description: "Generate a starting image from a prompt, ready to animate into a video.", snippet: `const res = await fetch("https://platform.higgsfield.ai/v1/image/generate", {\n  method: "POST",\n  headers: { "hf-api-key-id": HIGGSFIELD_API_KEY_ID, "hf-api-key-secret": HIGGSFIELD_API_KEY_SECRET },\n  body: JSON.stringify({ prompt: "a lighthouse at dawn, cinematic" })\n})`, models: ["higgsfield-image"], tier: "premium", docs: "https://higgsfield.ai" },
    ],
  },
]

const tierColors: Record<string, string> = {
  free: "bg-green-500/20 text-green-400",
  standard: "bg-sc-accent/20 text-sc-accent",
  premium: "bg-purple-500/20 text-purple-400",
}

const capabilityIcons: Record<string, React.ReactNode> = {
  chat: <MessageSquare size={14} />, thinking: <Brain size={14} />, tools: <Wrench size={14} />,
  vision: <Eye size={14} />, "computer-use": <Globe size={14} />, batch: <Database size={14} />,
  caching: <Zap size={14} />, mcp: <Sparkles size={14} />, images: <Image size={14} />,
  tts: <Mic size={14} />, stt: <Mic size={14} />, embeddings: <Database size={14} />,
  functions: <Wrench size={14} />, responses: <Bot size={14} />, generate: <MessageSquare size={14} />,
  multimodal: <Eye size={14} />, "code-exec": <Code size={14} />, grounding: <Globe size={14} />,
  "long-context": <FileText size={14} />, code: <Code size={14} />, agents: <Bot size={14} />,
  rerank: <Shield size={14} />, embed: <Database size={14} />,
}

// ===== Components =====

function CapabilityCard({ cap }: { cap: APICapability }) {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  return (
    <div className="border border-sc-border rounded-lg overflow-hidden hover:border-sc-border-strong transition-colors">
      <button onClick={() => setExpanded(!expanded)} className="w-full text-left p-3 flex items-center gap-3 group">
        <span className="text-sc-dim">{capabilityIcons[cap.slug] ?? <Zap size={14} />}</span>
        <span className="text-sm font-medium text-white flex-1">{cap.name}</span>
        <span className={`text-[10px] px-1.5 py-0.5 rounded ${tierColors[cap.tier]}`}>{cap.tier}</span>
        {expanded ? <ChevronDown size={14} className="text-sc-meta" /> : <ChevronRight size={14} className="text-sc-meta" />}
      </button>
      {expanded && (
        <div className="px-3 pb-3 space-y-3">
          <p className="text-sm text-sc-muted leading-relaxed">{cap.description}</p>
          <div className="flex items-center justify-between">
            <div className="flex flex-wrap gap-1">
              {cap.models.map((m) => (
                <span key={m} className="text-[10px] bg-sc-elevated text-sc-muted px-1.5 py-0.5 rounded">{m}</span>
              ))}
            </div>
            <a href={cap.docs} target="_blank" rel="noopener noreferrer" className="text-[10px] text-sc-accent hover:underline flex items-center gap-1">
              Docs <ExternalLink size={8} />
            </a>
          </div>
          {cap.snippet && (
            <div className="relative">
              <button
                onClick={() => { navigator.clipboard?.writeText(cap.snippet); setCopied(true); setTimeout(() => setCopied(false), 1500) }}
                className="absolute top-2 right-2 text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-muted hover:text-white z-10"
              >{copied ? "Copied" : "Copy"}</button>
              <pre className="text-[11px] leading-relaxed text-sc-text bg-sc-bg border border-sc-border rounded-lg p-3 pt-7 overflow-x-auto"><code>{cap.snippet}</code></pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function ProviderSection({ provider, defaultOpen }: { provider: AIProvider; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className={`rounded-xl border-l-2 ${provider.color} bg-sc-surface overflow-hidden`}>
      <button onClick={() => setOpen(!open)} className="w-full text-left p-4 flex items-center gap-4 group">
        {provider.icon}
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-semibold text-white">{provider.name}</h3>
            {provider.connected
              ? <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 inline-flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-emerald-400" /> Connected</span>
              : <span className="text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-meta">Not connected</span>}
            <span className="text-[10px] text-sc-meta">{provider.capabilities.length} capabilities</span>
          </div>
          <p className="text-xs text-sc-dim">{provider.description}</p>
        </div>
        <a href={provider.docsUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
          className="text-xs text-sc-accent hover:underline flex items-center gap-1 shrink-0">
          Docs <ExternalLink size={10} />
        </a>
        {open ? <ChevronDown size={16} className="text-sc-meta" /> : <ChevronRight size={16} className="text-sc-meta" />}
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-2">
          {provider.capabilities.map((cap) => <CapabilityCard key={cap.slug} cap={cap} />)}
        </div>
      )}
    </div>
  )
}

// ===== Main Page =====

export default function ModelAPIs() {
  const [search, setSearch] = useState("")
  const { data: statusData } = useQuery({
    queryKey: ["model-apis-status"],
    queryFn: () => apiFetch<{ connected: Record<string, boolean> }>("/v1/model-apis/status"),
  })

  // Annotate each provider with its live connected state and float the
  // connected ones to the top so "what's actually wired up here" reads first.
  const withStatus = useMemo(() => {
    const cm = statusData?.connected ?? {}
    return providers
      .map((p) => ({ ...p, connected: cm[p.slug] === true }))
      .sort((a, b) => Number(b.connected) - Number(a.connected))
  }, [statusData])

  const filtered = useMemo(() => {
    if (!search.trim()) return withStatus
    const q = search.toLowerCase()
    return withStatus
      .map((p) => ({
        ...p,
        capabilities: p.capabilities.filter((c) =>
          c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q) ||
          c.models.some((m) => m.includes(q)) || p.name.toLowerCase().includes(q)
        ),
      }))
      .filter((p) => p.capabilities.length > 0)
  }, [search, withStatus])

  const totalCaps = providers.reduce((sum, p) => sum + p.capabilities.length, 0)
  const connectedCount = withStatus.filter((p) => p.connected).length

  return (
    <div className="max-w-5xl space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-bold text-white">Model APIs</h1>
          <span className="text-xs text-sc-dim">
            <span className="text-emerald-400">{connectedCount} connected</span> &middot; {providers.length} providers &middot; {totalCaps} capabilities
          </span>
        </div>
      </div>

      <div className="relative">
        <Search size={16} className="absolute left-3 top-2.5 text-sc-dim" />
        <input value={search} onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by provider, capability, or model name..."
          className="w-full bg-sc-surface border border-sc-border rounded-xl px-4 py-2.5 pl-10 text-sm text-sc-text-bright focus:outline-none focus:border-sc-meta" />
      </div>

      <div className="space-y-4">
        {filtered.map((provider) => (
          <ProviderSection key={provider.slug} provider={provider} defaultOpen={false} />
        ))}
      </div>

      {filtered.length === 0 && search && (
        <div className="p-8 text-center text-sm text-sc-dim">No capabilities match "{search}"</div>
      )}
    </div>
  )
}
