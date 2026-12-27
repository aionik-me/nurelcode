import { agentLook } from "./appearance.js"
import { resolveTheme } from "./theme.js"
import { PACKS, avatarFrame, roleAvatar } from "./ui/avatars.js"
import { asciiText, cellWidth, truncateCells } from "./ui/cells.js"
import { channels, legible, mix } from "./ui/paint.js"

// NurelCode's exit graphic, printed once after the runtime restores the terminal: the wordmark
// swept through the colors of every theme, a swatch for each theme, the team's avatars and the
// session to continue. Pure: the caller hands in the themes, the team and what the terminal takes.

// The wordmark's letters in full blocks; the double-line shadow is traced from them.
const LARGE = {
  N: ["###...##", "####..##", "##.##.##", "##..####", "##...###"],
  U: ["##...##", "##...##", "##...##", "##...##", ".#####."],
  R: ["######.", "##...##", "######.", "##..##.", "##...##"],
  E: ["######", "##....", "#####.", "##....", "######"],
  L: ["##....", "##....", "##....", "##....", "######"],
  C: [".#####", "##....", "##....", "##....", ".#####"],
  O: [".#####.", "##...##", "##...##", "##...##", ".#####."],
  D: ["######.", "##...##", "##...##", "##...##", "######."],
}
// The compact wordmark's letters: five pixels tall, two pixels to a cell in half blocks.
const SMALL = {
  N: ["#..#", "##.#", "#.##", "#..#", "#..#"],
  U: ["#.#", "#.#", "#.#", "#.#", "###"],
  R: ["##.", "#.#", "##.", "#.#", "#.#"],
  E: ["###", "#..", "##.", "#..", "###"],
  L: ["#..", "#..", "#..", "#..", "###"],
  C: ["###", "#..", "#..", "#..", "###"],
  O: ["###", "#.#", "#.#", "#.#", "###"],
  D: ["##.", "#.#", "#.#", "#.#", "##."],
}
// The shadow is the letters' outline moved half a cell down and right, so a blank cell's line
// follows from which of its up-left, up and left neighbours are filled.
const SHADOW = { 100: "╝", "010": "╚", "001": "╗", 110: "═", 101: "║", "011": "╬", 111: "╔" }
const HALF = { "00": " ", 10: "▀", "01": "▄", 11: "█" }
// NurelCode's own colors, for when no theme file could be read.
const NURELCODE = { name: "nurelcode", label: "NurelCode", primary: "#75e6a5", accent: "#a1e8c2",
  colors: { primary: "#75e6a5", secondary: "#66d5b0", accent: "#a1e8c2", success: "#75e6a5", warning: "#e6be7a", error: "#f1878e", info: "#7ad9ca", text: "#e1eee6", textMuted: "#7f9b8a" } }
const INDENT = 2

/**
 * The exit graphic for a finished session. Full at 80 columns and wider, compact from 40 and a
 * single logo line below that; an ASCII design gets only printable ASCII and color false gets
 * no escape sequences.
 * @param {{ columns?: number, color?: "truecolor" | "256" | false, ascii?: boolean, logo?: string,
 *   themes?: { name: string, label: string, primary: string, accent: string }[],
 *   active?: { name?: string, label: string, colors?: Record<string, string> },
 *   team?: { id: string, pack: string, icon?: string, color?: string, custom?: object }[],
 *   session: { title: string, id: string } }} input
 */
