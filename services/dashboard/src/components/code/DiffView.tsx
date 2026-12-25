/**
 * Colored rendering for the unified-style line diffs the Code agent embeds
 * in write_file / edit_file step details: "+" additions green, "-" removals
 * red, "@@" hunk separators dim. Non-diff lines (the summary or timing
 * trailer) render as plain muted text.
 */
export default function DiffView({ text }: { text: string }) {
  const lines = text.split("\n")
  return (
    <div className="font-mono text-[11px] leading-5 overflow-x-auto">
      {lines.map((line, lineIndex) => {
        if (line === "@@") {
          return <div key={lineIndex} className="text-sc-dim/70 select-none border-t border-dashed border-sc-border my-0.5" aria-label="skipped lines" />
        }
        let className = "text-sc-muted whitespace-pre"
        if (line.startsWith("+")) className = "text-emerald-300 bg-emerald-500/10 whitespace-pre"
        else if (line.startsWith("-")) className = "text-red-300 bg-red-500/10 whitespace-pre"
        else if (/^\(\d+ms\)$/.test(line.trim())) className = "text-sc-meta text-[10px] whitespace-pre mt-1"
        return <div key={lineIndex} className={className}>{line || " "}</div>
      })}
    </div>
  )
}
