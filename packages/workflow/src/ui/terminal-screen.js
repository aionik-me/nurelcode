import { cellWidth, stripControl } from "./cells.js"

// The screen of a docked terminal (src/ui/terminal.jsx): it reads what a shell writes, UTF-8 text
// with VT100 and xterm control sequences, into rows of cells with a scrollback, the alternate
// screen that full-screen programs (vim, less, htop) draw on, a scroll region, and the modes the
// keys and paste depend on (application cursor keys, bracketed paste, mouse reporting). Pure: the
// answers a program asks for (cursor position, device attributes, colors) go to `reply`.
//
// A row is { chars, styles, wrapped, version }: one glyph and one style number a cell, a wide
// glyph followed by an empty filler cell. Styles are interned: style 0 is the default and
// styleOf(number) gives { fg, bg, bold, dim, italic, underline, inverse, hidden, strike }, a color
// being undefined (the default), an xterm color number or "#rrggbb".

const DEC_GRAPHICS = { "`": "◆", a: "▒", f: "°", g: "±", j: "┘", k: "┐", l: "┌", m: "└", n: "┼", o: "⎺", p: "⎻", q: "─", r: "⎼", s: "⎽", t: "├", u: "┤", v: "┴", w: "┬", x: "│", y: "≤", z: "≥", "{": "π", "|": "≠", "}": "£", "~": "·" }
const FILLER = ""
const NOTHING = Object.freeze({})
const FRESH_MODES = Object.freeze({ autowrap: true, cursorVisible: true, appCursor: false, appKeypad: false, bracketedPaste: false, origin: false, insert: false, mouse: 0, mouseSGR: false, focus: false, synchronized: false })
// What one cell holds at most (UTF-16 units): a glyph with its marks, or a joined emoji; marks past it are dropped.
const CLUSTER = 32
// A device control, privacy or application string (DCS, PM, APC, SOS) is skipped; one this long without
// its end is taken as not one (output that happened to hold ESC P), and the screen reads on.
const STRING_LIMIT = 65536
const PICTOGRAPH = /\p{Extended_Pictographic}/u

// Widths of the wider-than-ASCII glyphs seen (check marks, box drawing, CJK): measuring one takes
// the Unicode segmenter, and output repeats the same few glyphs on every line.
const widths = new Map()
function widthOf(glyph) {
  const known = widths.get(glyph)
  if (known !== undefined) return known
  if (widths.size > 4096) widths.clear()
  const width = cellWidth(glyph)
  widths.set(glyph, width)
  return width
}

