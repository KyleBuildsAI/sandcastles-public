/**
 * Zero-dependency syntax highlighting for the Code category's file viewer.
 * A small regex tokenizer (comments, strings, numbers, keywords, literals)
 * covering the languages sessions actually produce; anything else renders
 * plain. Tokens keep exact source text, so rendering is lossless.
 */

export type TokenType = "plain" | "comment" | "string" | "number" | "keyword" | "literal"
export interface Token { text: string; type: TokenType }

type Family = "js" | "py" | "sh" | "json" | "css" | "html"

const EXT_FAMILY: Record<string, Family> = {
  js: "js", jsx: "js", ts: "js", tsx: "js", mjs: "js", cjs: "js",
  py: "py",
  sh: "sh", bash: "sh", zsh: "sh",
  json: "json",
  css: "css", scss: "css", less: "css",
  html: "html", htm: "html", xml: "html", svg: "html", vue: "html",
}

export function familyFromPath(path: string): Family | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  return EXT_FAMILY[ext] ?? null
}

// Each spec: one master regex; group order maps to `groups` token types.
interface Spec { re: RegExp; groups: TokenType[] }

const JS_KEYWORDS = "const|let|var|function|return|if|else|for|while|do|class|import|export|from|new|await|async|try|catch|finally|throw|switch|case|break|continue|typeof|instanceof|in|of|this|super|extends|implements|interface|type|enum|public|private|protected|readonly|static|yield|delete|void|default|as|satisfies"
const PY_KEYWORDS = "def|return|if|elif|else|for|while|import|from|as|class|try|except|finally|raise|with|lambda|pass|break|continue|global|nonlocal|assert|yield|async|await|del|in|is|not|and|or"
const SH_KEYWORDS = "if|then|else|elif|fi|for|while|do|done|case|esac|function|in|local|export|return|exit|echo|set"

const SPECS: Record<Family, Spec> = {
  js: {
    re: new RegExp(
      "(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)" +
      "|(`(?:\\\\.|[^`\\\\])*`|\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*')" +
      "|\\b(\\d[\\d_]*(?:\\.\\d+)?)\\b" +
      `|\\b(?:(${JS_KEYWORDS}))\\b` +
      "|\\b((?:true|false|null|undefined|NaN))\\b",
      "g",
    ),
    groups: ["comment", "string", "number", "keyword", "literal"],
  },
  py: {
    re: new RegExp(
      "(#[^\\n]*)" +
      "|(\"\"\"[\\s\\S]*?\"\"\"|'''[\\s\\S]*?'''|\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*')" +
      "|\\b(\\d[\\d_]*(?:\\.\\d+)?)\\b" +
      `|\\b(?:(${PY_KEYWORDS}))\\b` +
      "|\\b((?:True|False|None))\\b",
      "g",
    ),
    groups: ["comment", "string", "number", "keyword", "literal"],
  },
  sh: {
    re: new RegExp(
      "(#[^\\n]*)" +
      "|(\"(?:\\\\.|[^\"\\\\])*\"|'[^']*')" +
      "|\\b(\\d+)\\b" +
      `|\\b(?:(${SH_KEYWORDS}))\\b` +
      "|(\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?)",
      "g",
    ),
    groups: ["comment", "string", "number", "keyword", "literal"],
  },
  json: {
    re: /("(?:\\.|[^"\\])*")|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|\b(true|false|null)\b|()/g,
    groups: ["string", "number", "literal", "plain"],
  },
  css: {
    re: /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(-?\b\d[\d.]*(?:px|rem|em|vh|vw|dvh|%|s|ms|deg|fr)?\b)|(@[a-z-]+|![a-z]+)|()/g,
    groups: ["comment", "string", "number", "keyword", "plain"],
  },
  html: {
    re: /(<!--[\s\S]*?-->)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(<\/?[A-Za-z][\w.:-]*|\/?>)|()|()/g,
    groups: ["comment", "string", "keyword", "plain", "plain"],
  },
}

const HIGHLIGHT_SIZE_CAP = 200_000

export function tokenize(code: string, family: Family | null): Token[] {
  if (!family || code.length > HIGHLIGHT_SIZE_CAP) return [{ text: code, type: "plain" }]
  const spec = SPECS[family]
  const tokens: Token[] = []
  let last = 0
  spec.re.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = spec.re.exec(code)) !== null) {
    if (match[0].length === 0) { spec.re.lastIndex++; continue }
    if (match.index > last) tokens.push({ text: code.slice(last, match.index), type: "plain" })
    let type: TokenType = "plain"
    for (let groupIndex = 0; groupIndex < spec.groups.length; groupIndex++) {
      if (match[groupIndex + 1] !== undefined) { type = spec.groups[groupIndex]; break }
    }
    tokens.push({ text: match[0], type })
    last = spec.re.lastIndex
  }
  if (last < code.length) tokens.push({ text: code.slice(last), type: "plain" })
  return tokens
}

/** Split a token stream into per-line token arrays (multiline tokens split cleanly). */
export function tokensToLines(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]]
  for (const token of tokens) {
    const parts = token.text.split("\n")
    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
      if (partIndex > 0) lines.push([])
      if (parts[partIndex].length > 0) lines[lines.length - 1].push({ text: parts[partIndex], type: token.type })
    }
  }
  return lines
}

export const TOKEN_CLASS: Record<TokenType, string> = {
  plain: "",
  comment: "text-sc-dim italic",
  string: "text-emerald-400/90",
  number: "text-amber-300/90",
  keyword: "text-sc-accent",
  literal: "text-sky-300/90",
}

/** Highlighted, line-numbered code block. */
export function HighlightedCode({ code, path }: { code: string; path: string }) {
  const lines = tokensToLines(tokenize(code, familyFromPath(path)))
  return (
    <div className="font-mono text-[12px] leading-5 min-w-max">
      {lines.map((line, lineIndex) => (
        <div key={lineIndex} className="flex">
          <span className="w-10 shrink-0 select-none pr-3 text-right text-sc-dim/60 tabular-nums">{lineIndex + 1}</span>
          <span className="whitespace-pre text-sc-text">
            {line.length === 0 ? " " : line.map((token, tokenIndex) => (
              <span key={tokenIndex} className={TOKEN_CLASS[token.type]}>{token.text}</span>
            ))}
          </span>
        </div>
      ))}
    </div>
  )
}
