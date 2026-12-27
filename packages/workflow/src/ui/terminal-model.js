import { mix } from "./paint.js"
import { cellWidth } from "./cells.js"

// What the docked terminal (src/ui/terminal.jsx) needs that is not drawing: its shells' grid in
// the dock (where the dock sits is ./dock-model.js, shared with the Files panel), the bytes a key, a
// paste or the mouse wheel sends to the shell, and the colors of the shell's 256-color palette in
// the current theme.

// The shell's columns and rows inside a dock: its border, the tab row and the key hints. Split, two
// shells share them, side by side ("row") or one above the other ("column"), a divider between.
export function gridOf(shape, across) {
  const cols = Math.max(10, shape.width - 2)
  const rows = Math.max(3, shape.height - 4)
  if (across === "row") return { cols: Math.max(10, Math.floor((cols - 1) / 2)), rows }
  if (across === "column") return { cols, rows: Math.max(3, Math.floor((rows - 1) / 2)) }
  return { cols, rows }
}

// A split dock shows its two shells side by side when it stands beside the chat or over it, one
// above the other below the chat; flipped, the other way.
export function splitAcross(shape, flipped) {
  const across = shape.side === "bottom" && !shape.full ? "column" : "row"
  if (!flipped) return across
  return across === "row" ? "column" : "row"
}

// The rows of the terminal switcher (Ctrl+X S): the open shells, those closed lately (newest first)
// to reopen, and a new shell or command. Each says where it is and what ran last; values name what
// to do: open:<key>, closed:<index>, new, run.
export function switcherOptions(open, closed, { now = Date.now(), home = "", leader = "" } = {}) {
  const where = (terminal) => {
    const last = typedCommand(terminal.entered)
    return [terminal.command ? `runs ${terminal.command}` : last ? `last: ${last}` : "", shortPath(terminal.screen?.cwd || terminal.cwd || "", home)]
  }
  const state = (terminal) => terminal.status !== "exited" ? "" : terminal.exitCode === 0 ? "done" : `exited${terminal.exitCode === undefined ? "" : ` ${terminal.exitCode}`}`
  return [
    ...open.map((terminal, index) => ({ title: `${index + 1} ${tabLabel({ title: terminal.title, screenTitle: terminal.screen?.title })}`, value: `open:${terminal.key}`, category: "Open",
      description: [...where(terminal), state(terminal)].filter(Boolean).join(" · ") })),
    ...closed.map((terminal, index) => ({ title: tabLabel({ title: terminal.title, screenTitle: terminal.screen?.title }), value: `closed:${index}`, category: "Recently closed",
      description: [`closed ${ago(now - (terminal.closedAt ?? now))}`, ...where(terminal)].filter(Boolean).join(" · ") })),
    { title: "New shell", value: "new", category: "Start", description: leader ? `${leader} n in the terminal` : "" },
    { title: "Run a command in a new tab…", value: "run", category: "Start", description: `Its output stays as a tab named by the command${leader ? ` · ${leader} p` : ""}` },
  ]
}

function shortPath(path, home) {
  return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path
}