// tier and fit: the glyph tier the terminal draws and its fitter (src/font-tier.js), for the team's avatars.
export function renderExitLogo({ columns = 80, color = "truecolor", ascii = false, tier, fit, logo, themes = [], active, team = [], session }) {
  const width = Number.isFinite(columns) && columns > 0 ? columns : 80
  const stops = byHue(themes.length ? themes : [NURELCODE])
  // Light themes' colors are dark; the wordmark lifts them so the sweep reads evenly on a
  // dark terminal, while the swatches keep every theme's exact colors.
  const glow = stops.map((stop) => ({ primary: legible(stop.primary, "#000000", "#ffffff", 6), accent: legible(stop.accent, "#000000", "#ffffff", 6) }))
  // The design's logo badge, unless it would break ASCII-safe output.
  const badge = typeof logo === "string" && !/\p{Cc}/u.test(logo) && (!ascii || /^[\x20-\x7e]+$/.test(logo)) ? logo : undefined
  const look = { color, ascii, tier, fit, stops, glow, active, colors: { ...NURELCODE.colors, ...active?.colors } }
  const mark = width >= 80 ? largeMark(ascii) : width >= 40 ? smallMark(ascii) : undefined
  const rows = mark ? [
    [],
    ...shine(mark, look).map((row) => pad(row, INDENT)),
    ...(color ? ribbon(mark[0].length, look).map((row) => pad(row, INDENT)) : [[]]),
    ...lineup(team, Math.min(width - INDENT, mark[0].length), look).map((row) => pad(row, INDENT + Math.max(0, Math.floor((mark[0].length - row.length) / 2)))),
    ...(team.length ? [[]] : []),
    ...details(session, width, badge, look),
  ] : [banner(badge, look), ...details(session, width, undefined, look)]
  return [...rows.map((row) => paint(row, color)), "", ""].join("\n")
}

/** A theme's swatch: its label and dark-mode primary and accent, or undefined when either is not a plain color. */
export function themeSwatch(name, document) {
  const colors = resolveTheme(document, "dark")
  if (![colors.primary, colors.accent].every((value) => typeof value === "string" && value.startsWith("#"))) return undefined
  const plain = Object.fromEntries(Object.entries(colors).filter(([, value]) => typeof value === "string" && value.startsWith("#")).map(([key, value]) => [key, value.slice(0, 7)]))
  return { name, label: typeof document.nurelcode?.label === "string" ? document.nurelcode.label : name, primary: plain.primary, accent: plain.accent, colors: plain }
}

/** How the terminal takes color: 24-bit when it says so, 256 colors otherwise, none for NO_COLOR, a dumb terminal or a non-terminal. */
export function colorMode(env, tty) {
  if (!tty || env.NO_COLOR || env.TERM === "dumb") return false
  return /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "") ? "truecolor" : "256"
}

/** The team in the exit graphic: the coordinator, then enabled coders, other agents and helpers, each in its registry look or the theme's cast. */
export function exitTeam(roster, looks = {}, avatars = new Map(), cast) {
  if (!roster?.coordinator) return []
  const rank = (item) => item.main ? 0 : item.role === "coder" ? 1 : item.kind === "agent" ? 2 : 3
  return [{ ...roster.coordinator, main: true }, ...(roster.specialists ?? []).filter((item) => item.enabled !== false && item.id !== roster.coordinator.id)]
    .map((item, order) => ({ item, order })).sort((a, b) => rank(a.item) - rank(b.item) || a.order - b.order)
    .map(({ item }) => {
      const look = agentLook(looks, item)
      return { id: item.id, pack: PACKS.includes(look.avatar) ? look.avatar : roleAvatar(item, cast), icon: look.icon, color: look.color, custom: avatars.get(look.avatar) }
    })
}

// Themes ordered around the color wheel from NurelCode's own green, so the wordmark sweeps
// through them like a spectrum and comes home again.
function byHue(themes) {
  const start = hue(themes.find((theme) => theme.name === "nurelcode")?.primary ?? themes[0].primary)
  return themes.toSorted((a, b) => (hue(a.primary) - start + 360) % 360 - (hue(b.primary) - start + 360) % 360 || a.name.localeCompare(b.name))
}

function hue(color) {
  const [r, g, b] = channels(color).map((value) => value / 255)
  const max = Math.max(r, g, b)
  const range = max - Math.min(r, g, b)
  if (range === 0) return 0
  const sector = max === r ? ((g - b) / range + 6) % 6 : max === g ? (b - r) / range + 2 : (r - g) / range + 4
  return sector * 60
}

// The theme colors at a column: each theme's swatch sits under its own stretch of the
// wordmark, and the colors blend between neighbours.
function along(stops, key, column, width) {
  const at = Math.min(stops.length - 1, Math.max(0, (column + 0.5) / width * stops.length - 0.5))
  const index = Math.min(stops.length - 2, Math.floor(at))
  return stops.length === 1 ? stops[0][key] : mix(stops[index][key], stops[index + 1][key], at - index)
}

