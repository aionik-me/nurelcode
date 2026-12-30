import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { meetingLayout, dockLayout, dockStep, panelShowsNote, dragSize, dragSplit, pressFocus, sizeRange, stepSize, PANEL_MIN, SIDES, SIZES, SPLITS } from "../src/ui/dock-model.js"
import { clickHandler } from "../src/engine/ui.js"

const screen = { width: 140, height: 40 }
const terminal = (fields) => ({ id: "terminal", open: true, focused: false, full: false, min: PANEL_MIN.terminal, ...fields })
const files = (fields) => ({ id: "files", open: true, focused: false, full: false, min: PANEL_MIN.files, ...fields })
const shapeOf = (shape) => [shape.shown, shape.full, shape.side, shape.x, shape.y, shape.width, shape.height]

test("a dock takes its side of the screen and leaves the chat the rest; with no room there it docks in the other place, and with none anywhere it shows zoomed only while it has the keys", () => {
  const right = dockLayout([terminal({ focused: true, side: "right", sizes: { right: 0.5 } })], screen, { front: "terminal" })
  assert.deepEqual(shapeOf(right.docks.terminal), [true, false, "right", 70, 0, 70, 40])
  assert.deepEqual(right.reserve, { left: 0, right: 70, bottom: 0 })
  assert.deepEqual(dockLayout([terminal({ side: "left", sizes: { left: 0.3, bottom: 0.7 } })], screen).reserve, { left: 42, right: 0, bottom: 0 })
  const below = dockLayout([terminal({ side: "bottom", sizes: { right: 0.7 } })], screen)
  assert.deepEqual(shapeOf(below.docks.terminal), [true, false, "bottom", 0, 24, 140, 16], "each side keeps its own size; below starts at 0.4")
  assert.deepEqual(below.reserve, { left: 0, right: 0, bottom: 16 })
  const zoomed = dockLayout([terminal({ full: true, side: "right" })], screen)
  assert.deepEqual([zoomed.docks.terminal.full, zoomed.docks.terminal.width, zoomed.reserve.right], [true, 140, 0], "zoomed, it reserves nothing")
  assert.equal(dockLayout([files({ side: "right", sizes: { right: 0.7 } })], { width: 100, height: 30 }).docks.files.width, 50, "a size with no room gives way to the nearest that leaves the chat its own")
  const narrow = { width: 80, height: 40 }
  assert.deepEqual(shapeOf(dockLayout([terminal({ side: "right" })], narrow).docks.terminal), [true, false, "bottom", 0, 24, 80, 16], "too narrow beside the chat, it docks below")
  const tiny = { width: 60, height: 16 }
  assert.equal(dockLayout([terminal({ side: "right" })], tiny).docks.terminal.shown, false)
  assert.deepEqual(shapeOf(dockLayout([terminal({ focused: true, side: "right" })], tiny).docks.terminal), [true, true, "right", 0, 0, 60, 16])
  assert.equal(dockLayout([terminal({ open: false })], screen).docks.terminal.shown, false)
})

test("two panels on one side split its strip in their order, a divider between them; the one opened first keeps its place and the strip its size", () => {
  const terminalFirst = dockLayout([terminal({ side: "right", sizes: { right: 0.4 } }), files({ side: "right", sizes: { right: 0.5 } })], screen, { front: "files" })
  assert.deepEqual(shapeOf(terminalFirst.docks.terminal), [true, false, "right", 84, 0, 56, 20], "the terminal there first stays on top")
  assert.deepEqual(shapeOf(terminalFirst.docks.files), [true, false, "right", 84, 21, 56, 19])
  assert.deepEqual([terminalFirst.divider.side, terminalFirst.divider.x, terminalFirst.divider.y, terminalFirst.divider.width, terminalFirst.divider.height], ["right", 84, 20, 56, 1])
  assert.deepEqual([terminalFirst.docks.terminal.shared, terminalFirst.docks.files.shared], ["split", "split"])
  assert.equal(dockLayout([terminal({ side: "right", sizes: { right: 0.4 } }), files({ side: "right", sizes: { right: 0.5 } })], screen, { front: "terminal" }).reserve.right, 56,
    "the strip keeps the first one's size whichever was focused last")
  const filesFirst = dockLayout([files({ side: "right" }), terminal({ side: "right" })], screen, { front: "terminal" })
  assert.deepEqual([filesFirst.docks.files.y, filesFirst.docks.terminal.y], [0, 21])
  const below = dockLayout([files({ side: "bottom" }), terminal({ side: "bottom" })], screen, { front: "files" })
  assert.deepEqual(shapeOf(below.docks.files), [true, false, "bottom", 0, 24, 70, 16])
  assert.deepEqual(shapeOf(below.docks.terminal), [true, false, "bottom", 71, 24, 69, 16], "below the chat they sit side by side")
  assert.deepEqual([below.divider.x, below.divider.y, below.divider.width, below.divider.height], [70, 24, 1, 16])
  const alone = dockLayout([terminal({ side: "right" }), files({ side: "right", open: false })], screen)
  assert.deepEqual([alone.divider, alone.docks.terminal.shared, alone.docks.terminal.height], [undefined, undefined, 40])
})

