interface Props {
  isLoading: boolean
  isEmpty: boolean
  emptyMessage?: string
  onReset?: () => void
  children: React.ReactNode
}

export default function LoadingOrEmpty({ isLoading, isEmpty, emptyMessage, onReset, children }: Props) {
  if (isLoading) {
    return (
      <div className="p-6 text-center text-sc-dim text-sm animate-pulse">Loading…</div>
    )
  }
  if (isEmpty) {
    return (
      <div className="text-center py-12 text-sc-dim">
        <p>{emptyMessage ?? "No data."}</p>
        {onReset && (
          <button onClick={onReset} className="text-sc-accent hover:underline mt-2 text-sm">Reset filters</button>
        )}
      </div>
    )
  }
  return <>{children}</>
}
