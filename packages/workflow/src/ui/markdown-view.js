// The editor's Markdown preview (./editor.jsx, Alt+P): each source line drawn as it reads, line for
// line, so the editor's scrolling and line numbers still hold: headings without their marks, list
// bullets as •, quotes behind a bar, rules as a line, fenced code as code, and **strong**,
// *emphasis*, `code` and [links](url) inline. A run's kind is one of the editor's syntax looks.

/** Which source lines are inside a fenced code block, its fences included. */
export function fencedLines(lines) {
  return lines.reduce((state, line) => {
    const fence = /^\s{0,3}(```|~~~)/.test(line)
    state.marks.push(state.open || fence)
    if (fence) state.open = !state.open
    return state
  }, { open: false, marks: [] }).marks
}

/** One source line as runs { text, kind }, kind undefined for plain text. */
export function markdownLine(line, { fenced = false, width = 80 } = {}) {
  if (fenced) return [{ text: line, kind: "code" }]
  const heading = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
  if (heading) return [{ text: heading[2], kind: "heading" }]
  if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return [{ text: "─".repeat(Math.max(3, width)), kind: "quote" }]
  const quote = /^\s{0,3}>\s?(.*)$/.exec(line)
  if (quote) return [{ text: "│ ", kind: "quote" }, ...inline(quote[1]).map((run) => ({ ...run, kind: run.kind ?? "quote" }))]
  const bullet = /^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line)
  if (bullet) return [{ text: `${bullet[1]}${bullet[2] === undefined ? "•" : bullet[2] === " " ? "☐" : "☑"} `, kind: "keyword" }, ...inline(bullet[3])]
  return inline(line)
}

function inline(text) {
  const matches = [...text.matchAll(/(\*\*|__)(.+?)\1|`([^`]+)`|\[([^\][]+)\]\(([^)\s]+)\)|(?<![\w*])\*(?!\s)([^*]+?)\*(?!\w)|(?<!\w)_(?!\s)([^_]+?)_(?!\w)/g)]
  const ends = matches.map((match) => match.index + match[0].length)
  return [...matches.flatMap((match, index) => [{ text: text.slice(index ? ends[index - 1] : 0, match.index) }, styled(match)]),
    { text: text.slice(ends.at(-1) ?? 0) }].filter((run) => run.text)
}

function styled(match) {
  if (match[2] !== undefined) return { text: match[2], kind: "strong" }
  if (match[3] !== undefined) return { text: match[3], kind: "code" }
  if (match[4] !== undefined) return { text: match[4], kind: "link" }
  return { text: match[6] ?? match[7], kind: "emphasis" }
}
