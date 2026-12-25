# Dashboard Agent Notes

## Purpose

`services/dashboard` is the React/Vite web UI for chat, agents, tasks, routing, experiments, skills, integrations, schedules, memory, drawings, workflows, and system status.

## Run And Verify

- Dev server: `npm run dev`
- Typecheck: `npx tsc -p tsconfig.app.json --noEmit --incremental false --pretty false`
- Build: `npm run build`
- Lint: `npm run lint -- --quiet`
- Audit: `npm audit --json`

## Layout

- `src/main.tsx`, `src/App.tsx`: app entry and route tree.
- `src/pages`: route-level screens.
- `src/chat`: chat shell, runtime adapters, and prompt-flow UI.
- `src/components`: shared layout, dialogs, status, traces, and task UI pieces.
- `src/lib/api.ts`: shared HTTP wrapper. Use it for dashboard calls.
- `src/lib/auth.tsx`: auth context and login/logout token handling.
- `src/lib/ws.ts`, `src/hooks/useWebSocket.ts`: WebSocket client flows.
- `src/types`: shared API response types.

## Contracts

- Keep API payload casing aligned with backend responses, mostly snake_case.
- Use TanStack Query for server state and invalidate affected query keys after mutations.
- Dashboard auth relies on both httpOnly cookies and a `localStorage` bearer token for WebSocket compatibility.
- WebSocket tokens are sent in the first message, not in the URL.
- Drawing persistence stores Excalidraw `elements`, `app_state`, and `files`; strip non-serializable transient fields before saving.
- Workflow nodes/edges are React Flow JSON and must stay serializable.

## UI Conventions

- Existing pages use dense operational layouts, dark zinc palettes, lucide icons, and compact controls.
- Page files are PascalCase and generally own their modal/dialog helpers locally.
- Do not introduce new global state unless it replaces real duplication.
- Prefer existing `apiFetch`, shared layout components, and local page patterns.

## Gotchas

- Lint currently flags existing React effect/setState patterns in multiple files. Fix small mechanical issues when safe; avoid broad hook rewrites during unrelated work.
- Excalidraw is lazy-loaded because it is large. Keep heavy editor imports out of the initial bundle where possible.
- Vite dev-server vulnerabilities matter only when the dev server is exposed, but audit still reports them.
- React 19 creates peer dependency warnings for some transitive Excalidraw/Radix packages.
- Do not assume every page has a corresponding backend feature fully wired; some screens are operational dashboards over evolving APIs.
