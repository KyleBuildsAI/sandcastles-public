import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

export interface Citation { n: number; title: string; url: string }

/**
 * Renders a deep-research report as readable markdown (explicit heading
 * hierarchy + spacing, since the app has no tailwind typography plugin) and
 * turns [n] citation markers into small clickable bubbles that link to the real
 * source. A [n] with no matching citation is left as plain text.
 */
export default function ReportMarkdown({ content, citations = [] }: { content: string; citations?: Citation[] }) {
  const byNum = new Map(citations.map((c) => [c.n, c]))

  // Convert cited [n] into a markdown link whose visible text is the bare
  // number; the custom <a> renderer below styles those as citation bubbles.
  const prepared = content.replace(/\[(\d+)\]/g, (m, n) => {
    const c = byNum.get(Number(n))
    return c ? `[${n}](${c.url})` : m
  })

  const childText = (children: unknown): string =>
    Array.isArray(children) ? children.map((c) => (typeof c === "string" ? c : "")).join("") : typeof children === "string" ? children : ""

  return (
    <div className="text-sc-text">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ node, ...p }) => <h1 className="text-2xl font-bold text-white leading-tight mt-1 mb-5" {...p} />,
          h2: ({ node, ...p }) => <h2 className="text-xl font-semibold text-white leading-snug mt-9 mb-3 pb-2 border-b border-sc-border" {...p} />,
          h3: ({ node, ...p }) => <h3 className="text-base font-semibold text-white mt-6 mb-2" {...p} />,
          h4: ({ node, ...p }) => <h4 className="text-sm font-semibold text-sc-text-bright mt-5 mb-1.5" {...p} />,
          p: ({ node, ...p }) => <p className="text-[15px] text-sc-text leading-7 my-4" {...p} />,
          ul: ({ node, ...p }) => <ul className="list-disc pl-6 my-4 space-y-2 text-[15px] text-sc-text marker:text-sc-dim" {...p} />,
          ol: ({ node, ...p }) => <ol className="list-decimal pl-6 my-4 space-y-2 text-[15px] text-sc-text marker:text-sc-dim" {...p} />,
          li: ({ node, ...p }) => <li className="leading-7 pl-1" {...p} />,
          strong: ({ node, ...p }) => <strong className="font-semibold text-white" {...p} />,
          em: ({ node, ...p }) => <em className="italic" {...p} />,
          blockquote: ({ node, ...p }) => <blockquote className="border-l-2 border-sc-accent/40 pl-4 my-4 italic text-sc-muted" {...p} />,
          hr: () => <hr className="my-8 border-sc-border" />,
          pre: ({ node, ...p }) => <pre className="my-4 p-3 rounded-lg bg-sc-elevated overflow-x-auto text-[13px]" {...p} />,
          code: ({ node, ...p }) => <code className="px-1.5 py-0.5 rounded bg-sc-elevated text-sc-accent text-[13px] font-mono" {...p} />,
          table: ({ node, ...p }) => <div className="my-4 overflow-x-auto"><table className="w-full text-sm border-collapse" {...p} /></div>,
          th: ({ node, ...p }) => <th className="border border-sc-border bg-sc-elevated px-3 py-1.5 text-left font-semibold text-white" {...p} />,
          td: ({ node, ...p }) => <td className="border border-sc-border px-3 py-1.5 text-sc-text align-top" {...p} />,
          a: ({ node, children, href, ...p }) => {
            const text = childText(children).trim()
            const cite = /^\d+$/.test(text) ? byNum.get(Number(text)) : undefined
            if (cite) {
              return (
                <a href={cite.url} target="_blank" rel="noreferrer" title={cite.title}
                  className="inline-flex items-center justify-center align-super mx-0.5 min-w-[17px] h-[15px] px-1 rounded-full bg-sc-accent/15 text-sc-accent border border-sc-accent/30 text-[10px] font-semibold leading-none no-underline hover:bg-sc-accent/25 transition-colors">
                  {text}
                </a>
              )
            }
            return <a href={href} target="_blank" rel="noreferrer" className="text-sc-accent underline decoration-sc-accent/40 hover:decoration-sc-accent" {...p}>{children}</a>
          },
        }}
      >
        {prepared}
      </ReactMarkdown>
    </div>
  )
}
