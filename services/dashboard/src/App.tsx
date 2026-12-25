import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AuthProvider, useAuth } from "./lib/auth"
import ErrorBoundary from "./components/ErrorBoundary"
import ThemeStudio from "./components/dev/ThemeStudio"
import SceneBackground from "./components/SceneBackground"
import LiquidGlass from "./components/LiquidGlass"
import AppShell from "./components/layout/AppShell"
import CommandPalette from "./components/CommandPalette"
import Login from "./pages/Login"
import Home from "./pages/Home"
import TaskDetail from "./pages/TaskDetail"
import Chat from "./pages/Chat"
import Voice from "./pages/Voice"
import Terminal from "./pages/Terminal"
import Docs from "./pages/Docs"
import { SANDY_ENABLED } from "./components/sandy/sandyFlag"
import Assistants from "./pages/Assistants"
import Skills from "./pages/Skills"
import Tools from "./pages/Tools"
import MCP from "./pages/MCP"
import Models from "./pages/Models"
import DisabledModels from "./pages/DisabledModels"
import Memory from "./pages/Memory"
import Settings from "./pages/Settings"
import DeepResearch from "./pages/DeepResearch"
import DeepThought from "./pages/DeepThought"
import Evolution from "./pages/Evolution"
import CodePage from "./pages/Code"
import Heartbeat from "./pages/Heartbeat"
import Channels from "./pages/Channels"
import BrowserPage from "./pages/Browser"
import Cost from "./pages/Cost"
import WalletGuard from "./pages/WalletGuard"
import Canvas from "./pages/Canvas"
import Routing from "./pages/Routing"
import Integrations from "./pages/Integrations"
import Projects from "./pages/Projects"
import Schedules from "./pages/Schedules"
import Observability from "./pages/Observability"
import DeadLetter from "./pages/DeadLetter"
import Reports from "./pages/Reports"
import AutoSkill from "./pages/AutoSkill"
import Synthesizer from "./pages/Synthesizer"
import Experiments from "./pages/Experiments"
import Agents from "./pages/Agents"
import AgentRunDetail from "./pages/AgentRunDetail"
import MultiAgents from "./pages/MultiAgents"
import Sand from "./pages/Sand"
import SandBarDesign from "./pages/SandBarDesign"
import Headhunter from "./pages/Headhunter"
import Kanban from "./pages/Kanban"
import Work from "./pages/Work"
import Reflect from "./pages/Reflect"
import Apps from "./pages/Apps"
import ModelAPIs from "./pages/ModelAPIs"
import Workflows from "./pages/Workflows"
import Loops from "./pages/Loops"
import Curator from "./pages/Curator"
import Widgets from "./pages/Widgets"
import Draw from "./pages/Draw"
import Library from "./pages/Library"
import Trust from "./pages/Trust"
import Alerts from "./pages/Alerts"
import KairosConfig from "./pages/KairosConfig"

// H4: Set default staleTime so component mounts don't trigger redundant refetches.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false },
  },
})

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading } = useAuth()
  if (isLoading) return <div className="flex items-center justify-center h-screen text-[#a1a1aa]">Loading...</div>
  if (!isAuthenticated) return <Navigate to="/login" replace />
  return <>{children}</>
}

function AppRoutes() {
  const { isAuthenticated, isLoading } = useAuth()

  if (isLoading) return <div className="flex items-center justify-center h-screen text-[#a1a1aa]">Loading...</div>

  return (
    <>
      {isAuthenticated && <CommandPalette />}
      <Routes>
      <Route path="/login" element={isAuthenticated ? <Navigate to="/" replace /> : <Login />} />
      <Route element={<ProtectedRoute><AppShell /></ProtectedRoute>}>
        <Route path="/" element={<Home />} />
        {/* Getting Started merged into Memory; keep the path as a redirect. */}
        <Route path="/getting-started" element={<Navigate to="/memory" replace />} />
        <Route path="/deep-research" element={<DeepResearch />} />
        <Route path="/deep-thought" element={<DeepThought />} />
        <Route path="/evolution" element={<Evolution />} />
        <Route path="/code" element={<CodePage />} />
        <Route path="/heartbeat" element={<Heartbeat />} />
        <Route path="/channels" element={<Channels />} />
        <Route path="/browser" element={<BrowserPage />} />
        {/* Tasks moved into Observability; old links redirect there. */}
        <Route path="/tasks" element={<Navigate to="/observability" replace />} />
        <Route path="/kanban" element={<Kanban />} />
        <Route path="/work" element={<Work />} />
        <Route path="/reflect" element={<Reflect />} />
        <Route path="/apps" element={<Apps />} />
        <Route path="/model-apis" element={<ModelAPIs />} />
        <Route path="/workflows" element={<Workflows />} />
        <Route path="/loops" element={<Loops />} />
        <Route path="/curator" element={<Curator />} />
        <Route path="/widgets" element={<Widgets />} />
        <Route path="/draw" element={<Draw />} />
        <Route path="/library" element={<Library />} />
        <Route path="/tasks/:id" element={<TaskDetail />} />
        <Route path="/chat" element={<Chat />} />
        {SANDY_ENABLED && <Route path="/voice" element={<Voice />} />}
        <Route path="/terminal" element={<Terminal />} />
        <Route path="/docs" element={<Docs />} />
        <Route path="/assistants" element={<Assistants />} />
        <Route path="/agents" element={<Agents />} />
        <Route path="/agents/:runId" element={<AgentRunDetail />} />
        <Route path="/multi-agents" element={<MultiAgents />} />
        <Route path="/sand" element={<Sand />} />
        <Route path="/sandbar-design" element={<SandBarDesign />} />
        <Route path="/headhunter" element={<Headhunter />} />
        <Route path="/skills" element={<Skills />} />
        <Route path="/tools" element={<Tools />} />
        <Route path="/mcp" element={<MCP />} />
        <Route path="/models" element={<Models />} />
        <Route path="/models/disabled" element={<DisabledModels />} />
        <Route path="/memory" element={<Memory />} />
        <Route path="/cost" element={<Cost />} />
        <Route path="/wallets" element={<WalletGuard />} />
        <Route path="/canvas" element={<Canvas />} />
        <Route path="/routing" element={<Routing />} />
        <Route path="/integrations" element={<Integrations />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/schedules" element={<Schedules />} />
        <Route path="/observability" element={<Observability />} />
        <Route path="/dead-letter" element={<DeadLetter />} />
        {/* Events moved into Observability; old links redirect there. */}
        <Route path="/events" element={<Navigate to="/observability" replace />} />
        <Route path="/reports" element={<Reports />} />
        <Route path="/alerts" element={<Alerts />} />
        <Route path="/kairos-config" element={<KairosConfig />} />
        <Route path="/autoskill" element={<AutoSkill />} />
        <Route path="/synthesizer" element={<Synthesizer />} />
        <Route path="/experiments" element={<Experiments />} />
        <Route path="/settings" element={<Settings />} />
        {/* Account merged into Settings; keep the path as a redirect. */}
        <Route path="/account" element={<Navigate to="/settings" replace />} />
        <Route path="/trust" element={<Trust />} />
      </Route>
      </Routes>
    </>
  )
}

export default function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <BrowserRouter>
            <SceneBackground />
            <LiquidGlass />
            <AppRoutes />
            <ThemeStudio />
          </BrowserRouter>
        </AuthProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  )
}
