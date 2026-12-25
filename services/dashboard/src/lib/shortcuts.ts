// Keyboard-shortcut registry. Shared by the global handler (ShortcutsMenu) and
// the menu that lists them, so the two never drift.
//
// Navigation uses a "g then <key>" sequence (press g, then the letter), the
// familiar GitHub/Linear pattern - it never collides with typing because the
// handler ignores keys while an input/textarea is focused.

export interface GotoTarget { to: string; label: string }

/** g + key → route. Keys chosen to be mnemonic and non-conflicting. */
export const GOTO: Record<string, GotoTarget> = {
  h: { to: "/", label: "Home" },
  c: { to: "/chat", label: "Chat" },
  v: { to: "/voice", label: "Voice" },
  t: { to: "/terminal", label: "Terminal" },
  k: { to: "/tasks", label: "Tasks" },
  w: { to: "/widgets", label: "Widgets" },
  m: { to: "/models", label: "Models" },
  a: { to: "/agents", label: "Agents" },
  d: { to: "/draw", label: "Draw" },
  s: { to: "/settings", label: "Settings" },
}

export interface ShortcutRow { keys: string[]; label: string }
export interface ShortcutGroup { group: string; rows: ShortcutRow[] }

/** Display model for the shortcuts menu. */
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    group: "Go to",
    rows: Object.entries(GOTO).map(([key, t]) => ({ keys: ["g", key], label: t.label })),
  },
  {
    group: "General",
    rows: [
      { keys: ["?"], label: "Open this shortcuts menu" },
      { keys: ["Esc"], label: "Close dialogs & menus" },
    ],
  },
]
