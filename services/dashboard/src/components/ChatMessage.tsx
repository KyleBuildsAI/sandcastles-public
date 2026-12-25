interface ChatMessageProps {
  role: "user" | "assistant"
  content: string
  assistantSlug?: string
  modelUsed?: string
  timestamp: string
}

export default function ChatMessage({ role, content, assistantSlug, modelUsed, timestamp }: ChatMessageProps) {
  const isUser = role === "user"

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"} mb-3`}>
      <div className={`max-w-[80%] rounded-lg px-4 py-3 ${isUser ? "bg-sc-accent/20 border border-sc-accent/30" : "bg-sc-elevated border border-sc-border-strong"}`}>
        {!isUser && assistantSlug && (
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-medium text-sc-accent">{assistantSlug}</span>
            {modelUsed && <span className="text-xs text-sc-meta">{modelUsed}</span>}
          </div>
        )}
        <div className="text-sm text-sc-text-bright whitespace-pre-wrap">{content}</div>
        <div className="text-xs text-sc-meta mt-1">{new Date(timestamp).toLocaleTimeString()}</div>
      </div>
    </div>
  )
}
