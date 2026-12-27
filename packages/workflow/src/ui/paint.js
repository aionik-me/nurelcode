import { cellWidth, truncateCells } from "./cells.js"

// Pure drawing helpers for the terminal UI: color mixing and contrast, torchlight, sparkline levels,
// gauges, the reading sweep, charts, a box's top edge and avatar tone runs. Colors are "#rrggbb"
// strings or the runtime's RGBA objects (channels from 0 to 1).
const BITS = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]]
const mixed = new Map()

export function channels(color) {
  if (typeof color === "string") return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) || 0)
  const values = [color?.r ?? 0, color?.g ?? 0, color?.b ?? 0]
  const scale = values.every((value) => value <= 1) ? 255 : 1
  return values.map((value) => Math.round(value * scale))
}

// Fractions are rounded to twentieths, which keeps the cache small and is finer than the
// eye can tell apart in a terminal cell.
export function mix(from, to, fraction) {
  const step = Math.round(Math.min(1, Math.max(0, fraction)) * 20)
  const a = channels(from)
  const b = channels(to)
  const key = `${a}|${b}|${step}`
  if (mixed.has(key)) return mixed.get(key)
  if (mixed.size > 512) mixed.clear()
  const color = `#${a.map((value, i) => Math.round(value + (b[i] - value) * step / 20).toString(16).padStart(2, "0")).join("")}`
  mixed.set(key, color)
  return color
}

// WCAG relative luminance and contrast ratio, from 1 (none) to 21 (black on white).
export function luminance(color) {
  const [r, g, b] = channels(color).map((value) => value / 255).map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (high + 0.05) / (low + 0.05)
}

// What a theme draws on. A transparent background shows the terminal's own, so it stands in
// as black or white, whichever the theme's text is made to be read on.
export function ground(theme) {
  return theme.background?.a === 0 ? luminance(theme.text) > 0.5 ? "#000000" : "#ffffff" : theme.background
}

const readable = new Map()

// The color itself when it reads on the background (3:1 by default), otherwise the least
// step toward the text color that does: registry colors may be pastels made for dark themes.
export function legible(color, background, text, ratio = 3) {
  const key = `${channels(color)}|${channels(background)}|${channels(text)}|${ratio}`
  if (readable.has(key)) return readable.get(key)
  if (readable.size > 512) readable.clear()
  const step = Array.from({ length: 21 }, (_, i) => i).find((i) => contrast(mix(color, text, i / 20), background) >= ratio) ?? 20
  const result = step ? mix(color, text, step / 20) : color
  readable.set(key, result)
  return result
}

// Which of a torch's tones each step shows: uneven, so the light flickers rather than pulses, and
// only ever to a neighbouring tone, so it stays gentle.
const FLICKER = [1, 0, 1, 2, 1, 1, 0, 1, 2, 2, 1, 0]

// A torch-lit accent's color at a clock tick (src/ui/clock.js; src/design.js torchLit says when):
// one of three warm tones from the theme, the accent's own color warmed halfway to the theme's
// warning color, that warning color, and that deepened toward its error color, a step every other tick.
export function torchTone(theme, color, tick) {
  const tones = [mix(color, theme.warning, 0.5), mix(color, theme.warning, 1), mix(theme.warning, theme.error, 0.4)]
  return tones[FLICKER[Math.floor(tick / 2) % FLICKER.length]]
}

export function sparkCells(values, levels) {
  if (!values.length) return []
  const low = Math.min(...values)
  const high = Math.max(...values)
  return values.map((value) => {
    const level = high > low ? (value - low) / (high - low) : 0.5
    return { glyph: levels[Math.round(level * (levels.length - 1))], level }
  })
}

export function gaugeCells(fraction, width) {
  const on = Math.round(width * Math.min(1, Math.max(0, fraction || 0)))
  return { on, off: width - on }
}