test("the split's share goes in twentieths within what leaves each panel its room; dragged or stepped it stays there", () => {
  const docks = [terminal({ side: "right" }), files({ side: "right" })]
  const third = dockLayout(docks, screen, { split: 0.3 })
  assert.deepEqual([third.docks.terminal.height, third.docks.files.y, third.docks.files.height], [12, 13, 27])
  assert.deepEqual(third.divider.range, [0.2, 0.75], "the terminal keeps 8 rows and the Files panel 10")
  assert.deepEqual([dockLayout(docks, screen, { split: 0.1 }).docks.terminal.height, dockLayout(docks, screen, { split: 0.9 }).docks.files.height], [8, 10], "a share out of range shows at its limit")
  assert.equal(dockLayout(docks, screen, { split: 0.33 }).docks.terminal.height, 20, "a share off the grid is the even split")
  assert.deepEqual([dragSplit(third.divider, { x: 100, y: 10 }), dragSplit(third.divider, { x: 100, y: 0 }), dragSplit(third.divider, { x: 100, y: 39 })], [0.25, 0.2, 0.75])
  assert.equal(dragSplit(third.divider, { x: 100, y: 19 }), 0.5)
  const below = dockLayout([files({ side: "bottom" }), terminal({ side: "bottom" })], screen)
  assert.equal(dragSplit(below.divider, { x: 104, y: 30 }), 0.75)
  assert.deepEqual([stepSize(0.5, 1, third.divider.range), stepSize(0.9, -1, third.divider.range), stepSize(0.25, -1, third.divider.range)], [0.6, 0.65, 0.2], "a step starts from where it shows")
  assert.ok(SPLITS.every((share) => Number.isInteger(share * 20)))
})

test("with no room for both on one side, the second docks in the other place; on two sides the strip there first keeps its whole length", () => {
  const short = { width: 140, height: 18 }
  const moved = dockLayout([files({ side: "right" }), terminal({ side: "right" })], short, { front: "terminal" })
  assert.deepEqual(shapeOf(moved.docks.files), [true, false, "right", 70, 0, 70, 18], "the Files panel there first does not move")
  assert.deepEqual(shapeOf(moved.docks.terminal), [true, false, "bottom", 0, 10, 70, 8], "too short to split, the terminal docks below the chat at the size that fits")
  const tmux = { width: 90, height: 30 }
  const join = dockLayout([terminal({ side: "bottom" }), files({ side: "right" })], tmux, { front: "files" })
  assert.deepEqual(shapeOf(join.docks.terminal), [true, false, "bottom", 0, 18, 45, 12], "too narrow beside the chat, Files joins the terminal below, after it")
  assert.deepEqual(shapeOf(join.docks.files), [true, false, "bottom", 46, 18, 44, 12])
  const first = dockLayout([files({ side: "left", sizes: { left: 0.3 } }), terminal({ side: "bottom", sizes: { bottom: 0.4 } })], screen, { front: "terminal" })
  assert.deepEqual(shapeOf(first.docks.files), [true, false, "left", 0, 0, 42, 40], "the strip beside the chat there first takes the screen's height")
  assert.deepEqual(shapeOf(first.docks.terminal), [true, false, "bottom", 42, 24, 98, 16])
  assert.deepEqual(first.reserve, { left: 42, right: 0, bottom: 16 }, "the chat reflows into what is left")
  const under = dockLayout([terminal({ side: "bottom", sizes: { bottom: 0.4 } }), files({ side: "right", sizes: { right: 0.5 } })], screen, { front: "files" })
  assert.deepEqual(shapeOf(under.docks.terminal), [true, false, "bottom", 0, 24, 140, 16], "the terminal below there first keeps the whole width")
  assert.deepEqual(shapeOf(under.docks.files), [true, false, "right", 70, 0, 70, 24])
  assert.deepEqual(under.reserve, { left: 0, right: 70, bottom: 16 })
  const sides = dockLayout([files({ side: "left", sizes: { left: 0.3 } }), terminal({ side: "right", sizes: { right: 0.3 } })], screen, { front: "files" })
  assert.deepEqual(sides.reserve, { left: 42, right: 42, bottom: 0 })
  const halves = dockLayout([files({ side: "left", sizes: { left: 0.5 } }), terminal({ side: "right", sizes: { right: 0.5 } })], screen, { front: "terminal" })
  assert.deepEqual([halves.docks.files.shown, halves.docks.files.x, halves.docks.files.width, halves.docks.terminal.shown], [true, 0, 70, true], "both at half the screen: the second takes less, the first keeps its place")
})

