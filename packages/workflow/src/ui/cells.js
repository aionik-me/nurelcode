// What a string occupies in a terminal: wide East Asian characters and emoji shown as
// pictures take two cells, combining marks none, and control characters are dropped.
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" })
const WIDE = [[0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf],
  [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f],
  [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd]]

function clusterWidth(cluster) {
  const code = cluster.codePointAt(0)
  if (code === undefined || code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0
  if (/^[\p{M}\p{Cf}]+$/u.test(cluster)) return 0
  if (/\p{Emoji_Presentation}/u.test(cluster) || (cluster.includes("\ufe0f") && /\p{Extended_Pictographic}/u.test(cluster))) return 2
  return WIDE.some(([from, to]) => code >= from && code <= to) ? 2 : 1
}

// Printable ASCII is one cell a character; most text is, and measuring it cluster by cluster
// made long agent output slow to lay out.
export const PRINTABLE = /^[\x20-\x7e]*$/
// Border, block and icon glyphs are measured again on every frame of an animated view. The widths
// of short strings are kept; long text is not, so agent output never fills the map.
const widths = new Map()

export function cellWidth(text) {
  const value = String(text)
  if (PRINTABLE.test(value)) return value.length
  const known = widths.get(value)
  if (known !== undefined) return known
  let width = 0
  for (const { segment } of segmenter.segment(value)) width += clusterWidth(segment)
  if (value.length > 8) return width
  if (widths.size >= 4096) widths.clear()
  widths.set(value, width)
  return width
}

export function stripControl(text) {
  return String(text).replace(/\u001b|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
}

const ASCII = { "·": "-", "—": "-", "–": "-", "→": "->", "←": "<-", "↳": ">", "⏎": "enter", "⤢": ">", "…": "...", "✕": "x", "×": "x",
  "●": "o", "○": "o", "◆": "*", "★": "*", "▲": "^", "■": "#", "▶": ">", "◀": "<", "“": "\"", "”": "\"", "‘": "'", "’": "'",
  "↑": "^", "↓": "v", "▸": ">", "▾": "v", "•": "*", "▏": "|", "≥": ">=", "⇄": "<>" }

// For ASCII designs: common symbols spelled in ASCII, anything else as "?".
export function asciiText(text) {
  return String(text).replace(/[^\x20-\x7e\n]/gu, (char) => ASCII[char] ?? "?")
}

// Untrusted text for one terminal line: no control characters and no line breaks. JSON
// errors repeat the bad input, so a hostile file could otherwise print escape sequences.
export function oneLine(text) {
  return stripControl(text).replace(/\s+/g, " ")
}

// At most `cells` wide; when something is cut, the result ends with the ellipsis.
export function truncateCells(text, cells, ellipsis = "…") {
  const value = stripControl(text)
  if (cellWidth(value) <= cells) return value
  if (cells <= 0) return ""
  const room = cells - cellWidth(ellipsis)
  if (PRINTABLE.test(value)) return value.slice(0, Math.max(0, room)) + ellipsis
  let out = ""
  let width = 0
  for (const { segment } of segmenter.segment(value)) {
    const next = clusterWidth(segment)
    if (width + next > room) break
    out += segment
    width += next
  }
  return out + ellipsis
}

// One line of text as rows at most `cells` wide: broken at spaces where it can, inside a word
// too long for a row, never inside a character. Leading spaces (indentation) are kept.
// The last row's width is kept as it grows, so wrapping takes time in proportion to the text.
export function wrapCells(text, cells) {
  const width = Math.max(1, cells)
  const rows = [""]
  const last = { used: 0 }
  const start = (token, used) => {
    rows.push(token)
    last.used = used
  }
  for (const token of stripControl(text).split(/( +)/).filter(Boolean)) {
    const size = cellWidth(token)
    if (last.used + size <= width) {
      rows[rows.length - 1] += token
      last.used += size
      continue
    }
    if (token.startsWith(" ")) start("", 0)
    else if (size <= width) start(token, size)
    else for (const { segment } of segmenter.segment(token)) {
      const next = clusterWidth(segment)
      if (last.used + next > width) start("", 0)
      rows[rows.length - 1] += segment
      last.used += next
    }
  }
  return rows.map((row) => row.trimEnd())
}

export function padCells(text, cells, ellipsis = "…") {
  const value = truncateCells(text, cells, ellipsis)
  return value + " ".repeat(Math.max(0, cells - cellWidth(value)))
}
