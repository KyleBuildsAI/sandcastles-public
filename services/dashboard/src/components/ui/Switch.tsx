/**
 * Minimal accessible toggle. The dashboard has no shadcn/ui or Radix
 * dependency - every other interactive UI element is hand-rolled
 * Tailwind, so this matches that convention rather than introducing
 * a new dep tree.
 *
 * Renders an actual <button role="switch"> so screen readers announce
 * the on/off state. Keyboard support: space + enter both fire the
 * underlying click handler via the native button element.
 */
import { cn } from "../../lib/utils"

interface SwitchProps {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  disabled?: boolean
  ariaLabel?: string
  id?: string
}

export default function Switch({ checked, onCheckedChange, disabled, ariaLabel, id }: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border border-transparent",
        "transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sc-accent",
        "disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-sc-accent" : "bg-sc-border-strong",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-lg",
          "transition-transform translate-y-[1px]",
          checked ? "translate-x-5" : "translate-x-[2px]",
        )}
      />
    </button>
  )
}
