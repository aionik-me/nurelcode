import { test } from "node:test"
import assert from "node:assert/strict"
import { channels, mix, sparkCells, gaugeCells, sweepOffset, chartLines, toneRuns, luminance, contrast, ground, legible, boxTitle, torchTone } from "../src/ui/paint.js"
import { cellWidth } from "../src/ui/cells.js"

test("colors mix from hex strings or the runtime's RGBA channels", () => {
  assert.deepEqual(channels("#ff8000"), [255, 128, 0])
  assert.deepEqual(channels({ r: 1, g: 0.5, b: 0 }), [255, 128, 0])
  assert.deepEqual(channels({ r: 255, g: 128, b: 0 }), [255, 128, 0])
  assert.equal(mix("#000000", "#ffffff", 0), "#000000")
  assert.equal(mix("#000000", "#ffffff", 1), "#ffffff")
  assert.equal(mix("#000000", "#ffffff", 0.5), "#808080")
  assert.equal(mix("#000000", "#ffffff", 2), "#ffffff")
})

test("contrast follows WCAG: black on white is 21:1 and a color against itself 1:1", () => {
  assert.equal(luminance("#ffffff"), 1)
  assert.equal(luminance("#000000"), 0)
  assert.equal(contrast("#000000", "#ffffff"), 21)
  assert.equal(contrast("#ffffff", "#000000"), 21)
  assert.equal(contrast("#7a7465", "#7a7465"), 1)
  assert.equal(contrast({ r: 1, g: 1, b: 1 }, "#000000"), 21, "the runtime's RGBA objects measure the same")
})

test("an agent color keeps its contrast on light and dark backgrounds", () => {
  const pastel = "#a6f5c5"
  const cream = "#f7f4ec"
  const ink = "#2b2a26"
  assert.ok(contrast(pastel, cream) < 1.5, "the pastel nearly vanishes on cream")
  const adapted = legible(pastel, cream, ink)
  assert.ok(contrast(adapted, cream) >= 3, adapted)
  assert.ok(contrast(adapted, cream) < 4.5, "it moves only as far as it needs toward the text color")
  assert.ok(contrast(adapted, ink) < contrast(pastel, ink), "toward the text color, not just any darker color")
  assert.equal(legible(pastel, "#07100d", "#e1eee6"), pastel, "on a dark background the pastel already reads")
  assert.equal(legible("#1f6f4a", cream, ink), "#1f6f4a", "a dark color on cream is kept")
  const navy = "#1b2a6b"
  const night = "#0d0221"
  assert.ok(contrast(legible(navy, night, "#f5ecff"), night) >= 3, "a dark color on a dark background lightens toward the text")
  assert.ok(contrast(legible(pastel, cream, ink, 4.5), cream) >= 4.5, "a stricter ratio can be asked for")
})

test("a transparent background stands in as black or white, whichever the text is made for", () => {
  assert.equal(ground({ background: { r: 0, g: 0, b: 0, a: 0 }, text: { r: 0.1, g: 0.1, b: 0.1, a: 1 } }), "#ffffff")
  assert.equal(ground({ background: { r: 0, g: 0, b: 0, a: 0 }, text: { r: 0.93, g: 0.93, b: 0.93, a: 1 } }), "#000000")
  const opaque = { r: 0.97, g: 0.96, b: 0.93, a: 1 }
  assert.equal(ground({ background: opaque, text: { r: 0, g: 0, b: 0, a: 1 } }), opaque)
  assert.equal(ground({ background: "#0b0700", text: "#ffcc66" }), "#0b0700")
})

test("sparklines scale to their own range; gauges and the reading sweep stay within their width", () => {
  const cells = sparkCells([2, 4, 6], ["a", "b", "c"])
  assert.deepEqual(cells.map((cell) => cell.glyph), ["a", "b", "c"])
  assert.deepEqual(cells.map((cell) => cell.level), [0, 0.5, 1])
  assert.deepEqual(sparkCells([5, 5], ["a", "b", "c"]).map((cell) => cell.glyph), ["b", "b"])
  assert.deepEqual(sparkCells([], ["a"]), [])
  assert.deepEqual(gaugeCells(0.5, 10), { on: 5, off: 5 })
  assert.deepEqual(gaugeCells(3, 10), { on: 10, off: 0 })
  assert.deepEqual(gaugeCells(undefined, 4), { on: 0, off: 4 })
  const offsets = Array.from({ length: 40 }, (_, tick) => sweepOffset(tick, 10))
  assert.ok(offsets.every((offset) => offset >= 0 && offset <= 7))
  assert.ok(offsets.includes(0) && offsets.includes(7), "the block sweeps end to end")
})

