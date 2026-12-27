// An agent card: its border, three lines beside the avatar and a row of chips.
export const CARD_HEIGHT = 6

// Mission control's layout from the terminal size. Wide needs room for three cards and a
// side column; medium tabs the side column; anything smaller, including wide but short
// terminals, shows one full-width panel with tabs. Side widths include a one-column gutter,
// hence leftWidth = width - sideWidth - 1. A wide terminal gives the side column 30% of its
// width (53 to 80 columns) and as many 50-column cards as fit beside it with their 2-column
// gaps, at least three.
// cardRows is how many rows of cards fit while the comms view keeps 23 rows below them, its
// border and view switch 3 and a graph four agents tall (5 rows each); the header 3, the
// agents title 1 and key hints 1 take the rest. Rows the agents do not fill go to comms, and
// more agents than fit scroll.
export function missionLayout(width, height) {
  const cardRows = Math.max(1, Math.floor((height - 3 - 1 - 1 - 23) / CARD_HEIGHT))
  if (width >= 150 && height >= 40) {
    const sideWidth = Math.min(80, Math.max(53, Math.floor(width * 0.3)))
    return { mode: "wide", cardsPerRow: Math.max(3, Math.floor((width - sideWidth - 1 + 2) / 52)), cardRows, side: "stack", sideWidth, leftWidth: width - sideWidth - 1, tabs: [] }
  }
  if (width >= 110 && height >= 30) return { mode: "medium", cardsPerRow: 2, cardRows, side: "tabs", sideWidth: 44, leftWidth: width - 45, tabs: ["providers", "tasks", "events"] }
  return { mode: "narrow", cardsPerRow: width >= 120 ? 3 : width >= 70 ? 2 : 1, cardRows, side: null, sideWidth: 0, leftWidth: width, tabs: ["agents", "comms", "providers", "tasks", "events"] }
}

// The rows of a list that fit, keeping the selected one in view near the middle.
export function windowOf(length, selected, size) {
  const start = Math.max(0, Math.min(selected - Math.floor(size / 2), length - size))
  return { start, end: Math.min(length, start + Math.max(1, size)) }
}