test("with no other room the second becomes a tab in the first one's strip, a row naming both; the one shown holds the keys, else it is the front one", () => {
  const narrow = { width: 64, height: 40 }
  const docks = (fields = {}) => [files({ side: "bottom", ...fields.files }), terminal({ side: "bottom", ...fields.terminal })]
  const chat = dockLayout(docks(), narrow, { front: "terminal" })
  assert.deepEqual(chat.tabs, { ids: ["files", "terminal"], active: "terminal", full: false, x: 0, y: 24, width: 64 })
  assert.deepEqual(shapeOf(chat.docks.terminal), [true, false, "bottom", 0, 25, 64, 15])
  assert.deepEqual(shapeOf(chat.docks.files), [false, false, "bottom", 0, 25, 64, 15], "the other waits under its tab, at the same place")
  assert.deepEqual([chat.docks.files.shared, chat.docks.terminal.shared, chat.divider], ["tabs", "tabs", undefined])
  const focused = dockLayout(docks({ files: { focused: true } }), narrow, { front: "terminal" })
  assert.deepEqual([focused.tabs.active, focused.docks.files.shown, focused.docks.terminal.shown], ["files", true, false], "the one holding the keys shows")
  const tiny = { width: 60, height: 16 }
  const none = dockLayout(docks(), tiny, { front: "files" })
  assert.deepEqual([none.docks.files.shown, none.docks.terminal.shown, none.tabs], [false, false, undefined], "with no room beside the chat at all, both wait while the chat has the keys")
  const zoomed = dockLayout(docks({ terminal: { focused: true } }), tiny, { front: "files" })
  assert.deepEqual(zoomed.tabs, { ids: ["files", "terminal"], active: "terminal", full: true, x: 0, y: 0, width: 60 })
  assert.deepEqual(shapeOf(zoomed.docks.terminal), [true, true, "bottom", 0, 1, 60, 15], "zoomed, the one holding the keys shows under the tabs")
})

test("opening, focusing or resizing never closes or hides the other panel at any size that docks either", () => {
  const sizes = [[140, 40], [120, 30], [100, 30], [90, 30], [80, 24], [70, 40], [64, 24], [200, 60]]
  const placements = SIDES.flatMap((one) => SIDES.map((other) => [one, other]))
  sizes.forEach(([width, height]) => placements.forEach(([one, other]) => ["terminal", "files"].forEach((first) => [undefined, "terminal", "files"].forEach((holder) => {
    const make = { terminal: (fields) => terminal({ side: one, ...fields }), files: (fields) => files({ side: other, ...fields }) }
    const order = first === "terminal" ? ["terminal", "files"] : ["files", "terminal"]
    const alone = dockLayout([make[order[0]]({ focused: holder === order[0] })], { width, height })
    const both = dockLayout(order.map((id) => make[id]({ focused: holder === id })), { width, height }, { front: order[1] })
    const label = `${width}x${height}, terminal ${one}, files ${other}, ${first} first, ${holder ?? "chat"} holding the keys`
    if (!alone.docks[order[0]].shown || alone.docks[order[0]].full) return
    assert.ok(order.every((id) => both.docks[id].shown || both.tabs?.ids.includes(id)), `${label}: a panel vanished`)
    if (!both.tabs) assert.deepEqual([both.docks[order[0]].x, both.docks[order[0]].y], [alone.docks[order[0]].x, alone.docks[order[0]].y], `${label}: the first panel moved`)
    if (holder) assert.equal(both.docks[holder].shown, true, `${label}: the panel holding the keys is hidden`)
  }))))
})