test("charts draw braille, block or ASCII columns at exactly the requested size", () => {
  const values = [1, 3, 2, 5, 4, 6, 2, 1]
  for (const style of ["braille", "blocks", "ascii"]) {
    const lines = chartLines(values, 12, 4, style)
    assert.equal(lines.length, 4, style)
    for (const line of lines) assert.equal(cellWidth(line), 12, `${style}: ${line}`)
  }
  assert.ok(chartLines(values, 12, 4, "braille").join("").split("").some((ch) => ch !== "⠀"), "braille draws dots")
  assert.match(chartLines(values, 12, 4, "ascii").join(""), /^[# ]+$/)
  const blocks = chartLines([0, 8], 2, 1, "blocks")
  assert.deepEqual(blocks, [" █"])
  assert.deepEqual(chartLines([], 3, 2, "blocks"), ["   ", "   "])
})

test("avatar rows split into runs of equal tone", () => {
  assert.deepEqual(toneRuns("╭───╮", "ddbbh"), [{ text: "╭─", tone: "d" }, { text: "──", tone: "b" }, { text: "╮", tone: "h" }])
  assert.deepEqual(toneRuns("abc", "bbb"), [{ text: "abc", tone: "b" }])
})

test("a box's top edge shows a plain design's title as it is, else the title in its banner beside its battlements", () => {
  assert.equal(boxTitle({ ellipsis: "…" }, 30, " COMMS "), " COMMS ", "a design with neither: the runtime's own title")
  assert.equal(boxTitle({ ellipsis: "…" }, 30, undefined), undefined)
  const castle = { battlements: "▄█", banner: ["◥", "◤"], ellipsis: "…" }
  // The runtime draws a title from a box's third cell to its third last: 16 cells of a 20-cell box.
  assert.equal(boxTitle(castle, 20, " COMMS "), "◥ COMMS ◤█▄█▄█▄█")
  assert.equal(boxTitle(castle, 12, undefined), "▄█▄█▄█▄█", "a box without a title is all battlements")
  assert.equal(boxTitle(castle, 0, " COMMS "), " COMMS ", "a box not laid out yet shows the title as it is")
  for (const title of [undefined, " A ", " A LONGER TITLE ", " 中文 "]) assert.equal(cellWidth(boxTitle(castle, 24, title)), 20, `${title}: exactly the edge between the corners' lines`)
  // Battlements are counted from the box's left corner: the same cells show the same glyph whatever the title.
  const cells = (title) => [...boxTitle(castle, 24, title)].slice(10)
  assert.deepEqual(cells(" A "), cells(" ABCD "))
  assert.deepEqual(cells(" A "), [..."▄█▄█▄█▄█▄█"])
  assert.equal(boxTitle(castle, 12, " A LONG TITLE "), "◥ A L… ◤", "a title too long for its banner is cut to fit inside it")
  assert.equal(boxTitle(castle, 9, " COMMS "), "▄█▄█▄", "no room for any of the title: battlements alone, as the runtime drops a title that does not fit")
  assert.equal(boxTitle({ banner: ["«", "»"] }, 30, " MAP "), "« MAP »", "a banner alone leaves the rest of the edge to the border")
  assert.equal(boxTitle({ battlements: "▲━━" }, 14, " A "), " A ━▲━━▲━━", "battlements alone sit beside the plain title")
})

test("torchlight steps between three warm tones from the theme, a step every other tick, never skipping a tone", () => {
  const theme = { warning: "#eda54a", error: "#ea7565" }
  const tones = [mix("#e7e2d4", theme.warning, 0.5), theme.warning, mix(theme.warning, theme.error, 0.4)]
  const seen = Array.from({ length: 48 }, (_, tick) => torchTone(theme, "#e7e2d4", tick))
  assert.deepEqual([...new Set(seen)].sort(), [...tones].sort(), "the accent warmed halfway, the theme's warning color, and that deepened toward its error color")
  assert.ok(seen.every((tone, tick) => tick % 2 === 0 || tone === seen[tick - 1]), "a step every other tick")
  const steps = seen.map((tone) => tones.indexOf(tone))
  assert.ok(steps.slice(1).every((step, i) => Math.abs(step - steps[i]) <= 1), "only to a neighbouring tone, so it flickers gently")
  assert.notDeepEqual(steps.slice(0, 12), [...steps.slice(0, 12)].sort(), "uneven, not a pulse")
  assert.equal(torchTone(theme, "#e7e2d4", 7), torchTone(theme, "#e7e2d4", 31), "the same step, the same light")
  assert.match(torchTone({ warning: { r: 0.93, g: 0.65, b: 0.29, a: 1 }, error: { r: 0.92, g: 0.46, b: 0.4, a: 1 } }, { r: 1, g: 1, b: 1, a: 1 }, 3), /^#[0-9a-f]{6}$/, "the runtime's RGBA colors too")
})
