import { panelView } from "./files-model.js"

// Where the docked panels sit, apart from drawing: the terminal (./terminal.jsx) and the Files panel
// (./files.jsx) dock alike. Each snaps left or right of the chat or below it, taking `size` of the
// screen's width (height below), or zooms over the whole screen. The chat keeps at least MIN_CHAT
// columns (rows below) beside the docks. Sizes go in twentieths: a panel's edge dragged with the
// mouse snaps to them, and Ctrl+X [ ] steps two at a time. Each panel keeps a size for each side.
//
// The panels are placed in their order, the one opened first first, and a panel placed never moves
// for one placed after it. Each goes to its own side, sharing the strip there: two panels split it
// one above the other beside the chat (side by side below it), a divider between them, the first
// taking `split` of it. With no room there it goes to the other natural place (below the chat for a
// side, beside it for below), then beside the other panel, then into the other panel's strip as a
// tab, a row of tabs above them naming both. A panel with no room anywhere beside the chat shows
// zoomed while it holds the keys (two such as tabs). Where a strip has no room at its size, it takes
// the nearest size that leaves the chat and its panels theirs. On two sides, the strip there first
// keeps its whole length: a strip beside the chat its height, the strip below its width.
export const SIDES = ["right", "left", "bottom"]
export const SIZES = Array.from({ length: 13 }, (_, index) => (4 + index) / 20)
export const SPLITS = Array.from({ length: 17 }, (_, index) => (2 + index) / 20)
export const MIN_CHAT = { columns: 50, rows: 10 }
export const PANEL_MIN = { terminal: { columns: 30, rows: 8 }, files: { columns: 40, rows: 10 } }
const HIDDEN = { shown: false, x: 0, y: 0, width: 0, height: 0 }

/**
 * Every dock's shape on `screen` ({ width, height }), and the room the chat gives them: docks are
 * { id, open, focused, full, side, sizes, min } in their order; `front` names the one opened or
 * focused last, the tab shown while neither holds the keys; `split` is the first panel's share of a
 * strip two split. Returns { docks: { [id]: shape }, reserve: { left, right, bottom }, divider, tabs }:
 * a shape is { shown, full, side, size, x, y, width, height, range, shared } (range: the sizes its
 * strip can take; shared: "split" or "tabs" while it shares its place), the divider between two
 * panels splitting a strip { side, ids, x, y, width, height, start, length, range } (range: the
 * shares it can take), and a row of tabs { ids, active, full, x, y, width }.
 */