test("a strip's size goes in twentieths within what leaves the chat and its panels their room", () => {
  assert.deepEqual(dockLayout([terminal({ side: "right" })], screen).docks.terminal.range, [0.25, 0.6], "the chat keeps 50 columns and the terminal 30")
  assert.deepEqual(dockLayout([terminal({ side: "bottom" })], screen).docks.terminal.range, [0.2, 0.75], "the chat keeps 10 rows and the terminal 8")
  assert.deepEqual(dockLayout([files({ side: "right" })], screen).docks.files.range, [0.3, 0.6], "the Files panel keeps 40 columns")
  const beside = dockLayout([files({ side: "left", sizes: { left: 0.3 } }), terminal({ side: "right", sizes: { right: 0.3 } })], screen, { front: "terminal" })
  assert.deepEqual(beside.docks.terminal.range, [0.25, 0.3], "a strip on the other side leaves less")
  assert.deepEqual(sizeRange("right", screen, { right: { size: 0.5, kind: "single", ids: ["terminal"], mins: [PANEL_MIN.terminal] } }), [0.25, 0.6])
  const range = [0.25, 0.6]
  assert.deepEqual([dragSize("right", { x: 70, y: 5 }, screen, range), dragSize("right", { x: 63, y: 5 }, screen, range), dragSize("right", { x: 0, y: 5 }, screen, range), dragSize("right", { x: 139, y: 5 }, screen, range)], [0.5, 0.55, 0.6, 0.25])
  assert.equal(dragSize("left", { x: 41, y: 0 }, screen), 0.3)
  assert.equal(dragSize("bottom", { x: 3, y: 24 }, screen), 0.4)
  assert.equal(dockLayout([terminal({ side: "right", sizes: { right: dragSize("right", { x: 63, y: 5 }, screen, range) } })], screen).docks.terminal.width, 77, "a dragged size is one the dock takes")
  assert.deepEqual([stepSize(0.5, 1), stepSize(0.7, 1), stepSize(undefined, -1)], [0.6, 0.8, 0.4])
  assert.deepEqual([stepSize(0.55, 1, range), stepSize(0.3, -1, range)], [0.6, 0.25])
  assert.ok(SIZES.every((size) => Number.isInteger(size * 20)))
})

test("a dock's commands: open takes the keys, leave gives them back, hide keeps it, zoom toggles, Esc steps out a level, a side snaps", () => {
  const closed = { open: false, focused: false, full: false, side: "right", sizes: { right: 0.5 } }
  const docked = dockStep(closed, "open")
  assert.deepEqual(docked, { ...closed, open: true, focused: true })
  const zoomed = dockStep(docked, "zoom")
  assert.equal(zoomed.full, true)
  assert.deepEqual(dockStep(zoomed, "back", true), docked, "Esc from zoomed docks it again, still holding the keys")
  assert.deepEqual(dockStep(zoomed, "back", false), { ...docked, focused: false, full: false }, "with no room beside the chat Esc gives the chat the keys")
  assert.deepEqual(dockStep(docked, "back"), { ...docked, focused: false })
  assert.deepEqual(dockStep(zoomed, "leave"), { ...docked, focused: false })
  assert.deepEqual(dockStep(docked, "hide"), { ...closed, sizes: docked.sizes }, "hidden, its side and sizes stay")
  assert.deepEqual(dockStep(zoomed, "bottom"), { ...zoomed, side: "bottom", full: false })
  assert.equal(dockStep(docked, "nonsense"), docked)
})

test("the terminal and the Files panel dock through one model and one set of controls", () => {
  const read = (name) => readFileSync(new URL(`../src/ui/${name}`, import.meta.url), "utf8")
  assert.match(read("terminal.jsx"), /from "\.\/dock\.jsx"/)
  assert.match(read("files.jsx"), /from "\.\/dock\.jsx"/)
  assert.doesNotMatch(read("terminal-model.js"), /export function (dockShape|sizeRange|stepSize|dragSize)/, "the terminal keeps no dock model of its own")
  const tui = read("../tui-app.jsx")
  assert.match(tui, /createDock\(\{ rt, name: "files" \}\)/)
  assert.match(tui, /createDock\(\{ rt, name: "terminal" \}\)/)
})