export function createScreen({ cols, rows, scrollback = 2000, reply = () => {}, colors = () => ({}) }) {
  const styles = [NOTHING]
  const styleIDs = new Map([["", 0]])
  const intern = (style) => {
    const key = `${style.fg ?? ""}|${style.bg ?? ""}|${style.bold ?? ""}|${style.dim ?? ""}|${style.italic ?? ""}|${style.underline ?? ""}|${style.inverse ?? ""}|${style.hidden ?? ""}|${style.strike ?? ""}`
    const known = styleIDs.get(key === "||||||||" ? "" : key)
    if (known !== undefined) return known
    styles.push(Object.freeze({ ...style }))
    styleIDs.set(key, styles.length - 1)
    return styles.length - 1
  }
  const blankRow = (width, style = 0) => ({ chars: new Array(width).fill(" "), styles: new Array(width).fill(style), wrapped: false, version: 0 })
  const state = {
    cols, rows, history: [], main: Array.from({ length: rows }, () => blankRow(cols)), alt: undefined,
    x: 0, y: 0, wrapPending: false, pen: {}, penID: 0, top: 0, bottom: rows - 1, saved: undefined, savedMain: undefined,
    modes: { ...FRESH_MODES },
    charsets: ["B", "B"], shift: 0, tabs: new Set(), title: "", cwd: "", cursorStyle: "block", last: " ", version: 0,
    parser: "ground", params: "", intermediates: "", text: "", skipped: 0, work: 0,
  }
  resetTabs()
  const screen = () => state.alt ?? state.main
  // `work` counts rows touched and tab stops stepped, so a test can hold every sequence to what the screen can show.
  const touch = (row) => { row.version++; state.version++; state.work++ }

  function resetTabs() {
    state.tabs = new Set(Array.from({ length: Math.ceil(state.cols / 8) }, (_, i) => i * 8).filter((x) => x > 0 && x < state.cols))
  }

  // The style an erase leaves: the pen's background only (xterm's background color erase).
  const eraseStyle = () => state.pen.bg === undefined ? 0 : intern({ bg: state.pen.bg })

  function put(glyph) {
    const code = glyph.codePointAt(0)
    const width = code >= 0x20 && code < 0x7f ? 1 : widthOf(glyph)
    const lines = screen()
    // A combining mark, a joiner or a variation selector, or a picture after a zero-width joiner,
    // belongs to the glyph before it, as the outer terminal draws them: one cluster in its cells.
    const column = state.wrapPending ? state.x : state.x - 1
    const target = column > 0 && lines[state.y].chars[column] === FILLER ? column - 1 : column
    if (width === 0 || (code > 0x7f && target >= 0 && lines[state.y].chars[target].endsWith("‍") && PICTOGRAPH.test(glyph))) {
      const row = lines[state.y]
      if (target < 0 || row.chars[target].length + glyph.length > CLUSTER) return
      const joined = row.chars[target] + glyph
      // VS16 makes a narrow symbol a two-cell emoji: it takes the cursor's cell too, or stays narrow at the edge.
      if (widthOf(joined) > widthOf(row.chars[target])) {
        if (state.wrapPending || target !== state.x - 1) return
        if (row.chars[state.x + 1] === FILLER) row.chars[state.x + 1] = " "
        row.chars[state.x] = FILLER
        row.styles[state.x] = row.styles[target]
        state.x++
        if (state.x >= state.cols) {
          state.x = state.cols - 1
          state.wrapPending = true
        }
      }
      row.chars[target] = joined
      return touch(row)
    }
    const shown = state.charsets[state.shift] === "0" && DEC_GRAPHICS[glyph] ? DEC_GRAPHICS[glyph] : glyph
    if (state.wrapPending && state.modes.autowrap) {
      lines[state.y].wrapped = true
      state.x = 0
      index()
    }
    state.wrapPending = false
    if (width === 2 && state.x === state.cols - 1) {
      if (!state.modes.autowrap) return
      const row = lines[state.y]
      row.chars[state.x] = " "
      row.styles[state.x] = eraseStyle()
      row.wrapped = true
      touch(row)
      state.x = 0
      index()
    }
    const row = screen()[state.y]
    if (state.modes.insert) {
      row.chars.splice(state.x, 0, ...new Array(width).fill(" "))
      row.styles.splice(state.x, 0, ...new Array(width).fill(0))
      row.chars.length = state.cols
      row.styles.length = state.cols
    }
    // Writing over half of a wide glyph clears its other half.
    if (row.chars[state.x] === FILLER && state.x > 0) row.chars[state.x - 1] = " "
    if (row.chars[state.x + width] === FILLER) row.chars[state.x + width] = " "
    if (width === 2 && row.chars[state.x + 1] !== FILLER && row.chars[state.x + 2] === FILLER) row.chars[state.x + 2] = " "
    row.chars[state.x] = shown
    row.styles[state.x] = state.penID
    if (width === 2) {
      row.chars[state.x + 1] = FILLER
      row.styles[state.x + 1] = state.penID
    }
    touch(row)
    state.last = shown
    state.x += width
    if (state.x >= state.cols) {
      state.x = state.cols - 1
      state.wrapPending = true
    }
  }

  // Moves down a line, scrolling the region when the cursor is on its last line.
  function index() {
    if (state.y === state.bottom) return scrollUp(1)
    if (state.y < state.rows - 1) state.y++
  }

  function reverseIndex() {
    if (state.y === state.top) return scrollDown(1)
    if (state.y > 0) state.y--
  }

  // Lines leaving the top of a full-screen region on the main screen go to the scrollback, trimmed in
  // batches so a flood of output does not shift the whole scrollback once a line. Every row of the
  // region is touched: drawing reused rows at new places measured slower than drawing them again.
  function scrollUp(count, keep = true) {
    const lines = screen()
    const n = Math.min(count, state.bottom - state.top + 1)
    const removed = lines.splice(state.top, n)
    if (keep && !state.alt && state.top === 0) {
      state.history.push(...removed)
      if (state.history.length > scrollback + 256) state.history.splice(0, state.history.length - scrollback)
    }
    lines.splice(state.bottom - n + 1, 0, ...Array.from({ length: n }, () => blankRow(state.cols, eraseStyle())))
    lines.slice(state.top, state.bottom + 1).forEach(touch)
  }

  function scrollDown(count) {
    const lines = screen()
    const n = Math.min(count, state.bottom - state.top + 1)
    lines.splice(state.bottom - n + 1, n)
    lines.splice(state.top, 0, ...Array.from({ length: n }, () => blankRow(state.cols, eraseStyle())))
    lines.slice(state.top, state.bottom + 1).forEach(touch)
  }

  function erase(row, from, to) {
    const style = eraseStyle()
    for (let x = Math.max(0, from); x < Math.min(state.cols, to); x++) {
      row.chars[x] = " "
      row.styles[x] = style
    }
    touch(row)
  }

  function moveTo(x, y) {
    const low = state.modes.origin ? state.top : 0
    const high = state.modes.origin ? state.bottom : state.rows - 1
    state.x = Math.max(0, Math.min(state.cols - 1, x))
    state.y = Math.max(low, Math.min(high, y + (state.modes.origin ? state.top : 0)))
    state.wrapPending = false
  }

  function saveCursor() {
    state.saved = { x: state.x, y: state.y, pen: { ...state.pen }, charsets: [...state.charsets], shift: state.shift, origin: state.modes.origin, wrapPending: state.wrapPending }
  }

  function restoreCursor() {
    const saved = state.saved ?? { x: 0, y: 0, pen: {}, charsets: ["B", "B"], shift: 0, origin: false, wrapPending: false }
    state.pen = { ...saved.pen }
    state.penID = intern(state.pen)
    state.charsets = [...saved.charsets]
    state.shift = saved.shift
    state.modes.origin = saved.origin
    state.x = Math.min(saved.x, state.cols - 1)
    state.y = Math.min(saved.y, state.rows - 1)
    state.wrapPending = saved.wrapPending
  }

  function useAlternate(on, clear) {
    if (on === Boolean(state.alt)) return
    state.alt = on ? Array.from({ length: state.rows }, () => blankRow(state.cols)) : undefined
    if (!on && clear) state.main.forEach(touch)
    state.top = 0
    state.bottom = state.rows - 1
    state.version++
  }

  function reset() {
    state.alt = undefined
    state.main = Array.from({ length: state.rows }, () => blankRow(state.cols))
    state.x = 0
    state.y = 0
    state.wrapPending = false
    state.pen = {}
    state.penID = 0
    state.top = 0
    state.bottom = state.rows - 1
    state.saved = undefined
    state.charsets = ["B", "B"]
    state.shift = 0
    Object.assign(state.modes, FRESH_MODES)
    resetTabs()
    state.version++
  }

  function sgr(list) {
    const pen = { ...state.pen }
    const values = list.length ? list : [[0]]
    for (let i = 0; i < values.length; i++) {
      const [code, ...sub] = values[i]
      if (code === 0) Object.keys(pen).forEach((key) => delete pen[key])
      else if (code === 1) pen.bold = true
      else if (code === 2) pen.dim = true
      else if (code === 3) pen.italic = true
      else if (code === 4) pen.underline = sub[0] !== 0 || undefined
      else if (code === 7) pen.inverse = true
      else if (code === 8) pen.hidden = true
      else if (code === 9) pen.strike = true
      else if (code === 21) pen.underline = true
      else if (code === 22) { delete pen.bold; delete pen.dim }
      else if (code === 23) delete pen.italic
      else if (code === 24) delete pen.underline
      else if (code === 27) delete pen.inverse
      else if (code === 28) delete pen.hidden
      else if (code === 29) delete pen.strike
      else if (code >= 30 && code <= 37) pen.fg = code - 30
      else if (code === 39) delete pen.fg
      else if (code >= 40 && code <= 47) pen.bg = code - 40
      else if (code === 49) delete pen.bg
      else if (code >= 90 && code <= 97) pen.fg = code - 82
      else if (code >= 100 && code <= 107) pen.bg = code - 92
      else if (code === 38 || code === 48 || code === 58) {
        // 38;5;n and 38;2;r;g;b, or their colon forms 38:5:n and 38:2:[space]:r:g:b.
        const parts = sub.length ? sub : values.slice(i + 1).map((value) => value[0])
        const color = parts[0] === 5 ? parts[1] : parts[0] === 2 ? hex(sub.length && parts.length > 4 ? parts.slice(2, 5) : parts.slice(1, 4)) : undefined
        if (!sub.length) i += parts[0] === 5 ? 2 : parts[0] === 2 ? 4 : 0
        if (code !== 58 && color !== undefined && (typeof color === "string" || (color >= 0 && color <= 255))) pen[code === 38 ? "fg" : "bg"] = color
      }
      Object.keys(pen).forEach((key) => { if (pen[key] === undefined) delete pen[key] })
    }
    state.pen = pen
    state.penID = intern(pen)
  }

  function privateMode(number, on) {
    const modes = state.modes
    if (number === 1) modes.appCursor = on
    else if (number === 6) { modes.origin = on; moveTo(0, 0) }
    else if (number === 7) modes.autowrap = on
    else if (number === 25) modes.cursorVisible = on
    else if (number === 47 || number === 1047) useAlternate(on, number === 1047)
    else if (number === 1048) on ? saveCursor() : restoreCursor()
    else if (number === 1049) {
      if (on) { saveCursor(); useAlternate(true) } else { useAlternate(false); restoreCursor() }
    }
    else if ([1000, 1002, 1003].includes(number)) modes.mouse = on ? number : 0
    else if (number === 1006) modes.mouseSGR = on
    else if (number === 1004) modes.focus = on
    else if (number === 2004) modes.bracketedPaste = on
    else if (number === 2026) modes.synchronized = on
    state.version++
  }

  function csi(final) {
    const marker = /^[?>=<]/.test(state.params) ? state.params[0] : ""
    const list = (marker ? state.params.slice(1) : state.params).split(";").map((part) => part.split(":").map((value) => value === "" ? undefined : Number(value)))
    const n = (index, fallback = 1) => list[index]?.[0] || fallback
    const lines = screen()
    const row = lines[state.y]
    if (state.intermediates === " " && final === "q") { state.cursorStyle = ["block", "block", "block", "underline", "underline", "bar", "bar"][n(0, 0)] ?? "block"; return state.version++ }
    if (state.intermediates === "!" && final === "p") return softReset()
    if (state.intermediates) return
    if (marker === "?" && (final === "h" || final === "l")) return list.forEach(([number]) => privateMode(number, final === "h"))
    if (marker === ">" && final === "c") return reply("\x1b[>0;276;0c")
    if (marker === "?" && final === "n" && n(0) === 6) return reply(`\x1b[?${state.y + 1};${state.x + 1}R`)
    if (marker) return
    switch (final) {
      case "@": { const count = Math.min(n(0), state.cols - state.x); row.chars.splice(state.x, 0, ...new Array(count).fill(" ")); row.styles.splice(state.x, 0, ...new Array(count).fill(eraseStyle())); row.chars.length = state.cols; row.styles.length = state.cols; state.wrapPending = false; return touch(row) }
      case "A": state.y = Math.max(state.y >= state.top ? state.top : 0, state.y - n(0)); state.wrapPending = false; return
      case "B": case "e": state.y = Math.min(state.y <= state.bottom ? state.bottom : state.rows - 1, state.y + n(0)); state.wrapPending = false; return
      case "C": case "a": state.x = Math.min(state.cols - 1, state.x + n(0)); state.wrapPending = false; return
      case "D": state.x = Math.max(0, state.x - n(0)); state.wrapPending = false; return
      case "E": state.x = 0; state.y = Math.min(state.bottom, state.y + n(0)); state.wrapPending = false; return
      case "F": state.x = 0; state.y = Math.max(state.top, state.y - n(0)); state.wrapPending = false; return
      case "G": case "`": state.x = Math.min(state.cols - 1, n(0) - 1); state.wrapPending = false; return
      case "H": case "f": return moveTo(n(1) - 1, n(0) - 1)
      // A repeat count goes no further than the screen holds: past it nothing more would change.
      case "I": for (let i = 0; i < Math.min(n(0), state.cols); i++) tab(); return
      case "Z": for (let i = 0; i < Math.min(n(0), state.cols); i++) { state.x = Math.max(0, ...[...state.tabs].filter((stop) => stop < state.x)); state.work++ } state.wrapPending = false; return
      case "J": {
        const mode = n(0, 0)
        if (mode === 0) { erase(row, state.x, state.cols); lines.slice(state.y + 1).forEach((line) => erase(line, 0, state.cols)) }
        if (mode === 1) { erase(row, 0, state.x + 1); lines.slice(0, state.y).forEach((line) => erase(line, 0, state.cols)) }
        if (mode === 2) lines.forEach((line) => erase(line, 0, state.cols))
        if (mode === 3 && !state.alt) { state.history = []; state.version++ }
        return
      }
      case "K": { const mode = n(0, 0); return erase(row, mode === 0 ? state.x : 0, mode === 1 ? state.x + 1 : state.cols) }
      case "L": case "M": {
        if (state.y < state.top || state.y > state.bottom) return
        const top = state.top
        state.top = state.y
        final === "L" ? scrollDown(n(0)) : scrollUp(n(0), false)
        state.top = top
        state.x = 0
        return
      }
      case "P": { const count = Math.min(n(0), state.cols - state.x); row.chars.splice(state.x, count); row.styles.splice(state.x, count); row.chars.push(...new Array(count).fill(" ")); row.styles.push(...new Array(count).fill(eraseStyle())); state.wrapPending = false; return touch(row) }
      case "S": return scrollUp(n(0))
      case "T": return scrollDown(n(0))
      case "X": return erase(row, state.x, state.x + n(0))
      case "b": for (let i = 0; i < Math.min(n(0), state.cols * state.rows); i++) put(state.last); return
      case "c": return n(0, 0) === 0 ? reply("\x1b[?62;22c") : undefined
      case "d": return moveTo(state.x, n(0) - 1)
      case "g": { const mode = n(0, 0); if (mode === 0) state.tabs.delete(state.x); if (mode === 3) state.tabs.clear(); return }
      case "h": case "l": return list.forEach(([number]) => { if (number === 4) state.modes.insert = final === "h" })
      case "m": return sgr(list.filter((part) => part.length).map((part) => part.map((value) => value ?? 0)))
      case "n": return n(0) === 5 ? reply("\x1b[0n") : n(0) === 6 ? reply(`\x1b[${state.y + 1 - (state.modes.origin ? state.top : 0)};${state.x + 1}R`) : undefined
      case "r": {
        const top = n(0) - 1
        const bottom = Math.min(state.rows, n(1, state.rows)) - 1
        if (top >= bottom) return
        state.top = top
        state.bottom = bottom
        return moveTo(0, 0)
      }
      case "s": return saveCursor()
      case "u": return restoreCursor()
      case "t": return n(0, 0) === 18 ? reply(`\x1b[8;${state.rows};${state.cols}t`) : undefined
    }
  }

  function softReset() {
    Object.assign(state.modes, { autowrap: true, cursorVisible: true, appCursor: false, appKeypad: false, origin: false, insert: false })
    state.pen = {}
    state.penID = 0
    state.top = 0
    state.bottom = state.rows - 1
    state.version++
  }

  function tab() {
    state.x = Math.min(state.cols - 1, Math.min(...[...state.tabs].filter((stop) => stop > state.x), state.cols - 1))
    state.wrapPending = false
    state.work++
  }

  function osc(text) {
    const split = text.indexOf(";")
    const code = split < 0 ? text : text.slice(0, split)
    const value = split < 0 ? "" : text.slice(split + 1)
    // The title and the folder are drawn by the outer terminal's renderer: no control character gets through.
    if (code === "0" || code === "2") { state.title = stripControl(value).slice(0, 200); return state.version++ }
    if (code === "7") {
      const path = /^file:\/\/[^/]*(\/.*)$/.exec(value)?.[1]
      // Each run of %XX decodes as UTF-8 (bytes that are not become U+FFFD); a % without two hex digits stays as written.
      if (path) state.cwd = stripControl(path.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.slice(1).split("%").map((hex) => Number.parseInt(hex, 16))).toString("utf8")))
      return state.version++
    }
    // Programs ask for the colors to pick light or dark themes of their own (vim, delta, bat).
    if ((code === "10" || code === "11") && value === "?") {
      const color = colors()[code === "10" ? "fg" : "bg"]
      if (typeof color === "string" && /^#[0-9a-f]{6}/i.test(color)) {
        const [r, g, b] = [1, 3, 5].map((i) => color.slice(i, i + 2))
        reply(`\x1b]${code};rgb:${r}${r}/${g}${g}/${b}${b}\x1b\\`)
      }
    }
  }

  function escape(final) {
    const inter = state.intermediates
    if (inter === "(" || inter === ")") { state.charsets[inter === "(" ? 0 : 1] = final; return }
    if (inter) return
    switch (final) {
      case "7": return saveCursor()
      case "8": return restoreCursor()
      case "D": return index()
      case "E": state.x = 0; state.wrapPending = false; return index()
      case "M": state.wrapPending = false; return reverseIndex()
      case "H": state.tabs.add(state.x); return
      case "c": return reset()
      case "=": state.modes.appKeypad = true; return
      case ">": state.modes.appKeypad = false; return
    }
  }

  function control(code) {
    if (code === 8) { state.x = Math.max(0, state.x - 1); state.wrapPending = false; return }
    if (code === 9) return tab()
    if (code === 10 || code === 11 || code === 12) { state.wrapPending = false; return index() }
    if (code === 13) { state.x = 0; state.wrapPending = false; return }
    if (code === 14) state.shift = 1
    if (code === 15) state.shift = 0
  }

  // Reads one chunk of the shell's output; sequences may be split across chunks.
  function write(text) {
    for (const glyph of text) {
      const code = glyph.codePointAt(0)
      const parser = state.parser
      if (parser === "ground") {
        // C1 controls (U+0080 to U+009F) are not drawn: an outer terminal could read one as a control of its own.
        if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) put(glyph)
        else if (code === 0x1b) { state.parser = "escape"; state.intermediates = "" }
        else control(code)
      } else if (code === 0x18 || code === 0x1a) {
        // CAN and SUB cancel any sequence or string under way.
        state.parser = "ground"
      } else if (parser === "escape") {
        if (code === 0x5b && !state.intermediates) { state.parser = "csi"; state.params = ""; state.intermediates = "" }
        else if (code === 0x5d && !state.intermediates) { state.parser = "osc"; state.text = "" }
        else if ([0x50, 0x58, 0x5e, 0x5f].includes(code) && !state.intermediates) { state.parser = "string"; state.skipped = 0 }
        else if (code >= 0x20 && code <= 0x2f) state.intermediates += glyph
        else if (code === 0x1b) state.intermediates = ""
        else if (code < 0x20) control(code)
        else { state.parser = "ground"; escape(glyph) }
        if (state.intermediates.length > 16) state.parser = "ground"
      } else if (parser === "csi") {
        if ((code >= 0x30 && code <= 0x3f)) state.params += glyph
        else if (code >= 0x20 && code <= 0x2f) state.intermediates += glyph
        else if (code >= 0x40 && code <= 0x7e) { state.parser = "ground"; csi(glyph) }
        else if (code === 0x1b) { state.parser = "escape"; state.intermediates = "" }
        else if (code < 0x20) control(code)
        else state.parser = "ground"
        if (state.params.length > 256 || state.intermediates.length > 16) state.parser = "ground"
      } else if (parser === "osc") {
        if (code === 0x07) { state.parser = "ground"; osc(state.text) }
        else if (code === 0x1b) state.parser = "osc-escape"
        else if (state.text.length < 4096) state.text += glyph
      } else if (parser === "osc-escape") {
        osc(state.text)
        state.parser = code === 0x5c ? "ground" : "escape"
        state.intermediates = ""
        if (code !== 0x5c) write(glyph)
      } else if (parser === "string") {
        if (code === 0x07 || ++state.skipped > STRING_LIMIT) state.parser = "ground"
        else if (code === 0x1b) state.parser = "string-escape"
      } else if (parser === "string-escape") {
        // ESC \ ends the string; ESC and anything else leaves it, and that escape is read.
        state.parser = code === 0x5c ? "ground" : "escape"
        state.intermediates = ""
        if (code !== 0x5c) write(glyph)
      }
    }
  }

  // A new size keeps what was on screen: rows above the cursor move into the scrollback when the
  // screen gets shorter and come back when it grows. Lines are not re-wrapped.
  function resize(width, height) {
    if (width === state.cols && height === state.rows) return
    const fit = (row) => {
      if (row.chars.length > width) {
        row.chars.length = width
        row.styles.length = width
        // A wide glyph whose second cell was cut off no longer fits.
        if (cellWidth(row.chars[width - 1]) === 2) row.chars[width - 1] = " "
      }
      while (row.chars.length < width) { row.chars.push(" "); row.styles.push(0) }
      row.version++
    }
    const lines = [state.main, ...(state.alt ? [state.alt] : [])]
    for (const buffer of lines) buffer.forEach(fit)
    if (height < state.rows) {
      const extra = Math.max(0, state.y - (height - 1))
      const moved = state.main.splice(0, extra)
      state.history.push(...moved)
      state.main.length = Math.min(state.main.length, height)
      if (state.alt) { state.alt.splice(0, extra); state.alt.length = Math.min(state.alt.length, height) }
      state.y -= extra
    }
    if (height > state.rows) {
      const back = Math.min(state.alt ? 0 : state.history.length, height - state.rows)
      state.main.unshift(...state.history.splice(state.history.length - back, back).map((row) => { fit(row); return row }))
      while (state.main.length < height) state.main.push(blankRow(width))
      if (state.alt) while (state.alt.length < height) state.alt.push(blankRow(width))
      state.y += back
    }
    if (state.history.length > scrollback) state.history.splice(0, state.history.length - scrollback)
    state.cols = width
    state.rows = height
    state.top = 0
    state.bottom = height - 1
    state.x = Math.min(state.x, width - 1)
    state.y = Math.min(state.y, height - 1)
    state.wrapPending = false
    resetTabs()
    state.version++
  }

  // A screen kept for a new program (a tab reopened): the old one's full-screen view, modes and
  // colors go, its text stays, and the new program starts on a fresh line below a dim `note`.
  function resume(note) {
    useAlternate(false)
    Object.assign(state.modes, FRESH_MODES)
    Object.assign(state, { pen: {}, penID: 0, top: 0, bottom: state.rows - 1, charsets: ["B", "B"], shift: 0, parser: "ground", wrapPending: false })
    write(`${state.x ? "\r\n" : ""}\x1b[2m${note}\x1b[0m\r\n`)
  }

  return {
    write, resize, reset, resume,
    get cols() { return state.cols },
    get rows() { return state.rows },
    get version() { return state.version },
    get work() { return state.work },
    get title() { return state.title },
    get cwd() { return state.cwd },
    get modes() { return state.modes },
    get alternate() { return Boolean(state.alt) },
    get history() { return state.alt ? 0 : Math.min(state.history.length, scrollback) },
    get cursor() { return { x: state.x, y: state.y, visible: state.modes.cursorVisible, style: state.cursorStyle } },
    styleOf: (id) => styles[id] ?? NOTHING,
    // The rows shown `back` rows up into the scrollback (0: the live screen).
    view(back = 0) {
      if (state.alt || back <= 0) return screen().slice()
      // Storage trims in batches; what shows is the scrollback's own length.
      const kept = state.history.slice(-scrollback)
      const lines = [...kept, ...state.main]
      const end = lines.length - Math.min(back, kept.length)
      return lines.slice(Math.max(0, end - state.rows), end)
    },
    // Text of the shown rows, for tests and the footer's search: trailing blanks trimmed.
    text(back = 0) {
      return this.view(back).map((row) => row.chars.join("").trimEnd())
    },
  }
}

// A row as runs of one style, ready to draw as spans; the cell under the cursor, when given, is a
// run of its own. Wide glyphs carry their filler cell's width with them.
export function runsOf(row, width, cursor) {
  const runs = []
  for (let x = 0; x < width; x++) {
    const glyph = row.chars[x] ?? " "
    const style = row.styles[x] ?? 0
    const last = runs.at(-1)
    const atCursor = x === cursor
    if (last && !last.cursor && !atCursor && last.style === style) last.text += glyph
    else runs.push({ text: glyph, style, cursor: atCursor || undefined })
  }
  return runs
}

function hex(values) {
  if (values.length < 3 || values.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return undefined
  return `#${values.map((value) => value.toString(16).padStart(2, "0")).join("")}`
}