function letters(font, gap, space) {
  const words = ["NUREL", "CODE"].map((word) => [...word].map((letter) => font[letter]))
  return font.N.map((_, row) => words.map((word) => word.map((letter) => letter[row]).join(".".repeat(gap))).join(".".repeat(space)))
}

// ASCII-safe letters are plain #, without the box-drawing shadow.
function largeMark(ascii) {
  const bitmap = letters(LARGE, 1, 3)
  if (ascii) return pixels(bitmap)
  const filled = (row, column) => bitmap[row]?.[column] === "#"
  return Array.from({ length: bitmap.length + 1 }, (_, row) => Array.from({ length: bitmap[0].length + 1 }, (_, column) => {
    if (filled(row, column)) return { glyph: "█", part: "face" }
    const glyph = SHADOW[`${+filled(row - 1, column - 1)}${+filled(row - 1, column)}${+filled(row, column - 1)}`]
    return glyph ? { glyph, part: "shade" } : { glyph: " " }
  }))
}

function smallMark(ascii) {
  const bitmap = letters(SMALL, 1, 2)
  if (ascii) return pixels(bitmap)
  return [0, 2, 4].map((top) => [...bitmap[top]].map((pixel, column) => {
    const glyph = HALF[`${+(pixel === "#")}${+(bitmap[top + 1]?.[column] === "#")}`]
    return glyph === " " ? { glyph } : { glyph, part: "face" }
  }))
}

const pixels = (bitmap) => bitmap.map((row) => [...row].map((pixel) => pixel === "#" ? { glyph: "#", part: "face" } : { glyph: " " }))

// Letter faces run from each theme's primary at the top toward its accent at the foot; the
// shadow is drawn in the accent.
function shine(mark, look) {
  if (!look.color) return mark
  const width = mark[0].length
  const columns = Array.from({ length: width }, (_, x) => ({ primary: along(look.glow, "primary", x, width), accent: along(look.glow, "accent", x, width) }))
  return mark.map((row, y) => row.map((cell, x) => !cell.part ? cell : {
    ...cell, fg: cell.part === "shade" ? columns[x].accent : mix(columns[x].primary, columns[x].accent, y / mark.length * 0.6),
  }))
}

// One swatch per theme under its stretch of the wordmark, primary over accent, with a marker
// under the theme in use.
function ribbon(width, look) {
  const edges = Array.from({ length: look.stops.length + 1 }, (_, i) => Math.round(i * width / look.stops.length))
  // Swatches keep a one-cell gap between them when all are wide enough; narrow ones join up.
  const gap = width / look.stops.length >= 3.5 ? 1 : 0
  const spans = look.stops.map((stop, i) => ({ stop, from: edges[i], end: edges[i + 1], size: edges[i + 1] - edges[i] - gap }))
  const swatches = spans.flatMap((span) => Array.from({ length: span.end - span.from }, (_, x) => x >= span.size ? { glyph: " " }
    : look.ascii ? { glyph: " ", bg: x < span.size / 2 ? span.stop.primary : span.stop.accent } : { glyph: "▀", fg: span.stop.primary, bg: span.stop.accent }))
  const active = spans.find((span) => span.stop.name === look.active?.name)
  const at = active ? active.from + Math.floor((active.size - 1) / 2) : -1
  return [swatches, Array.from({ length: at + 1 }, (_, x) => x === at ? { glyph: look.ascii ? "^" : "▲", fg: active.stop.primary } : { glyph: " " })]
}

// The team's avatars side by side, idle, as many as fit; the rest are counted.
function lineup(team, width, look) {
  if (!team.length) return []
  const tones = (value) => {
    const base = typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : Object.hasOwn(look.colors, value) ? look.colors[value] : look.colors.primary
    return { d: mix(look.colors.textMuted, base, 0.35), b: base, h: mix(base, look.colors.text, 0.3) }
  }
  const frames = team.map((member) => ({ frame: avatarFrame(member.pack, "idle", 0, { ascii: look.tier ? false : look.ascii, tier: look.tier, fit: look.fit, icon: member.icon, custom: member.custom }), tones: tones(member.color) }))
  const sizes = frames.map((item) => cellWidth(item.frame.rows[0]) + 3)
  const room = (shown) => sizes.slice(0, shown).reduce((sum, size) => sum + size, 0) - 3 + (shown < team.length ? 5 : 0)
  const shown = Array.from({ length: team.length }, (_, i) => team.length - i).find((count) => room(count) <= width) ?? 0
  const more = shown < team.length ? `+${team.length - shown}` : ""
  return [0, 1, 2].map((row) => [
    ...frames.slice(0, shown).flatMap((item, i) => [...(i ? cells("   ") : []),
      ...[...item.frame.rows[row]].map((glyph, x) => ({ glyph, fg: look.color ? item.tones[item.frame.tones[row][x]] : undefined }))]),
    ...(more ? cells(`${shown ? "  " : ""}${row === 1 ? more : " ".repeat(more.length)}`, { dim: true }) : []),
  ])
}