export function dockLayout(docks, screen, { front, split = 0.5 } = {}) {
  const settled = docks.map((dock) => ({ ...dock, side: SIDES.includes(dock.side) ? dock.side : "right", min: dock.min ?? PANEL_MIN.terminal }))
  const strips = settled.filter((dock) => dock.open && !dock.full).reduce((placed, dock) => {
    const sides = Object.keys(placed)
    const tries = [[dock.side, "split"], [dock.side === "bottom" ? "right" : "bottom", "split"], ...sides.map((side) => [side, "split"]), ...sides.map((side) => [side, "tabs"])]
    return tries.map(([side, kind]) => place(placed, side, kind, dock, screen)).find(Boolean) ?? placed
  }, {})
  const rect = rects(strips, screen)
  const share = SPLITS.includes(split) ? split : 0.5
  const focused = (ids) => ids.find((id) => settled.some((dock) => dock.id === id && dock.focused))
  const loose = settled.filter((dock) => dock.open && !dock.full && !Object.values(strips).some((strip) => strip.ids.includes(dock.id))).map((dock) => dock.id)
  const groups = [...Object.entries(strips).map(([side, strip]) => ({ ...strip, side, full: false, rect: rect[side], range: sizeRange(side, screen, strips) })),
    ...loose.length ? [{ kind: loose.length > 1 ? "tabs" : "single", ids: loose, full: true, rect: { x: 0, y: 0, width: screen.width, height: screen.height }, range: [SIZES[0], SIZES.at(-1)] }] : []]
  const laid = groups.map((group) => {
    const box = group.rect
    // Zoomed for want of room, panels show only while one of them holds the keys.
    const visible = !group.full || focused(group.ids) !== undefined
    const base = (id) => {
      const dock = settled.find((item) => item.id === id)
      return { full: group.full, side: group.side ?? dock.side, size: group.size ?? sizeOn(dock, dock.side), range: group.range, shared: group.kind === "single" ? undefined : group.kind }
    }
    if (group.kind === "single") return { shapes: [[group.ids[0], { ...base(group.ids[0]), shown: visible, ...box }]] }
    if (group.kind === "tabs") {
      const active = focused(group.ids) ?? (group.ids.includes(front) ? front : group.ids[0])
      return { tabs: visible ? { ids: group.ids, active, full: group.full, x: box.x, y: box.y, width: box.width } : undefined,
        shapes: group.ids.map((id) => [id, { ...base(id), shown: visible && id === active, x: box.x, y: box.y + 1, width: box.width, height: box.height - 1 }]) }
    }
    const stacked = group.side !== "bottom"
    const usable = (stacked ? box.height : box.width) - 1
    const [first, second] = group.mins.map((min) => stacked ? min.rows : min.columns)
    const cut = (ratio) => Math.round(usable * ratio)
    const part = Math.max(first, Math.min(usable - second, cut(share)))
    const fitting = SPLITS.filter((ratio) => cut(ratio) >= first && usable - cut(ratio) >= second)
    const along = (offset, length) => stacked ? { x: box.x, y: box.y + offset, width: box.width, height: length } : { x: box.x + offset, y: box.y, width: length, height: box.height }
    return { divider: { side: group.side, ids: group.ids, start: stacked ? box.y : box.x, length: usable, range: fitting.length ? [fitting[0], fitting.at(-1)] : [share, share], ...along(part, 1) },
      shapes: [[group.ids[0], { ...base(group.ids[0]), shown: true, ...along(0, part) }], [group.ids[1], { ...base(group.ids[1]), shown: true, ...along(part + 1, usable - part) }]] }
  })
  const placed = Object.fromEntries(laid.flatMap((item) => item.shapes))
  const shapes = settled.map((dock) => {
    if (placed[dock.id]) return [dock.id, placed[dock.id]]
    const base = { full: false, side: dock.side, size: sizeOn(dock, dock.side), range: [SIZES[0], SIZES.at(-1)], shared: undefined }
    if (!dock.open) return [dock.id, { ...base, ...HIDDEN }]
    return [dock.id, { ...base, full: true, shown: true, x: 0, y: 0, width: screen.width, height: screen.height }]
  })
  return { docks: Object.fromEntries(shapes), reserve: taken(strips, screen), divider: laid.find((item) => item.divider)?.divider, tabs: laid.find((item) => item.tabs)?.tabs }
}

// Whether a panel on screen shows NurelCode's notices on its note line, as the views do: a toast
// draws under the docks and the /btw panel. One open but hidden (zoomed for want of room while it
// does not hold the keys) shows nothing, and the notice needs the toast. layout is dockLayout's;
// btw is { focused } while the /btw panel is in its place, docked in the room the docks leave the
// chat on a screen columns wide.
export function panelShowsNote(layout, btw, columns) {
  if (Object.values(layout.docks).some((shape) => shape.shown)) return true
  return Boolean(btw) && panelView({ open: true, focused: btw.focused, full: false }, columns - layout.reserve.left - layout.reserve.right).shown
}

// Each side keeps its own size: a short dock below says nothing about how wide one beside should be.
function sizeOn(dock, side) {
  return SIZES.includes(dock.sizes?.[side]) ? dock.sizes[side] : side === "bottom" ? 0.4 : 0.5
}

// The strips with `dock` added on `side`: a strip of its own, or joining the one there as its
// second half or tab. The strip keeps the size it has (a new one the dock's for that side), else
// takes the nearest that leaves everyone their room; undefined when none does.
function place(placed, side, kind, dock, screen) {
  const strip = placed[side]
  const joined = strip ? { ...strip, kind, ids: [...strip.ids, dock.id], mins: [...strip.mins, dock.min] } : { kind: "single", ids: [dock.id], mins: [dock.min] }
  const wanted = strip ? strip.size : sizeOn(dock, side)
  return [...SIZES].sort((one, other) => Math.abs(one - wanted) - Math.abs(other - wanted))
    .map((size) => ({ ...placed, [side]: { ...joined, size } })).find((next) => roomy(next, screen))
}

// The columns (rows below) each side's strip takes.
function taken(strips, screen) {
  return {
    left: strips.left ? Math.round(screen.width * strips.left.size) : 0,
    right: strips.right ? Math.round(screen.width * strips.right.size) : 0,
    bottom: strips.bottom ? Math.round(screen.height * strips.bottom.size) : 0,
  }
}

// Where each side's strip lies: the strip below spans the width between the strips beside the chat
// unless it came first (strips keep the order they were placed in), and then they the rows above it.
function rects(strips, screen) {
  const room = taken(strips, screen)
  const under = Object.keys(strips)[0] === "bottom"
  const tall = screen.height - (under ? room.bottom : 0)
  return {
    left: { x: 0, y: 0, width: room.left, height: tall },
    right: { x: screen.width - room.right, y: 0, width: room.right, height: tall },
    bottom: { x: under ? 0 : room.left, y: screen.height - room.bottom, width: under ? screen.width : screen.width - room.left - room.right, height: room.bottom },
  }
}