function ago(ms) {
  if (ms < 60000) return "just now"
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m ago`
  return `${Math.floor(ms / 3600000)}h ago`
}

// The command a shell ran: the text typed after its prompt, read from the screen's own rows
// ({ rows, x }: the rows from the one the cursor stood on at the line's first key, x its column
// then) once the shell has echoed the keys; input wrapped onto the rows below joins. A right-hand
// prompt drawn after it is left out.
export function typedCommand(entered) {
  if (!entered?.rows.length) return ""
  const rows = entered.rows.slice(0, entered.rows.findIndex((row) => !row.wrapped) + 1 || entered.rows.length)
  const typed = rows.map((row, index) => (index === 0 ? row.chars.slice(entered.x) : row.chars).join("")).join("")
  return typed.replace(/\s{4,}\S.*$/, "").trim()
}

// The bytes a key sends, as xterm sends them: application cursor keys when the program asked for
// them, modifiers as CSI 1;m, Alt as an Esc before the key, Ctrl with a letter as its control code.
const CURSOR = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" }
const TILDE = { insert: 2, delete: 3, pageup: 5, pagedown: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 }
const SS3 = { f1: "P", f2: "Q", f3: "R", f4: "S" }
const CONTROL_SYMBOLS = { "@": "\x00", space: "\x00", "[": "\x1b", "\\": "\x1c", "]": "\x1d", "^": "\x1e", _: "\x1f", "-": "\x1f", "/": "\x1f" }

export function keyBytes(event, modes = {}) {
  const name = event.name
  const alt = Boolean(event.meta || event.option)
  const modifier = 1 + (event.shift ? 1 : 0) + (alt ? 2 : 0) + (event.ctrl ? 4 : 0)
  if (Object.hasOwn(CURSOR, name)) {
    if (modifier > 1) return `\x1b[1;${modifier}${CURSOR[name]}`
    return `${modes.appCursor ? "\x1bO" : "\x1b["}${CURSOR[name]}`
  }
  if (Object.hasOwn(TILDE, name)) return `\x1b[${TILDE[name]}${modifier > 1 ? `;${modifier}` : ""}~`
  if (Object.hasOwn(SS3, name)) return modifier > 1 ? `\x1b[1;${modifier}${SS3[name]}` : `\x1bO${SS3[name]}`
  const prefix = alt ? "\x1b" : ""
  if (name === "return" || name === "enter") return `${prefix}\r`
  if (name === "backspace") return `${prefix}${event.ctrl ? "\x08" : "\x7f"}`
  if (name === "tab") return event.shift ? "\x1b[Z" : `${prefix}\t`
  if (name === "escape") return "\x1b"
  if (event.ctrl) {
    if (typeof name === "string" && /^[a-z]$/.test(name)) return `${prefix}${String.fromCharCode(name.charCodeAt(0) - 96)}`
    if (Object.hasOwn(CONTROL_SYMBOLS, name)) return `${prefix}${CONTROL_SYMBOLS[name]}`
  }
  if (name === "space") return `${prefix} `
  // Native Alt events may already include their Escape prefix. Only strip it from one printable
  // character: an unknown escape sequence must never turn into text after dropping its prefix.
  const text = alt && typeof event.sequence === "string" && /^\x1b[^\x00-\x1f\x7f]$/u.test(event.sequence) ? event.sequence.slice(1) : event.sequence
  if (typeof text === "string" && text.length && [...text].every((glyph) => glyph.codePointAt(0) >= 0x20 && glyph !== "\x7f")) return `${prefix}${text}`
  return undefined
}

// Pasted text: inside brackets when the program asked for them, so a shell does not run pasted
// lines; line ends as Enter sends them.
export function pasteBytes(text, modes = {}) {
  const body = text.replace(/\r\n?|\n/g, "\r").replace(/\x1b\[20[01]~/g, "")
  return modes.bracketedPaste ? `\x1b[200~${body}\x1b[201~` : body
}

// The mouse wheel: a program that asked for the mouse gets wheel events; a full-screen program that
// did not gets arrow keys (as terminals scroll less and man pages); the shell's own screen scrolls
// the scrollback, which { scroll } says.
export function wheelBytes(direction, { x, y, modes, alternate }) {
  if (modes.mouse) return modes.mouseSGR ? `\x1b[<${direction === "up" ? 64 : 65};${x + 1};${y + 1}M` : `\x1b[M${String.fromCharCode(32 + (direction === "up" ? 64 : 65), 33 + Math.min(x, 222), 33 + Math.min(y, 222))}`
  if (alternate) return (direction === "up" ? (modes.appCursor ? "\x1bOA" : "\x1b[A") : (modes.appCursor ? "\x1bOB" : "\x1b[B")).repeat(3)
  return { scroll: direction === "up" ? 3 : -3 }
}

// The shell's colors in the theme: the default foreground and background are the theme's, red,
// green, yellow and blue its error, success, warning and info colors, the others standard hues
// drawn toward the theme; the bright eight are the base eight lifted toward white (or, on a light
// theme, deepened). Colors 16-255 are xterm's cube and greys.
const STANDARD = ["#1d1f21", "#cc6666", "#b5bd68", "#f0c674", "#81a2be", "#b294bb", "#8abeb7", "#c5c8c6"]

export function terminalPalette(theme, light = false) {
  const hexOf = (color, fallback) => toHex(color) ?? fallback
  const background = hexOf(theme.background, light ? "#ffffff" : "#000000")
  const text = hexOf(theme.text, light ? "#000000" : "#e0e0e0")
  const base = [
    light ? mix(text, background, 0.1) : mix(background, text, 0.18),
    hexOf(theme.error, STANDARD[1]), hexOf(theme.success, STANDARD[2]), hexOf(theme.warning, STANDARD[3]), hexOf(theme.info, STANDARD[4]),
    mix(STANDARD[5], hexOf(theme.primary, STANDARD[5]), 0.25), mix(STANDARD[6], hexOf(theme.accent, STANDARD[6]), 0.25),
    light ? mix(background, text, 0.55) : mix(text, background, 0.12),
  ]
  const bright = base.map((color, index) => index === 0 ? (light ? mix(text, background, 0.35) : mix(background, text, 0.4)) : light ? mix(color, "#000000", 0.2) : mix(color, "#ffffff", 0.25))
  return { fg: text, bg: background, colors: [...base, ...bright] }
}

// An xterm color number as #rrggbb, in the palette's first sixteen.
export function xtermColor(number, palette) {
  if (number < 16) return palette.colors[number]
  if (number >= 232) {
    const level = (8 + (number - 232) * 10).toString(16).padStart(2, "0")
    return `#${level}${level}${level}`
  }
  const cube = number - 16
  return `#${[Math.floor(cube / 36), Math.floor(cube / 6) % 6, cube % 6].map((step) => (step ? 55 + step * 40 : 0).toString(16).padStart(2, "0")).join("")}`
}

// A cell's colors and look: inverse swaps them, dim draws the text toward the background, hidden
// text takes the background's color.
export function cellLook(style, palette, { cursor = false } = {}) {
  const colorOf = (value, fallback) => value === undefined ? fallback : typeof value === "string" ? value : xtermColor(value, palette)
  const bold = style.bold && typeof style.fg === "number" && style.fg < 8 ? style.fg + 8 : style.fg
  const fg = colorOf(bold, palette.fg)
  const bg = colorOf(style.bg, undefined)
  const swapped = Boolean(style.inverse) !== cursor
  const front = swapped ? bg ?? palette.bg : fg
  const back = swapped ? fg : bg
  return { fg: style.hidden ? back ?? palette.bg : style.dim ? mix(front, back ?? palette.bg, 0.4) : front, bg: back, bold: style.bold, italic: style.italic, underline: style.underline, strike: style.strike }
}

function toHex(color) {
  if (typeof color === "string") return /^#[0-9a-f]{6}/i.test(color) ? color.slice(0, 7) : undefined
  if (!color || typeof color.r !== "number") return undefined
  const scale = [color.r, color.g, color.b].every((value) => value <= 1) ? 255 : 1
  return `#${[color.r, color.g, color.b].map((value) => Math.round(value * scale).toString(16).padStart(2, "0")).join("")}`
}

// The start of the dock's key hints, which says where typed keys go and how to move them. Holding
// the keys: "typing in terminal", then the toggle (`key`, drawn as a chip two cells wider) or a
// click on `back` (the chat, or the view beside the dock) types there; else where they go
// (`elsewhere`) and how to bring them here. The longest form that fits `width` cells, as
// { status, key, label, cells }.
export function focusHint({ focused, key = "", back = "chat", elsewhere = "chat", width = Infinity }) {
  const or = key ? "or click" : "click"
  const short = key ? back : `click ${back}`
  const forms = focused
    ? [["typing in terminal ·", `${or} ${back} to type there`], ["typing in terminal ·", `${or} ${back}`], ["typing in terminal ·", short], ["terminal ·", short], ["", short]]
    : [[`typing in ${elsewhere} ·`, `${or} to type here`], [`typing in ${elsewhere} ·`, `${or} here`], ["", `${or} here`], ["", key ? "type here" : "click here"]]
  const shaped = forms.map(([status, label]) => ({ status, key, label, cells: (status ? cellWidth(status) + 1 : 0) + (key ? cellWidth(key) + 3 : 0) + cellWidth(label) }))
  return shaped.find((form) => form.cells <= width) ?? shaped.at(-1)
}

// A tab's label: the program's title when it set one, else what it was opened for.
export function tabLabel(terminal) {
  const title = (terminal.screenTitle || terminal.title || "shell").replace(/\s+/g, " ").trim()
  return title.length > 24 ? `${title.slice(0, 23)}…` : title
}