// Where the reading indicator's block starts: it bounces between the ends, one cell every
// two ticks, because a prompt's total size is unknown until generation starts.
export function sweepOffset(tick, width, size = 3) {
  const span = Math.max(1, width - size)
  const step = Math.floor(tick / 2) % (2 * span)
  return step < span ? step : 2 * span - step
}

export function chartLines(values, width, height, style = "braille") {
  if (!values.length || width < 1 || height < 1) return Array.from({ length: Math.max(0, height) }, () => " ".repeat(Math.max(0, width)))
  if (style === "braille") return brailleLines(values, width, height)
  return columnLines(values, width, height, style === "ascii" ? [] : ["▁", "▂", "▃", "▄", "▅", "▆", "▇"], style === "ascii" ? "#" : "█")
}

function sample(values, count) {
  return Array.from({ length: count }, (_, i) => values[Math.min(values.length - 1, Math.floor(i * values.length / count))])
}

// A line chart in braille dots (2 × 4 per cell); consecutive points are joined vertically.
function brailleLines(values, width, height) {
  const points = sample(values, width * 2)
  const low = Math.min(...points)
  const high = Math.max(...points)
  const dots = height * 4
  const grid = Array.from({ length: height }, () => Array(width).fill(0))
  points.reduce((previous, value, x) => {
    const y = high > low ? Math.round((1 - (value - low) / (high - low)) * (dots - 1)) : Math.floor(dots / 2)
    for (let row = Math.min(y, previous ?? y); row <= Math.max(y, previous ?? y); row++) grid[Math.floor(row / 4)][Math.floor(x / 2)] |= BITS[row % 4][x % 2]
    return y
  }, undefined)
  return grid.map((row) => row.map((bits) => String.fromCharCode(0x2800 + bits)).join(""))
}

// Columns from the bottom up: full cells, then one partial cell from `partial`.
function columnLines(values, width, height, partial, full) {
  const points = sample(values, width)
  const high = Math.max(...points)
  const perRow = partial.length + 1
  const units = points.map((value) => high > 0 ? Math.round(value / high * height * perRow) : 0)
  return Array.from({ length: height }, (_, line) => {
    const row = height - 1 - line
    return units.map((unit) => {
      const filled = unit - row * perRow
      if (filled >= perRow) return full
      return filled > 0 ? partial[filled - 1] : " "
    }).join("")
  })
}

// What a framed box `width` cells wide shows along its top edge from the third cell to the third
// last, where the runtime draws a box's title (between a corner and the line beside it at each end):
// the title in the design's banner ends, cut to fit inside them, then the design's battlements,
// counted from the box's left corner so they stay put as the title changes. A design with neither,
// or a box not laid out yet (width 0), shows the title as it is. Every framed box's top edge comes
// from here: the views' (DesignBox, src/ui/blocks.jsx) and the comms graph's (src/ui/canvas.js).
export function boxTitle(glyphs, width, title) {
  const room = width - 4
  if ((!glyphs.battlements && !glyphs.banner) || room < 1) return title
  const banner = glyphs.banner
  const plain = title && cellWidth(title) <= room ? title : ""
  // A title cut for its banner keeps its closing space and a few letters before the ellipsis.
  const shown = !banner || !title ? plain
    : cellWidth(title) + 2 <= room ? `${banner[0]}${title}${banner[1]}`
      : room >= 7 ? `${banner[0]}${truncateCells(title.trimEnd(), room - 3, glyphs.ellipsis)} ${banner[1]}` : plain
  const pattern = [...glyphs.battlements ?? ""]
  const used = cellWidth(shown)
  return shown + Array.from({ length: pattern.length ? room - used : 0 }, (_, i) => pattern[(used + i + 2) % pattern.length]).join("")
}

export function toneRuns(row, tones) {
  const cells = [...row]
  return cells.reduce((runs, glyph, i) => {
    const tone = tones[i] ?? "b"
    const last = runs.at(-1)
    if (last?.tone === tone) last.text += glyph
    else runs.push({ text: glyph, tone })
    return runs
  }, [])
}
