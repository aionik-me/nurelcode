import { wordmark } from "../appearance.js"
import { cellWidth } from "./cells.js"
import { missionCounts } from "./mission-model.js"

// The home screen below the runtime's prompt: the team at a glance and NurelCode's shortcuts,
// laid out for the terminal's size. Both are drawn from the lists they are handed.

// Columns between two agents on the team line, and between two columns of shortcuts.
const TEAM_GAP = 2
const COLUMN_GAP = 3
// Rows the rest of the home screen takes, with the wordmark (a one-line name below 66 columns):
// the logo and its tagline (7 or 3), the runtime's prompt with the row above it and its hint row
// (7), the status and team lines with the row above them (3), the row above the shortcuts and the
// footer (3). The shortcut grid shows when its rows and border fit too, else one line of keys.
const WORDMARK = 66
const ABOVE = { wordmark: 20, name: 16 }

// The logo above the tagline in the design's glyphs (src/design.js fitDesign): from 66 columns the
// wordmark, in blocks, or in # where the screens spell in ASCII or the font lacks the block; below
// that the name between the diagonals the font draws, else slashes.
export function homeLogo(columns, glyphs) {
  if (columns < WORDMARK) return { label: glyphs?.ascii ? "/ NurelCode \\" : glyphs?.fit ? glyphs.fit.text("╱ NurelCode ╲") : "╱ NurelCode ╲" }
  if (!glyphs?.ascii && (!glyphs?.fit || glyphs.fit.fits("█"))) return { rows: wordmark }
  return { rows: wordmark.map((row) => ({ left: row.left.replaceAll("█", "#"), right: row.right.replaceAll("█", "#") })) }
}

// The runtime centers its prompt, at most 75 columns wide, 2 columns in from each edge; what is
// below it takes the same width, and the lines of text in it 2 columns of padding on each side.
export const homeWidth = (columns) => Math.max(0, Math.min(75, columns - 4))

// agents: Mission control's agent cards ({ id, title, icon, color, enabled, statusText,
// stateColor, activity }), the registry's agents as saved now. As many as fit in `width` cells, in
// their order, then how many more there are. An agent that is off says so; one on says what it is
// doing unless it is only ready. The summary counts them, and the council's cards apart, as
// Mission control's heading does; council members are never listed as the team.
export function homeTeam(agents, width, council = []) {
  const entries = agents.map((agent) => ({ id: agent.id, title: agent.title, icon: agent.icon, color: agent.color, on: agent.enabled,
    state: !agent.enabled ? "off" : ["idle", "ready"].includes(agent.statusText) ? "" : agent.statusText ?? "", stateColor: agent.enabled ? agent.stateColor : "textMuted" }))
  const cost = (entry) => 2 + cellWidth(entry.title) + (entry.state ? 1 + cellWidth(entry.state) : 0)
  const fits = (count) => entries.slice(0, count).reduce((sum, entry) => sum + cost(entry) + TEAM_GAP, 0)
    + (count < entries.length ? cellWidth(`+${entries.length - count} more`) : -TEAM_GAP) <= width
  const shown = Array.from({ length: entries.length + 1 }, (_, index) => entries.length - index).find(fits) ?? 0
  return {
    shown: entries.slice(0, shown), more: entries.length - shown,
    summary: entries.length <= 1 ? "Main only: /agents adds a team" : missionCounts({ agents: [...agents, ...council] }),
  }
}

// shortcuts: [{ label, slash, key }]; columns and rows: the terminal's size. A grid of at most two
// columns whose cells fit inside the panel's border, each column as wide as its longest label,
// command and key, when the screen has the rows for it; otherwise "line", one line of the commands
// that fit (the last, help, always; a shortcut without a command, only a key, is left out), or
// "none" when even that has no room.
export function shortcutLayout(shortcuts, { columns, rows }) {
  // Inside the panel's border and its padding.
  const inside = homeWidth(columns) - 4
  const grid = [2, 1].map((count) => {
    const widths = Array.from({ length: count }, (_, column) => ["label", "slash", "key"].map((field) =>
      Math.max(0, ...shortcuts.filter((_, index) => index % count === column).map((item) => cellWidth(item[field] ?? "")))))
    return { mode: "grid", widths, rows: Array.from({ length: Math.ceil(shortcuts.length / count) }, (_, row) => shortcuts.slice(row * count, row * count + count)),
      width: widths.reduce((sum, [label, slash, key]) => sum + label + 2 + slash + 2 + key, 0) + COLUMN_GAP * (count - 1) }
  }).find((layout) => layout.width <= inside)
  const room = rows - (columns >= WORDMARK ? ABOVE.wordmark : ABOVE.name)
  if (grid && grid.rows.length + 2 <= room) return grid
  if (room < 1 || homeWidth(columns) < 24) return { mode: "none" }
  // The line is as wide as the text lines above it; two columns between commands.
  const commands = shortcuts.filter((item) => item.slash)
  const ends = commands.map((_, index) => commands.slice(0, index + 1).reduce((sum, item) => sum + cellWidth(item.slash) + 2, 0))
  return { mode: "line", items: [...commands.slice(0, -1).filter((_, index) => ends[index] + cellWidth(commands.at(-1).slash) <= homeWidth(columns) - 4), commands.at(-1)] }
}
