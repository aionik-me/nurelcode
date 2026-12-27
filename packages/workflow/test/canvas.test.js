import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { createCanvas } from "../src/ui/canvas.js"
import { cellWidth } from "../src/ui/cells.js"
import { boxTitle } from "../src/ui/paint.js"

const border = { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│", lt: "├", rt: "┤" }

test("a canvas clips text at its edges and returns rows as runs of equal color", () => {
  const canvas = createCanvas(6, 2, "#000000")
  canvas.put(4, 0, "abcd", "#ff0000", true)
  canvas.put(-1, 1, "xyz", "#00ff00")
  const rows = canvas.rows()
  assert.deepEqual(rows[0], [{ text: "    ", fg: "#000000", bold: false }, { text: "ab", fg: "#ff0000", bold: true }])
  assert.deepEqual(rows[1], [{ text: "yz", fg: "#00ff00", bold: false }, { text: "    ", fg: "#000000", bold: false }])
  for (const row of rows) assert.equal(cellWidth(row.map((run) => run.text).join("")), 6)
})

test("boxes use the design's border glyphs and carry a title where the runtime draws a box's, when it fits", () => {
  const canvas = createCanvas(8, 3, "#000000")
  canvas.box(0, 0, 8, 3, { border }, "#888888", "hi")
  const text = canvas.rows().map((row) => row.map((run) => run.text).join(""))
  assert.deepEqual(text, ["╭─ hi ─╮", "│      │", "╰──────╯"])
  const narrow = createCanvas(7, 3, "#000000")
  narrow.box(0, 0, 7, 3, { border }, "#888888", "hi")
  assert.equal(narrow.rows()[0].map((run) => run.text).join(""), "╭─────╮", "a title too wide for the edge is left out, as the runtime leaves it")
})

test("a box's top edge carries the design's banner and battlements, from the one place every framed box's comes from", () => {
  const castle = { border: { tl: "╬", tr: "╬", bl: "╬", br: "╬", h: "═", v: "║", lt: "╠", rt: "╣" }, battlements: "▄█", banner: ["◥", "◤"], ellipsis: "…" }
  const drawn = (width, title) => {
    const canvas = createCanvas(width, 3, "#000000")
    canvas.box(0, 0, width, 3, castle, "#888888", title)
    return canvas.rows()
  }
  const text = (rows) => rows.map((row) => row.map((run) => run.text).join(""))
  assert.deepEqual(text(drawn(16, "hi")), ["╬═◥ hi ◤▄█▄█▄█═╬", "║              ║", "╬══════════════╬"], "the sides and bottom keep the border")
  assert.equal(text(drawn(16, "hi"))[0], `╬═${boxTitle(castle, 16, " hi ")}═╬`)
  assert.equal(text(drawn(12))[0], "╬═▄█▄█▄█▄█═╬", "a box without a title, as the comms graph's nodes, is all battlements")
  assert.ok(drawn(16, "hi")[0].every((run) => run.fg === "#888888"), "the banner and battlements are drawn in the box's color")
})

test("every framed box in the views is a DesignBox, whose title the runtime draws is its top edge from boxTitle", async () => {
  const src = new URL("../src/", import.meta.url)
  const views = (await readdir(src, { recursive: true })).filter((name) => name.endsWith(".jsx"))
  const framed = (await Promise.all(views.map((name) => readFile(new URL(name, src), "utf8")))).flatMap((source) => source.match(/<box\b[^\n]*?\sborder\s/g) ?? [])
  assert.equal(framed.length, 1, `one box drawn with all four sides: ${framed.join(" / ")}`)
  const blocks = await readFile(new URL("ui/blocks.jsx", src), "utf8")
  assert.match(blocks, /export function DesignBox[\s\S]*<box border borderColor=[^\n]*\n\s*title=\{boxTitle\(props\.design\.glyphs, width\(\), props\.title\)\}/)
  assert.match(blocks, /onSizeChange=\{function \(\) \{ setWidth\(this\.width\) \}\}/, "laid out for the width the runtime measured")
})

test("wide characters take two cells and never split", () => {
  const canvas = createCanvas(4, 1, "#000000")
  canvas.put(0, 0, "中文字", "#ffffff")
  assert.equal(canvas.rows()[0].map((run) => run.text).join(""), "中文")
  const edge = createCanvas(3, 1, "#000000")
  edge.put(0, 0, "a中文", "#ffffff")
  assert.equal(edge.rows()[0].map((run) => run.text).join(""), "a中")
})

test("a glyph is drawn whole whether it is one code point, joined or combined", () => {
  const canvas = createCanvas(8, 1, "#000000")
  canvas.put(0, 0, "🐉", "#ffffff")
  canvas.put(2, 0, "👩‍💻", "#ffffff")
  canvas.put(4, 0, "e\u0301x", "#ffffff")
  canvas.put(6, 0, "𝕏", "#ffffff")
  assert.equal(canvas.rows()[0].map((run) => run.text).join(""), "🐉👩‍💻e\u0301x𝕏 ")
})