// The Files panel docked beside the chat holding the keys: a click on one of its rows used to leave
// the keys in the chat prompt, as the row's click (rt.input.click) keeps its release from the panel,
// and every Ctrl key then edited the prompt (Ctrl+U cleared its line) instead of working the panel.
test("a press on a docked panel gives it the keys before the row pressed acts, and the row's click still acts", async () => {
  const dock = { focused: false }
  const order = []
  // As the runtime's renderables: an event goes to what it landed on, then rises through its parents until one stops it.
  const node = (parent, listeners) => ({ processMouseEvent(event) { listeners[event.type]?.(event); if (parent && !event.propagationStopped) parent.processMouseEvent(event) } })
  const panel = node(undefined, { down: pressFocus(() => dock.focused, () => { dock.focused = true; order.push("panel takes the keys") }), up: () => order.push("panel hears the release") })
  const row = node(panel, { up: clickHandler(undefined, () => order.push(dock.focused ? "row acts in the focused panel" : "row acts while the chat has the keys")) })
  const click = async () => {
    for (const type of ["down", "up"]) row.processMouseEvent({ type, stopPropagation() { this.propagationStopped = true } })
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  await click()
  assert.deepEqual(order, ["panel takes the keys", "row acts in the focused panel"], "the row's release never reaches the panel, its press does")
  order.length = 0
  await click()
  assert.deepEqual(order, ["row acts in the focused panel"], "a panel holding the keys keeps them")
  const tui = readFileSync(new URL("../src/tui-app.jsx", import.meta.url), "utf8")
  assert.equal(tui.match(/onMouseDown=\{pressFocus\(\(\) => (filesPanel\(\)|termDock\(\)|btw\(\)\?)\.focused, (openFiles|openTerminal|focusBtw)\)\}/g)?.length, 3, "the Files panel, the terminal and /btw take the keys on a press")
  assert.doesNotMatch(tui, /onMouseUp=\{[^}]*(openFiles|openTerminal|focusBtw)\(\)/, "no dock takes the keys on a release its rows keep from it")
})

test("a notice goes to a panel's note line only while that panel shows: open but hidden for want of room, it needs the toast", () => {
  const laid = (docks, size) => dockLayout(docks, size, { front: docks[0]?.id })
  const wide = { width: 140, height: 40 }
  const small = { width: 80, height: 24 }
  const tiny = { width: 80, height: 15 }
  assert.equal(panelShowsNote(laid([files({ side: "right" })], wide), undefined, wide.width), true, "docked beside the chat, the Files panel shows it")
  assert.equal(panelShowsNote(laid([files({ side: "right" })], small), undefined, small.width), true, "at 80x24 the Files panel docks below the chat")
  const short = { width: 80, height: 18 }
  assert.equal(panelShowsNote(laid([files({ side: "right" })], short), undefined, short.width), false, "at 80x18 it has room nowhere beside the chat and hides while it does not hold the keys")
  assert.equal(panelShowsNote(laid([files({ side: "right", focused: true })], short), undefined, short.width), true, "zoomed while it holds the keys")
  assert.equal(panelShowsNote(laid([terminal({ side: "bottom" })], tiny), undefined, tiny.width), false, "the terminal at 80x15 hides too")
  assert.equal(panelShowsNote(laid([terminal({ side: "bottom", open: false })], wide), undefined, wide.width), false, "a closed panel shows nothing")
  assert.equal(panelShowsNote(laid([], wide), { focused: false }, wide.width), true, "the /btw panel docks beside the chat on a wide screen")
  assert.equal(panelShowsNote(laid([], small), { focused: false }, small.width), false, "under 100 columns it shows only while it holds the keys")
  assert.equal(panelShowsNote(laid([], small), { focused: true }, small.width), true)
  assert.equal(panelShowsNote(laid([], { width: 60, height: 20 }), { focused: false }, 60), false)
  const beside = laid([terminal({ side: "left", sizes: { left: 0.3 } })], wide)
  assert.equal(panelShowsNote({ ...beside, docks: { terminal: { ...beside.docks.terminal, shown: false } } }, { focused: false }, wide.width), false,
    "the /btw panel has only the room the docks leave the chat: 98 columns, too few beside it")
})

test("Advisor resizes around chat, Files and Terminal, and collapse restores their space", () => {
  const docks = [files({ side: "right" }), terminal({ side: "bottom" })]
  for (const [width, height] of [[190, 57], [120, 30], [80, 25], [54, 15]]) {
    for (const size of SIZES) {
      const window = { width, height }
      const advisor = { open: true, focused: true, sizes: { right: size } }
      const layout = meetingLayout(window, advisor, docks)
      assert.ok(layout.advisor.shown)
      assert.ok(width - layout.reserve.left - layout.reserve.right >= 50)
      assert.ok(height - layout.reserve.bottom >= 10)
      if (!layout.advisor.full) {
        for (const shape of Object.values(layout.docks)) {
          assert.ok(shape.x + shape.width <= layout.inner.width)
          assert.ok(shape.y + shape.height <= layout.inner.height)
        }
      }
      assert.equal(meetingLayout(window, { ...advisor, full: true }, docks).advisor.width, width)
      assert.deepEqual(meetingLayout(window, { open: false }, docks).docks, dockLayout(docks, window).docks)
    }
  }
})
