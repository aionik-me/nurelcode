import { TUI_DIALOG_WIDTH } from "../engine/ui.js"
import { listed, noteLine } from "../launch-choice.js"
import { cellWidth, oneLine, truncateCells, wrapCells } from "./cells.js"

// What the terminal UI says of the launch's notes (src/launch-choice.js launchNotes): a toast short
// whatever they are (launchSummary), a count in the sidebar (notesNotice), and Launch notes (/notes,
// notesView) listing every one in full by group, wrapped to the terminal. Tones are theme color names.
export const NOTE_GROUPS = {
  models: { title: "Models and servers", topic: "models and servers" },
  project: { title: "Project", topic: "this project" },
  session: { title: "This session", topic: "this session" },
}

// The text width of the runtime's toast: at most 60 columns and 6 less than the terminal, of which
// its border and padding take 6.
export function toastWidth(columns) {
  return Math.max(10, Math.min(60, columns - 6) - 6)
}

// The toast's message, at most three rows of width: the notes themselves when they fit, else the
// models that cannot serve and on which servers, how many other notes there are, and that /notes
// lists them; one long note alone is begun.
export function launchSummary(notes, width) {
  // The runtime's toast wraps a row holding a symbol (·, …) a cell sooner than its cells say, so
  // each counts two here.
  const rows = (text) => text.split("\n").reduce((count, line) => count + wrapCells(line.replace(/[^\x20-\x7e]/gu, "##"), width).length, 0)
  const whole = notes.map((note) => oneLine(noteLine(note))).join("\n")
  if (rows(whole) <= 3) return whole
  const hint = `/notes shows ${notes.length === 1 ? "it" : "them"} in full`
  const down = notes.filter((note) => note.models)
  const servers = [...down.reduce((counts, note) => counts.set(note.server, (counts.get(note.server) ?? 0) + note.models.length), new Map())]
  const models = servers.reduce((sum, [, count]) => sum + count, 0)
  const others = notes.length - down.length
  const what = models === 1 ? `${down[0].models[0]} unavailable` : `${counted(models, "model")} unavailable`
  const rest = others ? ` · ${counted(others, "other note")}` : ""
  const headlines = down.length ? [
    ...servers.length > 1 ? [`${what}: ${servers.map(([server, count]) => `${count} on ${server}`).join(", ")}${rest}`] : [],
    `${what} on ${listed(servers.map(([server]) => server))}${rest}`,
    `${what} on ${counted(servers.length, "server")}${rest}`,
  ] : notes.length === 1 ? [begun(whole, rows)] : [`${counted(notes.length, "launch note")}: ${Object.entries(NOTE_GROUPS).map(([group, about]) => [notes.filter((note) => note.group === group).length, about.topic])
    .filter(([count]) => count).map(([count, topic]) => `${count} on ${topic}`).join(", ")}`]
  return headlines.map((headline) => `${headline}\n${hint}`).find((message) => rows(message) <= 3) ?? `${counted(notes.length, "launch note")} · /notes`
}

// Whether the toast says the notes, in a session already told some: told is the notes each session
// has been told (their lines, kept in the runtime's store across UIs, so one attached to the session
// again, as a remote session's reconnect does, does not say them again), at most TOLD_SESSIONS of
// them, the latest; key is the session. Returns { tell (a note is new to it), told (with these) }.
const TOLD_SESSIONS = 20
export function notesToTell(told, key, notes) {
  const before = new Set(told[key] ?? [])
  const lines = notes.map((note) => noteLine(note))
  const kept = Object.entries(told).filter(([session]) => session !== key).slice(1 - TOLD_SESSIONS)
  return { tell: lines.some((line) => !before.has(line)), told: Object.fromEntries([...kept, [key, [...new Set([...before, ...lines])]]]) }
}

// The sidebar's line for the launch's notes, which opens Launch notes: how many there are, in amber
// while one asks something of the user (a server or model that cannot serve, a project problem),
// muted while every one only says how this session runs as the user chose it to (kind "context":
// allow-all's mode). Launch notes lists every note alike.
export function notesNotice(notes) {
  if (!notes.length) return undefined
  return { text: `${counted(notes.length, "launch note")} · /notes`, color: notes.every((note) => note.kind === "context") ? "textMuted" : "warning" }
}

// The Launch notes dialog at a terminal of columns by rows: the width its lines are wrapped to (its
// xlarge size, capped at the terminal less 2, less our padding, the scrollbar and a column clear of
// it: 72 at 80 columns), the rows they scroll in (it opens a quarter down; its title, keys, gaps and
// padding take 6 more rows, as the Information dialog's: 12 at 80x24), its lines and the footer
// beside its ok. glyph draws text as the design does (an ASCII one spells symbols out), before it
// is measured. checking: the launch's checks still run, so their notes are still to come.
export function notesView(notes, { columns, rows, glyph = (text) => text, checking = false }) {
  const width = Math.max(16, Math.min(TUI_DIALOG_WIDTH.xlarge, columns - 2) - 6)
  const height = Math.max(1, Math.min(30, rows - Math.ceil(rows / 4) - 6))
  // A wrapped text hangs under its first row's marker.
  const wrap = (text, marker, tone, bold = false) => {
    const first = glyph(marker)
    return wrapCells(oneLine(glyph(text)), width - cellWidth(first)).map((row, index) => ({ text: `${index ? " ".repeat(cellWidth(first)) : first}${row}`, tone, ...(bold ? { bold } : {}) }))
  }
  const groups = Object.keys(NOTE_GROUPS).filter((group) => notes.some((note) => note.group === group))
  const lines = [
    // In each group the servers that cannot serve come first.
    ...groups.flatMap((group, index) => [...index ? [{ text: "" }] : [], ...wrap(NOTE_GROUPS[group].title, "", "primary", true),
      ...notes.filter((note) => note.group === group).toSorted((a, b) => Number(Boolean(b.models)) - Number(Boolean(a.models))).flatMap((note) => [
        ...note.server ? wrap(`${note.server} · ${counted(note.models.length, "model")} unavailable`, "", "warning", true) : [],
        ...wrap(note.text, note.server ? "  " : "• ", "text"),
        ...note.fix ? wrap(note.fix, "  → ", "textMuted") : [],
      ])]),
    ...!notes.length && !checking ? wrap("Nothing to note for this launch.", "", "textMuted") : [],
    ...checking ? [...notes.length ? [{ text: "" }] : [], ...wrap("The launch's checks still run; what they find joins this list.", "", "textMuted")] : [],
  ]
  const footer = glyph(`${counted(notes.length, "note")}${lines.length > height ? " · ↑↓ PgUp PgDn scroll" : ""}`)
  return { width, height, lines, footer: truncateCells(footer, width - 9) }
}

function counted(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

// A note too long for the toast, begun: as many of its words as two rows hold, then an ellipsis.
function begun(text, rows) {
  const words = text.split(" ")
  const over = words.findIndex((_, index) => rows(`${words.slice(0, index + 1).join(" ")} …`) > 2)
  return `${words.slice(0, Math.max(1, over)).join(" ")} …`
}
