import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { cellWidth, truncateCells, padCells, stripControl, asciiText, oneLine, wrapCells } from "../src/ui/cells.js"

test("cell width counts wide characters, emoji pictures and combining marks as a terminal does", () => {
  assert.equal(cellWidth("abc"), 3)
  assert.equal(cellWidth("中文"), 4)
  assert.equal(cellWidth("⚡"), 2)
  assert.equal(cellWidth("★◆✦⠋▁█╭"), 7)
  assert.equal(cellWidth("é"), 1)
  assert.equal(cellWidth("👩‍💻"), 2)
  assert.equal(cellWidth("a\u0007b"), 2)
  assert.equal(cellWidth(""), 0)
})

test("truncation and padding work in cells, never split a character, and accept an ASCII ellipsis", () => {
  assert.equal(truncateCells("abcdef", 4), "abc…")
  assert.equal(truncateCells("abc", 4), "abc")
  assert.equal(truncateCells("中文字", 4), "中…")
  assert.equal(cellWidth(truncateCells("中文字", 4)), 3)
  assert.equal(padCells("中文字", 4), "中… ")
  assert.equal(padCells("ab", 4), "ab  ")
  assert.equal(truncateCells("abcdef", 4, "~"), "abc~")
  assert.equal(truncateCells("abc", 0), "")
  assert.equal(stripControl("a\u001b[31mb\u0000"), "a[31mb")
})

test("format characters occupy no cells", () => {
  assert.equal(cellWidth("a​b"), 2)
  assert.equal(cellWidth("a‍b"), 2)
  assert.equal(cellWidth("a⁠b"), 2)
  assert.equal(cellWidth("a­b"), 2)
  assert.equal(cellWidth("👩‍💻"), 2)
})

test("ASCII-safe text spells common symbols in ASCII and anything else as ?", () => {
  assert.equal(asciiText("a · b — c → d ↳ e …"), "a - b - c -> d > e ...")
  assert.equal(asciiText("Revisión ✓"), "Revisi?n ?")
  assert.equal(oneLine("bad\u001b]0;x\u0007\nline"), "bad]0;x line")
})

test("wrapping breaks at spaces, splits only words longer than a row, keeps indentation and never splits a character", () => {
  assert.deepEqual(wrapCells("the quick brown fox", 9), ["the quick", "brown fox"])
  assert.deepEqual(wrapCells("abcdefghij", 4), ["abcd", "efgh", "ij"])
  assert.deepEqual(wrapCells("  indented code", 20), ["  indented code"])
  assert.deepEqual(wrapCells("中文字中文", 4), ["中文", "字中", "文"])
  assert.deepEqual(wrapCells("", 10), [""])
  assert.deepEqual(wrapCells("a\u001b[31m b", 10), ["a[31m b"])
  assert.ok(wrapCells("lorem ipsum dolor sit amet, consectetur adipiscing elit", 12).every((row) => cellWidth(row) <= 12))
})

test("a long line wraps in time proportional to its length, wide characters included", () => {
  // Agents write paragraphs thousands of characters long; measuring the row again for every word
  // made each refresh of a live view take most of a second. That cost grows with the row a word
  // joins, so wrapping into 136-cell rows is timed against wrapping the same text into 8-cell rows,
  // alternately (the fastest of five each): about as long, where measuring rows again took 40 times as long.
  const words = Array.from({ length: 12000 }, (_, index) => index % 7 ? "evidence" : "中文")
  const text = words.join(" ")
  const rows = wrapCells(text, 136)
  const timed = (width) => {
    const started = performance.now()
    wrapCells(text, width)
    return performance.now() - started
  }
  const runs = Array.from({ length: 5 }, () => [timed(136), timed(8)])
  const [wide, narrow] = [0, 1].map((side) => Math.min(...runs.map((run) => run[side])))
  assert.ok(wide < 12 * narrow, `136-cell rows took ${wide.toFixed(1)} ms, 8-cell rows ${narrow.toFixed(1)} ms`)
  assert.ok(rows.every((row) => cellWidth(row) <= 136))
  assert.deepEqual(rows.join(" ").split(" "), words)
  assert.equal(truncateCells("x".repeat(100000), 10), "xxxxxxxxx…")
})

test("a kept width is the width measured, for wide text, emoji, joined and combined characters and every design glyph", async () => {
  // Strings longer than 8 code units are measured every time, so the same text padded with spaces is measured afresh.
  const fresh = (text) => cellWidth(`${text}${" ".repeat(9)}`) - 9
  const designs = new URL("../designs/", import.meta.url)
  const strings = (value) => typeof value === "string" ? [value, ...value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []
  const glyphs = (await Promise.all((await readdir(designs)).map(async (name) => strings(JSON.parse(await readFile(new URL(name, designs), "utf8")).glyphs)))).flat()
  assert.ok(glyphs.length > 500)
  for (const text of ["中文", "字", "⚡", "🐉", "👩‍💻", "🏳️‍🌈", "⚔️", "\u00e9", "e\u0301", "\u0301", "a\u200bb", "𝕏", ...glyphs]) {
    const first = cellWidth(text)
    assert.equal(cellWidth(text), first, text)
    assert.equal(fresh(text), first, text)
  }
  assert.equal(cellWidth("e\u0301"), 1)
  assert.equal(cellWidth("🏳️‍🌈"), 2)
})