// Whether these strips leave the chat its room and give each panel in them its own: two splitting a
// strip need their lengths and the divider along it (rows beside the chat, columns below), tabs a row.
function roomy(strips, screen) {
  const room = taken(strips, screen)
  if (screen.width - room.left - room.right < MIN_CHAT.columns || screen.height - room.bottom < MIN_CHAT.rows) return false
  const rect = rects(strips, screen)
  return Object.entries(strips).every(([side, strip]) => {
    const along = side === "bottom" ? "columns" : "rows"
    const need = (axis) => strip.kind === "split" && axis === along ? strip.mins.reduce((sum, min) => sum + min[axis], 1)
      : Math.max(...strip.mins.map((min) => min[axis])) + (strip.kind === "tabs" && axis === "rows" ? 1 : 0)
    return rect[side].width >= need("columns") && rect[side].height >= need("rows")
  })
}

// The sizes the strip on `side` can take with the other strips as they are, as [smallest, largest].
export function sizeRange(side, screen, strips) {
  const fitting = SIZES.filter((size) => roomy({ ...strips, [side]: { ...strips[side], size } }, screen))
  return fitting.length ? [fitting[0], fitting.at(-1)] : [SIZES[0], SIZES.at(-1)]
}

// One step (a tenth) larger or smaller from where it stands within range: a strip's size or a split's share.
export function stepSize(size, delta, range = [SIZES[0], SIZES.at(-1)]) {
  const now = Number.isFinite(size) ? Math.max(range[0], Math.min(range[1], size)) : 0.5
  return Math.max(range[0], Math.min(range[1], Math.round((now + delta / 10) * 20) / 20))
}

// The size the dock takes with its inner edge dragged to `point` (a screen cell), in twentieths and
// within its range.
export function dragSize(side, point, screen, range = [SIZES[0], SIZES.at(-1)]) {
  const across = side === "bottom" ? screen.height : screen.width
  const reach = side === "right" ? across - point.x : side === "left" ? point.x + 1 : across - point.y
  return Math.max(range[0], Math.min(range[1], Math.round((reach / across) * 20) / 20))
}

// The share the first panel takes with the divider dragged to `point`, in twentieths and within its range.
export function dragSplit(divider, point) {
  const along = (divider.side === "bottom" ? point.x : point.y) - divider.start
  return Math.max(divider.range[0], Math.min(divider.range[1], Math.round((along / divider.length) * 20) / 20))
}

// What a dock's commands do to it: open takes the keys, leave gives them to the chat (a zoomed dock
// steps back beside it), hide takes it off the screen keeping what it holds, zoom toggles the whole
// screen, and back (Esc) steps out one level: zoomed to docked when it `fits` beside the chat, then
// to the chat. snap moves it to `side`.
export function dockStep(dock, action, fits = true) {
  if (action === "open") return { ...dock, open: true, focused: true }
  if (action === "leave") return { ...dock, focused: false, full: false }
  if (action === "hide") return { ...dock, open: false, focused: false, full: false }
  if (action === "zoom") return { ...dock, open: true, focused: true, full: !dock.full }
  if (action === "back") return dock.full && fits ? { ...dock, full: false } : { ...dock, focused: false, full: false }
  if (SIDES.includes(action)) return { ...dock, side: action, open: true, full: false }
  return dock
}

// A press anywhere on a docked panel gives it the keys before what was pressed acts: its rows and
// buttons act on the release (rt.input.click), which they keep from rising to the panel. Returns the
// panel box's mouse-down handler; `focused()` says whether it holds the keys, `focus()` gives them.
export function pressFocus(focused, focus) {
  return () => { if (!focused()) focus() }
}

// Advisor owns the outer edge. Files and Terminal still split or tab within
// the remaining rectangle, without changing their saved sides or sizes.
export function meetingLayout(screen, advisor, docks, options) {
  const outer = dockLayout([{ id: "advisor", ...advisor, sizes: { right: 0.4, bottom: 0.45, ...advisor.sizes },
    min: { columns: 41, rows: 13 } }], screen)
  const room = outer.reserve
  const inner = { width: screen.width - room.right, height: screen.height - room.bottom }
  const layout = dockLayout(docks, inner, options)
  return { ...layout, advisor: outer.docks.advisor, inner, reserve: {
    ...layout.reserve, right: layout.reserve.right + room.right, bottom: layout.reserve.bottom + room.bottom,
  } }
}
