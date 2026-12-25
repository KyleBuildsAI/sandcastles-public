/**
 * Documentation content for the Docs page. Each section is a self-contained
 * markdown string rendered by ReportMarkdown. Kept as data (not a backend
 * resource) so the docs ship with the dashboard and need no migration/API.
 *
 * When you add a feature, add or update a section here so the in-app docs stay
 * the single source of truth users can read without leaving SandCastles.
 */
export interface DocSection {
  slug: string
  title: string
  group: string
  /** One-line summary used by search + the card subtitle. */
  summary: string
  body: string
}

export const DOC_SECTIONS: DocSection[] = [
  // ─────────────────────────── Getting started ───────────────────────────
  {
    slug: "welcome",
    title: "Welcome to SandCastles",
    group: "Getting started",
    summary: "What SandCastles is and who it's for.",
    body: `# Welcome to SandCastles

**SandCastles is your own private AI platform.** It runs entirely on your own hardware, so your conversations, files, and automations stay on your machine, not on someone else's cloud.

Think of it as one place where you can:

- **Chat** with the best AI models, and let them use tools, run code, and search the web.
- **Automate** recurring work so it happens on its own while you sleep.
- **Build** small apps, widgets, and drawings just by describing them.
- **Organize** everything, and let the system help keep it tidy.

You don't need to be a developer to use it. Most features start with a plain-English description of what you want, and SandCastles works out the rest.

## The big idea

Most AI tools give you a chat box and stop there. SandCastles treats AI as something that can **do work for you over time**, not just answer one question at a time:

- A single question → **Chat**.
- A goal it should keep working on until it's done → **Loops** and **Agents**.
- Something that should happen on a schedule → **Scheduled Tasks** and **Loops**.
- A whole team of AIs working together → **Multi-Agents**.

## Where things live

The left sidebar is grouped into sections:

- **Top** — Home, Chat, Library, Terminal: the everyday surfaces.
- **Work** — the things you produce: Projects, Kanban, Workflows, Loops, Widgets, Draw, and more.
- **AI** — the intelligence: Assistants, Agents, Multi-Agents, Skills, Tools, Memory.
- **Models & Integrations** — what's under the hood: Models, MCP, Routing, connections.
- **Insights** — how it's doing: Cost, Wallet Guard, Observability, Alerts.

Read on for what each one does.`,
  },
  {
    slug: "first-steps",
    title: "Your first five minutes",
    group: "Getting started",
    summary: "A quick tour to get value on day one.",
    body: `# Your first five minutes

Here's the fastest path to seeing what SandCastles can do.

## 1. Say hello in Chat

Open **Chat** and type anything. By default the model is set to **Auto**, which picks a good model for the job. You'll get an answer immediately.

## 2. Try a tool

Ask it to do something that needs the outside world, like *"What's the top story on Hacker News right now?"* or *"Write and run a Python script that prints the first 20 primes."* SandCastles will fetch the page or run the code in a safe sandbox and show you the result.

## 3. Pick your intelligence level

In the chat header, click the model pill. Besides choosing a model, you can set the **Intelligence** level (Low → Max). Higher levels make reasoning models think harder, which is great for tough problems and unnecessary for simple ones.

## 4. Make a folder and let the Curator sort

Create a folder (in the chat sidebar), then visit **Curator** and hit *Scan now*. It reads your loose chats and suggests which folder each belongs in.

## 5. Set something on autopilot

Visit **Loops**, describe a routine like *"Every morning at 8am, summarize my unread emails,"* and it will run itself from then on.

That's the whole loop: chat when you want an answer, automate when you want it handled.`,
  },
  {
    slug: "concepts",
    title: "Core concepts",
    group: "Getting started",
    summary: "The handful of ideas everything is built on.",
    body: `# Core concepts

A few ideas show up everywhere. Learn these and the rest is easy.

## Assistant

A **configured personality + toolset**. "General" is the default. An assistant decides which model tier to use, which tools it may call, and how it behaves. Switch assistants from the chat header.

## Model & tier

A **model** is the specific AI (e.g. Claude, GPT, Gemini). Every model has a **tier**: *fast*, *balanced*, or *frontier*. Cheaper/faster tiers handle routine work; frontier tiers handle hard problems. **Auto** routes each request to a sensible tier for you.

## Tool

A capability the AI can invoke: run code, read/write a file, fetch a web page, search, check your calendar. Tools are **permission-gated per assistant**, so an assistant can only do what you've allowed.

## Skill

A reusable instruction set (a "recipe"). Skills teach the AI how to do a specific job well and how to check its own work.

## Project (folder)

A **folder** that groups related chats and files. In the code these are called "projects." Filing a chat = putting it in a folder.

## Task, Loop, Agent

- A **task** is one orchestrated request that may fan out into steps.
- A **loop** keeps running on a heartbeat, or until a goal is met.
- An **agent** is a goal-driven worker with hard turn and budget caps.`,
  },

  // ─────────────────────────── Everyday use ───────────────────────────
  {
    slug: "reflect",
    title: "Reflect",
    group: "Everyday use",
    summary: "See how you actually use SandCastles - rhythms, topics, streaks.",
    body: `# Reflect

**Reflect shows you how you actually use SandCastles.** It's a mirror, not a report card: when you're most active, what you work on, and how your habits change over time.

## What you'll see

- **The activity map** - a year-at-a-glance grid of little squares (like GitHub's contribution chart). Darker squares = busier days. Hover any square for the exact numbers.
- **Your rhythms** - your most active weekday and your peak hour, with bar charts for both. This is where you learn things like "I'm a Saturday person."
- **Your streak** - consecutive days you've used the system, plus your all-time longest.
- **What you did** - counts for chats, tasks, agent runs, research, drawings, and model spend for the chosen window.
- **Models you leaned on** - which AI models did your work, and what they cost.

Use the **1mo / 3mo / 6mo / 12mo** buttons to change the lookback window.

## Reflect with AI

Hit **Reflect with AI** and it writes you a short personal read: how you used the system, the topic areas you spent time on, your working style (how much you delegate whole jobs vs. talk things through), and it always ends with **one question worth sitting with** - like "what's one thing you'd keep doing yourself even if the AI could do it faster?"

**Privacy:** the reflection reads only your aggregate numbers and conversation titles. It never reads the messages themselves.`,
  },
  {
    slug: "work",
    title: "Work",
    group: "Everyday use",
    summary: "Hand off a task, get finished files back - your AI coworker.",
    body: `# Work

**Work is where you hand off a whole task and get finished files back**, the way you would with a capable coworker. It's SandCastles' version of Claude Cowork and ChatGPT's agent mode, running on your own hardware.

## How to use it (three steps)

1. **Say what you want done.** Type it the way you'd brief a person: *"Read the meeting notes in this folder and draft a follow-up email with action items."* There are ready-made starting points under the box (summarize a folder, organize files, draft a report, build a spreadsheet, research a topic).
2. **Point it at a folder.** Pick one of your Project folders to work on the files that are already in it, or leave it on **Fresh workspace** and it starts with an empty folder.
3. **Hit Start working.** That's it.

## What happens next

Your coworker makes a plan, reads what's in the folder, and gets to work. While it runs you'll see:

- **What it's doing** - a live, plain-language feed of its thinking and actions.
- **Files** - outputs appear as it saves them, with a **new** badge on anything this session produced.
- **Pause / Stop** - you're in control the whole time. Pause it, resume it, or stop it cold.

Most tasks finish in a few minutes. When it's done you get a short summary of what it did, and the files are yours - open them in **Projects** or **Canvas**, or download them.

## What it's good at

Everyday knowledge work: summarizing and organizing documents, drafting reports and emails from notes, building spreadsheets out of scattered data, researching a topic into a tidy brief. It saves **files**, not chat messages - the deliverable is the point.

## Good to know

- Every session has built-in time and budget limits, so it can't run away with your money.
- Sessions are listed under **Recent work** - open any one to review what it did, step by step.
- If a task comes back not-quite-right, start it again with a more specific brief (mention the exact file names or the format you want). Clearer brief, better work - same as a human coworker.`,
  },
  {
    slug: "chat",
    title: "Chat",
    group: "Everyday use",
    summary: "The main way you talk to SandCastles.",
    body: `# Chat

Chat is the front door. You type, the AI responds, and along the way it can use tools, run code, generate images, and remember what matters.

## The header controls

- **Assistant pill** ("General") — switch the assistant driving this chat.
- **Temporary chat** (clock icon) — messages use this chat's context but aren't saved.
- **Model pill** — pick a model and the **Intelligence** level (Low/Medium/High/Max). On mobile this sits on its own row so long model names stay readable.

## The "+" menu

The plus button in the composer holds:

- **Create in Canvas** — new document, spreadsheet, meeting recorder, or generate an image.
- **Tools** — improve your prompt, toggle Flow.
- **Actions** — call up Folders, Agents, Connections, MCP, Assistants, or Scheduled Tasks (describe a task and it's scheduled without leaving chat).
- **Voice & audio** — voice settings and read-aloud.

## Folders, stars, and search

The chat sidebar groups conversations into **Starred**, **Folders**, and unfiled. Star the ones you return to; file the rest into folders (or let the **Curator** do it). The search box searches your past messages.

## Slash commands

Type \`/\` to see commands like \`/model\`, \`/effort\`, \`/assistant\`, and \`/schedule\`.`,
  },
  {
    slug: "voice",
    title: "Voice",
    group: "Everyday use",
    summary: "Talk to SandCastles out loud, with a visual layer.",
    body: `# Voice

Voice lets you have a real-time spoken conversation. Pick a **persona** (personality preset), adjust the speaking speed, and talk naturally.

While you speak, a **parallel visual layer** can render charts, images, and small visuals alongside the audio, so the assistant can *show* as well as tell. Voice history is kept separately from your text chats.`,
  },
  {
    slug: "library-canvas",
    title: "Library & Canvas",
    group: "Everyday use",
    summary: "Where your files and generated documents live.",
    body: `# Library & Canvas

## Library

Your files and generated media in one grid: images, videos, audio, documents. It previews most formats inline, rendered markdown, code/JSON snippets, PDFs, Word (via mammoth), and Excel (via SheetJS), so you rarely need to download to look.

## Canvas

A workspace for **living documents**: rich-text docs, spreadsheets with formulas, and meeting recordings with transcripts + AI notes. Create one from the chat "+" menu; it opens in Canvas and stays attached to the conversation.`,
  },
  {
    slug: "terminal",
    title: "Terminal",
    group: "Everyday use",
    summary: "A real shell in your browser.",
    body: `# Terminal

An in-browser terminal wired to the SandCastles CLI. It's a real PTY: the session authenticates with your existing login (no separate password), so you can drive SandCastles from the command line without leaving the dashboard.`,
  },
  {
    slug: "code",
    title: "Code",
    group: "Everyday use",
    summary: "An AI coding workbench, like Claude Code built in.",
    body: `# Code

**Code** is a coding assistant that works like a programmer would: you describe what you want built or fixed in plain language, and it looks at the files in its project folder, writes or edits the code, and runs it to check that it works, fixing its own mistakes along the way. Every step shows up as a chip you can tap to see exactly what it did, so nothing happens behind your back.

## The workbench

- **Files panel** — a live view of the project folder, so you can see the whole thing take shape. Browse the tree, open any file, and it refreshes while the assistant works.
- **File viewer** — open a file to read it with syntax highlighting and line numbers, edit it in place and save, download it, or delete it.
- **Attach** — drag files onto the Files panel or use the paperclip in the composer to bring your own code, data, or docs into the project.
- **Diffs** — when the assistant writes or edits a file, the change renders as a red/green diff in the step chip, like a code review.
- **Git** — each session's folder is a real git repo the assistant can use (init, commit, branch).

## Sessions and safety

Each session has its own project folder, so experiments stay tidy and separate. Before every file change a **checkpoint** is saved, so you can **rewind** the workspace to before any change and everything after it. Pick the model per session, rename sessions, and pick up where you left off. On a phone it becomes a single-pane flow: your sessions, then a full-height chat, with Files as a full-screen overlay.`,
  },
  {
    slug: "deep-thought",
    title: "Deep Thought",
    group: "Everyday use",
    summary: "Hours of reasoning for the personal questions that matter most.",
    body: `# Deep Thought

Some questions deserve more than a clever paragraph thirty seconds after you ask. **Deep Thought** is for those: the personal, high-stakes, keep-you-up-at-night questions where you want the answer to read like a chapter from a genuinely good book.

## How it works

A normal AI answer, even at maximum reasoning effort, thinks for a few minutes at most. Deep Thought reasons for **hours** by thinking in rounds (the page has a diagram of this under "How Deep Thought works"):

1. **Understanding** - it first maps the question itself: what you're really asking, what the shallow answer would look like (so it can avoid it), and which directions are worth thinking down.
2. **Exploration** - several independent passes, each taking a deliberately different vantage point.
3. **Deliberation** - the long middle. It repeatedly critiques its own thinking (hunting platitudes, evasions, and unearned conclusions) and then rebuilds it deeper. Once your **minimum thinking time** is met, a referee verdict judges each round: keep thinking, or compose.
4. **Composition** - one final pass writes the answer like a small book: a short opening that meets the question, then **mini chapters** - each major line of thought gets its own titled chapter of real prose, never two ideas blended into one. Roughly 1000-1600 words, readable in one sitting, willing to take a position.

The time you pick is a **minimum, not a budget**: it never composes before your minimum, and it keeps deliberating past it until the referee says another round would only restate what exists (hard cap: twice the minimum, so a stuck run cannot spend forever).

While it thinks it can **research with tools**: web search, web fetch, your memory and recall, the current date, and sandboxed code execution. Lookups appear in the journal as research entries, so conclusions rest on verified specifics instead of vibes. Tools that change things (email, messages, file writes) are deliberately excluded.

Every step at maximum reasoning effort on the most capable healthy frontier model (or the one you pick). Every step journaled with its model, effort level, duration, tokens, and cost - the **Technical specifications** panel on each session shows exactly what ran, for how long, and why it stopped.

## Using it

- Pick a **minimum thinking time**: 15 minutes for a first pass, up to 8 hours for an overnight think. Longer runs make more model calls and cost more.
- **Dictate the question** with the mic button, and **listen to the answer** with the read-aloud button on the finished piece.
- **Ground it in memory** (on by default) lets it use what SandCastles knows about you, so the answer is written for *you*, not for a generic reader.
- One session runs at a time. **Finish now** skips the remaining deliberation and writes the answer from the thinking so far; **Cancel** stops without an answer.
- Finished sessions are **archived, never deleted** - hours of deliberation are never one tap away from oblivion. The Archived view restores them any time.
- Sessions survive restarts: hours of deliberation resume where they left off after a deploy or a crash.`,
  },
  {
    slug: "browser",
    title: "Browser",
    group: "Everyday use",
    summary: "A real web browser built in, that you and an agent share.",
    body: `# Browser

**Browser** is a real web browser built into SandCastles. Each session opens its own private Chromium and streams its screen to you live, fully interactive: type a URL or a search, click, scroll, and type into pages, with back / forward / reload, just like a normal browser tab.

## You and the agent, same tab

Every session also has an **agent** that drives the *same* browser. So you can hand it a task ("find the top 3 results for X and summarize them", "check whether this product is in stock") and watch it navigate live, or grab the wheel and browse by hand at any moment. The agent works carefully: it won't log into accounts or submit personal data unless you explicitly ask.

## Good to know

- The first time you open a session it takes a few seconds to start its browser; after that it stays warm between visits.
- Sessions are private and isolated. Deleting a session stops its browser; idle ones are cleaned up automatically.
- On a phone the live view and the agent are on two tabs, with a type-bar for entering text into pages.`,
  },
  {
    slug: "channels",
    title: "Channels",
    group: "Everyday use",
    summary: "Every way to talk to SandCastles, and whether it's live.",
    body: `# Channels

**Channels** are the ways you can reach SandCastles from outside the dashboard. Each channel is a bridge: connect it once and your assistant answers there with the same memory and soul as everywhere else. The catalog shows every platform (Telegram, Discord, WhatsApp, Slack, Signal, iMessage, and more) with its **official logo**, whether it's configured, and a live pulsing dot showing the real connection state right now.

## Using it

- **Configured** channels are live. **Needs a token** means the bridge is ready and just needs its credentials (each card lists exactly which, with setup steps).
- The toggle turns a bridge on or off; **Diagnose** shows a channel's recent activity and troubleshooting when something looks wrong.
- The health bar up top summarizes how many channels are live, failed, or have recent errors.`,
  },

  // ─────────────────────────── Automation ───────────────────────────
  {
    slug: "loops",
    title: "Loops",
    group: "Automation",
    summary: "Put SandCastles on autopilot.",
    body: `# Loops

**Loops** are the 2026 way of working with AI: instead of prompting turn-by-turn and waiting, you set a **goal + a heartbeat**, and SandCastles keeps working on it by itself, coming back only when there's something worth your attention.

## The four kinds

- **Heartbeat** — wakes on a short interval to watch something (a queue, a feed).
- **Cron** — runs at set times for routine work (a morning digest, a nightly review).
- **Hook** — fires once when something happens (a file lands, a run fails).
- **Goal** — keeps iterating until a success check passes, then stops.

## Anatomy of a good loop

Every reliable loop has five parts: a **goal** (what "done" means), a **heartbeat** (how often), an **action** (what it does), a **success check** (how it knows it's finished), and **stop rules** (caps so it never runs away).

## Starting one

- **Recurring** — describe what you want and how often in plain English; SandCastles works out the schedule.
- **Goal** — give it a goal, pick an agent, set a turn cap and a dollar budget. It runs until the goal is met or a limit is hit, whichever comes first.

Recurring loops are backed by the scheduler; goal loops run a real agent with hard-enforced caps.`,
  },
  {
    slug: "schedules",
    title: "Scheduled Tasks",
    group: "Automation",
    summary: "Run any prompt, workflow, or widget on a schedule.",
    body: `# Scheduled Tasks

The engine underneath Loops. A scheduled task runs a **prompt**, a **workflow**, or a **widget** on a cron schedule. You can describe the timing in plain English and SandCastles turns it into a schedule, or set the cron directly.

Each task shows its cadence, next run, and run count, and can be paused, run-now, or deleted. Loops is the friendly, goal-first front end over the same engine; Scheduled Tasks is the full manager.`,
  },
  {
    slug: "workflows",
    title: "Workflows",
    group: "Automation",
    summary: "Multi-step automations wired together.",
    body: `# Workflows

Workflows chain multiple steps into one automation: trigger → steps → result. Steps can call assistants, run tools, branch on conditions, and hand output from one step to the next. A workflow can be triggered manually, on a schedule, by an event, or via a **webhook** (each webhook is protected by a mandatory secret).

Unused workflows can be **archived** (hidden but restorable) rather than deleted.`,
  },
  {
    slug: "curator",
    title: "Curator",
    group: "Automation",
    summary: "Auto-organizes your chats into folders.",
    body: `# Curator

The Curator keeps your chats tidy. It **watches** conversations that aren't in a folder yet, **understands** each one's topic in a single cheap pass, and **files** it into the best-fit folder, either as suggestions you approve, or automatically when the monitor is on.

## Suggest vs. auto

- **Suggest mode** — it proposes a folder for each chat with a confidence score and a reason; you click *File* or *Skip*.
- **The monitor** — turn it on to scan in the background every few hours. Turn on **auto-file** and it moves confident matches on its own, above a confidence threshold you set.

Nothing is ever deleted, it only changes which folder a chat lives in, and you can move any chat back yourself.`,
  },
  {
    slug: "headhunter",
    title: "Headhunter",
    group: "Automation",
    summary: "Automated job hunting and resume scoring.",
    body: `# Headhunter

Headhunter scans job boards, scores new roles against your resume/profile, and gives you the best matches with an explanation of why they fit. It pulls from multiple sources (major boards via an internal meta-search), scores with a fast model, and can export to CSV. Run it on demand or on a schedule so fresh matches land in your inbox each morning.`,
  },

  // ─────────────────────────── AI & agents ───────────────────────────
  {
    slug: "assistants",
    title: "Assistants",
    group: "AI & agents",
    summary: "Configured personalities with their own tools.",
    body: `# Assistants

An **assistant** is a saved configuration: a personality (system prompt), a default model tier, and a set of tools it's allowed to use. "General" is the default. Create specialized assistants (e.g. a coding assistant, a research assistant) and switch between them from the chat header. Tool permissions are per-assistant, so each one can only do what you've granted.`,
  },
  {
    slug: "agents",
    title: "Agents",
    group: "AI & agents",
    summary: "Build your own goal-driven workers, or start from a preset.",
    body: `# Agents

An **agent** takes a goal and works toward it autonomously: it reasons, acts, checks its own work, and repeats, until the goal is met or it hits a **turn cap** or **dollar budget** (whichever comes first).

## Build your own

Creating your own agent is the main event. Describe what you want in a sentence ("an agent that tracks my competitors and writes me a weekly briefing") and AI drafts the whole thing, then you make it yours:

- **Look** — pick an icon and color, or hit **Surprise me**.
- **Personality & instructions** — who the agent is and how it works, in its own system prompt (AI writes a first draft you can edit).
- **Style & tools** — whether it works like a generalist, researcher, coder, or writer, and which tools it may use.
- **Limits** — max steps, dollar budget, and timeout, so it can help without ever running away.

Your agents live in **Your agents**, where you can run, duplicate, edit, or delete them.

## Start from a preset

SandCastles ships with ready-made presets (Research, Bug Fixer, Code Reviewer, Blog Writer, and more) under **Start from a preset**. Pick "Use this" to clone one into the creator, tweak it, and save it as your own, or run the preset directly.

## Running

Agents are also the engine behind **goal loops**: every goal loop is an agent run with enforced limits. Watch any run live, and stop it any time.`,
  },
  {
    slug: "multi-agents",
    title: "Multi-Agents",
    group: "AI & agents",
    summary: "A team of agents working together.",
    body: `# Multi-Agents

When one agent isn't enough, Multi-Agents coordinates several. A planner decomposes the goal, builders work in parallel, and results are aggregated. You get a topology graph, a phase strip showing progress, a time budget, and the ability to cancel cooperatively or re-run. Best for big, decomposable jobs (research many things at once, build several pieces in parallel).`,
  },
  {
    slug: "sand",
    title: "SAND",
    group: "AI & agents",
    summary: "Autonomous coding agents that ship PRs.",
    body: `# SAND

SAND runs autonomous coding agents in a **verifiable sandbox**: plan → write code → self-verify against acceptance checks → open a PR. No approvals needed mid-run, because everything happens in isolation and is checked before it's proposed. Give it a coding goal and it iterates until the checks pass (or it hits its iteration cap).`,
  },
  {
    slug: "skills",
    title: "Skills",
    group: "AI & agents",
    summary: "Reusable recipes that make the AI better.",
    body: `# Skills

A **skill** is a reusable instruction set that teaches the AI how to do a specific job well, including how to **verify its own work**. Skills keep quality high and consistent across runs. You can create your own, and **discover** trending agent skills from GitHub to approve into your library.`,
  },
  {
    slug: "tools",
    title: "Tools",
    group: "AI & agents",
    summary: "The capabilities the AI can invoke.",
    body: `# Tools

Tools are the concrete actions the AI can take. The built-in set includes:

- **Code execution** — runs Python/JavaScript/Bash in an isolated, network-off container with memory and time limits.
- **Web fetch & search** — reads pages and searches the web, with SSRF protection so it can't reach your internal services.
- **File operations** — reads/writes within a confined workspace (traversal-proof).
- **Email & calendar** — drafts/sends mail and checks your calendar.
- **Image search & generation**, **memory recall**, **widget invocation**, and more.

Every tool is **permission-gated per assistant** and its calls are logged.`,
  },
  {
    slug: "memory",
    title: "Memory",
    group: "AI & agents",
    summary: "What SandCastles remembers about you and your work.",
    body: `# Memory

SandCastles has a searchable memory of facts, past work, and context, so it can recall relevant details across conversations instead of starting cold each time. Memory has **privacy tiers**, controlling whether a given item can be processed by cloud models or stays local-only.`,
  },

  // ─────────────────────────── Build ───────────────────────────
  {
    slug: "widgets",
    title: "Widgets",
    group: "Build",
    summary: "AI-authored mini-apps with their own UI and state.",
    body: `# Widgets

Widgets are small self-contained apps you create by describing them (*"a habit tracker with a streak counter"*). SandCastles generates the widget, self-tests it, and shows it for your approval before it goes live. Widgets have their own UI, saved state, and can call tools. Build and edit them in **Widget Studio**, run them on a schedule, and archive ones you're done with.`,
  },
  {
    slug: "draw-design",
    title: "Draw & SandBar Design",
    group: "Build",
    summary: "Generate images and design assets.",
    body: `# Draw & SandBar Design

## Draw

Describe an image and SandCastles generates it (via OpenAI's image model or Gemini). Iterate by refining your prompt.

## SandBar Design

A design surface for generating and refining HTML/visual documents from a prompt, with a live preview, fullscreen mode, and per-refine model selection.`,
  },
  {
    slug: "apps",
    title: "Apps & Projects",
    group: "Build",
    summary: "Your launcher and your folders.",
    body: `# Apps & Projects

## Apps

A launcher for everything you can open: external links, internal pages, widgets, and builds, in one grid.

## Projects

**Projects are your folders.** Each project groups related chats and files, has its own color, and its own file area (drag-and-drop upload supported). Filing a chat into a project is how the sidebar and the Curator keep things organized.`,
  },
  {
    slug: "kanban",
    title: "Kanban",
    group: "Build",
    summary: "A board view of your work.",
    body: `# Kanban

A board for tracking work in columns. Drag cards between columns to move work along. It scrolls horizontally so wide boards stay usable on any screen.`,
  },

  // ─────────────────────────── Under the hood ───────────────────────────
  {
    slug: "models-routing",
    title: "Models & Routing",
    group: "Under the hood",
    summary: "Which AI runs, and how it's chosen.",
    body: `# Models & Routing

## Models

The catalog of available AI models, each tagged with a provider and a **tier** (fast / balanced / frontier), plus health status. You can favorite the ones you use most so they're at the top of the chat model picker.

## Routing

**Auto** mode sends each request to an appropriate model using routing rules. Routine, high-volume work (like a recurring loop's planning step) runs on cheaper tiers; hard problems go to frontier models. This is the single biggest lever on cost, done automatically.

## Model APIs & MCP

- **Model APIs** — configure the upstream providers and keys.
- **MCP** — connect Model Context Protocol servers to give assistants extra tools and data sources.`,
  },
  {
    slug: "integrations",
    title: "Integrations & Connections",
    group: "Under the hood",
    summary: "Connect SandCastles to the outside world.",
    body: `# Integrations & Connections

Connect external services (email, calendar, and other providers) so assistants and workflows can act on real data. Connections are managed centrally and surfaced in chat via the "+" menu, so a chat can reach the tools it's allowed to use.`,
  },
  {
    slug: "cost-wallet",
    title: "Cost & Wallet Guard",
    group: "Under the hood",
    summary: "See what you spend, and cap it.",
    body: `# Cost & Wallet Guard

## Cost

A breakdown of your AI spend: by model, by assistant, and **by category** (Chat, Agents, Multi-Agents, Widgets, MCP, Skills, Loops & Schedules, and more), over the day/week/month. It also shows savings from routing to local models.

## Wallet Guard

Your budget safety net. Set daily and monthly limits; Wallet Guard tracks spend against them, warns you as you approach a threshold, and can pause activity to prevent overruns. Alerts show up in the notification bell.`,
  },
  {
    slug: "observability",
    title: "Observability & Alerts",
    group: "Under the hood",
    summary: "See what the system is doing.",
    body: `# Observability & Alerts

## Observability

A live view of tasks, runs, and events, so you can see what SandCastles is doing right now and what it did recently.

## Alerts & KAIROS

**KAIROS** is the watcher: it monitors the system, spots problems, and reacts. Anything worth your attention (a budget threshold, a failed run, a reconciliation mismatch) surfaces in **Alerts** and the notification bell.

## Meta-Harness

The self-improvement loop: it periodically scans the system for issues and, within safe limits, encodes fixes so the same problem doesn't recur.`,
  },
  {
    slug: "security",
    title: "Security & Privacy",
    group: "Under the hood",
    summary: "How SandCastles keeps your data safe.",
    body: `# Security & Privacy

SandCastles is built to run privately on your own hardware. Key protections:

- **Login** — a PIN with optional two-factor; login attempts are rate-limited and locked out after repeated failures.
- **Your data stays yours** — conversations, files, and memory live on your machine. Memory privacy tiers let you keep sensitive items away from cloud models.
- **Tool safety** — code runs in an isolated, network-off sandbox; web fetches can't reach internal services (SSRF-protected); file access is confined to a workspace; every tool is permission-gated per assistant and logged.
- **Budget safety** — Wallet Guard caps spend so nothing can run up a surprise bill.
- **Resilience** — a global safety net keeps the API running even if a background job misbehaves.`,
  },
  {
    slug: "settings",
    title: "Settings & Appearance",
    group: "Under the hood",
    summary: "Make it yours.",
    body: `# Settings & Appearance

The dashboard is fully themeable: pick a theme, accent color, and fonts. There are animated, theme-aware backgrounds you can turn on (per-panel or edge-to-edge). Settings sync across your devices, and appearance changes apply instantly. On mobile, a bottom tab bar gives you quick access to Chat, Voice, Scheduled, and Widgets.`,
  },
]

export const DOC_GROUPS = [
  "Getting started",
  "Everyday use",
  "Automation",
  "AI & agents",
  "Build",
  "Under the hood",
]