function details(session, width, logo, look) {
  const label = (text) => cells(" ".repeat(INDENT) + text.padEnd(10), { dim: true })
  const safe = (text) => look.ascii ? asciiText(text) : text
  // Titles are model-generated; never pass terminal control sequences through.
  const title = truncateCells(safe(session.title.replace(/[\x00-\x1f\x7f-\x9f]/g, "")), Math.max(8, width - INDENT - 11), look.ascii ? "..." : "…")
  const theme = typeof look.active?.label === "string" ? safe(look.active.label.replace(/[\x00-\x1f\x7f-\x9f]/g, "")) : ""
  return [
    [...label("Session"), ...cells(title)],
    [...label("Continue"), ...cells(`nurelcode -s ${session.id}`, { fg: look.color ? look.colors.primary : undefined })],
    ...(theme ? [[...label("Theme"), ...(logo ? cells(`${logo} `, { fg: look.color ? look.colors.primary : undefined }) : []), ...cells(theme)]] : []),
  ]
}

// The logo on one line for a narrow terminal, each letter in another theme's color.
function banner(logo, look) {
  const mark = logo ?? (look.ascii ? "//" : "◢◤")
  return [...cells(`${" ".repeat(INDENT)}${mark} `, { fg: look.color ? look.colors.primary : undefined }),
    ...[..."NurelCode"].map((glyph, x) => ({ glyph, fg: look.color ? along(look.glow, "primary", x, 9) : undefined }))]
}

const cells = (text, style = {}) => [...text].map((glyph) => ({ glyph, ...style }))
const pad = (row, count) => [...cells(" ".repeat(count)), ...row]

// A row of cells as terminal text: one SGR sequence per run of equal style, reset at the end.
function paint(row, color) {
  const used = row.slice(0, row.findLastIndex((cell) => cell.glyph !== " " || cell.bg) + 1)
  if (!color) return used.map((cell) => cell.glyph).join("")
  const runs = used.reduce((all, cell) => {
    const style = [cell.dim ? "2" : "", cell.fg ? sgr(cell.fg, 38, color) : "", cell.bg ? sgr(cell.bg, 48, color) : ""].filter(Boolean).join(";")
    const last = all.at(-1)
    if (last?.style === style) last.text += cell.glyph
    else all.push({ style, text: cell.glyph })
    return all
  }, [])
  return runs.map((run, i) => `${run.style || i ? `\x1b[${["0", run.style].filter(Boolean).join(";")}m` : ""}${run.text}`).join("") + (runs.some((run) => run.style) ? "\x1b[0m" : "")
}

function sgr(color, layer, mode) {
  const [r, g, b] = channels(color)
  return mode === "truecolor" ? `${layer};2;${r};${g};${b}` : `${layer};5;${xterm256(r, g, b)}`
}

// The nearest color in the xterm 256-color palette: its 6x6x6 cube or its gray ramp.
function xterm256(r, g, b) {
  const levels = [0, 95, 135, 175, 215, 255]
  const cube = [r, g, b].map((value) => levels.reduce((best, level, i) => Math.abs(level - value) < Math.abs(levels[best] - value) ? i : best, 0))
  const gray = Math.min(23, Math.max(0, Math.round(((r + g + b) / 3 - 8) / 10)))
  const distance = (values) => values.reduce((sum, value, i) => sum + (value - [r, g, b][i]) ** 2, 0)
  return distance(cube.map((i) => levels[i])) <= distance(Array(3).fill(8 + gray * 10)) ? 16 + 36 * cube[0] + 6 * cube[1] + cube[2] : 232 + gray
}
