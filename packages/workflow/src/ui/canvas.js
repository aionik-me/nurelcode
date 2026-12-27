import { cellWidth, PRINTABLE } from "./cells.js"
import { boxTitle } from "./paint.js"

// A grid of terminal cells for drawings that flexbox cannot express (the comms graph and
// sequence diagram). Each cell holds a glyph, a color and boldness; rows come back as runs
// of equal style, ready to render as spans. A wide glyph takes its cell plus a filler.
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" })
const FILLER = ""

export function createCanvas(width, height, background) {
  // put replaces a cell, so a large empty canvas can share one blank.
  const blank = { glyph: " ", fg: background, bold: false }
  const cells = Array.from({ length: height }, () => Array(width).fill(blank))
  const put = (x, y, text, fg, bold = false) => {
    if (y < 0 || y >= height) return
    const value = String(text)
    // Most of a drawing is ASCII or one glyph at a time, whose code points are its characters
    // already; segmenting them was most of a comms graph frame.
    const clusters = PRINTABLE.test(value) || (value.length <= 2 && [...value].length === 1) ? value : Array.from(segmenter.segment(value), (part) => part.segment)
    let column = x
    for (const segment of clusters) {
      const size = cellWidth(segment)
      if (size === 0) continue
      if (column >= 0 && column + size <= width) {
        cells[y][column] = { glyph: segment, fg, bold }
        if (size === 2) cells[y][column + 1] = { glyph: FILLER, fg, bold }
      }
      column += size
      if (column >= width) return
    }
  }
  return {
    width, height, put,
    // A box in the design's border, its top edge laid out as the runtime lays out a box's: the
    // title, banner and battlements from the third cell (boxTitle), shown only when they fit.
    box(x, y, w, h, glyphs, fg, title) {
      const border = glyphs.border
      put(x, y, border.tl + border.h.repeat(Math.max(0, w - 2)) + border.tr, fg)
      for (let row = 1; row < h - 1; row++) { put(x, y + row, border.v, fg); put(x + w - 1, y + row, border.v, fg) }
      put(x, y + h - 1, border.bl + border.h.repeat(Math.max(0, w - 2)) + border.br, fg)
      const top = boxTitle(glyphs, w, title && ` ${title} `)
      if (top && cellWidth(top) <= w - 4) put(x + 2, y, top, fg, Boolean(title))
    },
    rows() {
      return cells.map((row) => row.reduce((runs, cell) => {
        const last = runs.at(-1)
        if (last && last.fg === cell.fg && last.bold === cell.bold) last.text += cell.glyph
        else runs.push({ text: cell.glyph, fg: cell.fg, bold: cell.bold })
        return runs
      }, []))
    },
  }
}
