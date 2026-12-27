import { escapeRegExp } from "../escape-regexp.js"
import { cellWidth } from "./cells.js"

// The Files editor's text, apart from the screen (./editor.jsx draws it): its lines, the cursor and a
// selection, edits that undo and redo, indentation, search and replace, and which rows of a long file
// are on screen. Lines are kept as an array, so an edit costs its own lines and one move of the
// array, and the screen lays out only the rows it shows (viewRows), which keeps a 50,000-line file
// quick. Columns are UTF-16 offsets into a line; what the screen needs is measured in cells, a tab
// reaching the next multiple of `tab` within its row. The measuring loops run on every drawn row and
// every key, so they are plain loops over code points rather than array methods.
const HISTORY = 1000
// Typing within this long of the last key, on the same line, undoes as one step.
const TYPING_PAUSE = 1500
const MATCH_LIMIT = 100000
const PAIRS = { "{": "}", "[": "]", "(": ")" }

export function createBuffer(text, options = {}) {
  const unit = options.indent ?? "  "
  const tab = options.tab ?? 4
  const lines = text.split(/\r?\n/)
  const state = { lines, cursor: { row: 0, col: 0 }, anchor: undefined, goal: undefined, done: [], undone: [], stamp: 0, stamps: 0, version: 0,
    saved: { stamp: 0, lines: lines.slice() }, found: { key: "", matches: [] } }
  const line = (row) => state.lines[row] ?? ""
  const clamp = (position) => {
    const row = Math.max(0, Math.min(state.lines.length - 1, position.row))
    return { row, col: Math.max(0, Math.min(line(row).length, position.col)) }
  }
  // Lines first..first+count-1 become `next`; listeners hear it (the syntax colors' line states).
  const splice = (first, count, next) => {
    // Spread into splice's arguments, a long list of lines would run out of stack: a large change builds the array anew.
    const large = next.length > 1000 || count > 1000
    if (large) state.lines = state.lines.slice(0, first).concat(next, state.lines.slice(first + count))
    if (!large) state.lines.splice(first, count, ...next)
    state.version++
    buffer.onSplice?.(first, count, next.length)
  }
  // One step of undo: lines first..last replaced by `next`, the cursor then at `cursor`. A run of
  // typing (or of deleting) on one line merges into the step before it.
  const edit = (first, last, next, cursor, kind) => {
    const removed = state.lines.slice(first, last + 1)
    const before = { cursor: state.cursor, anchor: state.anchor }
    const previous = state.done.at(-1)
    const stamp = state.stamp
    const now = Date.now()
    const merge = kind !== undefined && previous?.kind === kind && previous.first === first && previous.inserted.length === 1 && removed.length === 1 && next.length === 1
      && !state.anchor && same(previous.after.cursor, state.cursor) && now - previous.time < TYPING_PAUSE && state.undone.length === 0
    splice(first, removed.length, next)
    state.cursor = cursor
    state.anchor = undefined
    state.goal = undefined
    state.stamp = ++state.stamps
    state.undone = []
    if (merge) return Object.assign(previous, { inserted: next, after: { cursor }, stampAfter: state.stamp, time: now })
    state.done.push({ kind, first, removed, inserted: next, before, after: { cursor }, stampBefore: stamp, stampAfter: state.stamp, time: now })
    if (state.done.length > HISTORY) state.done.shift()
  }
  const range = () => {
    if (!state.anchor || same(state.anchor, state.cursor)) return undefined
    return before(state.anchor, state.cursor) ? { start: state.anchor, end: state.cursor } : { start: state.cursor, end: state.anchor }
  }
  // The selection (or nothing at the cursor) becomes `text`; place(start) moves the cursor after.
  const replace = (text, kind, place) => {
    const selected = range() ?? { start: state.cursor, end: state.cursor }
    const head = line(selected.start.row).slice(0, selected.start.col)
    const tail = line(selected.end.row).slice(selected.end.col)
    const pieces = text.split("\n")
    const next = [...pieces.slice(0, -1), pieces.at(-1) + tail]
    next[0] = head + next[0]
    const cursor = place ? place(selected.start) : { row: selected.start.row + pieces.length - 1, col: (pieces.length === 1 ? head.length : 0) + pieces.at(-1).length }
    edit(selected.start.row, selected.end.row, next, cursor, range() ? undefined : kind)
  }
  // The rows a line command acts on: the selection's (one ending at the start of a row leaves that
  // row out), else the cursor's.
  const rows = () => {
    const selected = range()
    if (!selected) return { first: state.cursor.row, last: state.cursor.row, whole: false }
    const last = selected.end.col === 0 && selected.end.row > selected.start.row ? selected.end.row - 1 : selected.end.row
    return { first: selected.start.row, last, whole: selected.start.row !== selected.end.row }
  }
  // Each line of `span` changed; a selection of whole lines stays selected, a lone cursor keeps its place in the text.
  // A selection ending at the start of a row leaves that row (the cursor's) out of the span.
  const relines = (span, change) => {
    const next = state.lines.slice(span.first, span.last + 1).map(change)
    const shift = state.cursor.row > span.last ? 0 : next[state.cursor.row - span.first].length - line(state.cursor.row).length
    edit(span.first, span.last, next, span.whole ? { row: span.last, col: next.at(-1).length } : clamp({ row: state.cursor.row, col: state.cursor.col + shift }), undefined)
    if (span.whole) state.anchor = { row: span.first, col: 0 }
  }
  const move = (to, select) => {
    if (select && !state.anchor) state.anchor = state.cursor
    if (!select) state.anchor = undefined
    state.cursor = clamp(to)
  }
  const vertical = (delta, select, wrap) => {
    const from = state.cursor
    const starts = wrap ? wrapStarts(line(from.row), wrap.width, tab) : [0]
    const part = partOf(starts, from.col)
    state.goal ??= cellsBefore(line(from.row), from.col, tab, starts[part])
    const goal = state.goal
    const target = wrap ? visualStep(state.lines, { row: from.row, part }, delta, wrap.width, tab) : { row: from.row + delta, part: 0 }
    if (target.row < 0) return move({ row: 0, col: 0 }, select)
    if (target.row >= state.lines.length) return move({ row: state.lines.length - 1, col: line(state.lines.length - 1).length }, select)
    const targetStarts = wrap ? wrapStarts(line(target.row), wrap.width, tab) : [0]
    const wraps = target.part + 1 < targetStarts.length
    move({ row: target.row, col: colAt(line(target.row), goal, tab, targetStarts[target.part] ?? 0, wraps ? targetStarts[target.part + 1] : line(target.row).length, wraps) }, select)
    state.goal = goal
  }

  const buffer = {
    get lines() { return state.lines },
    get cursor() { return state.cursor },
    get anchor() { return state.anchor },
    get version() { return state.version },
    get canUndo() { return state.done.length > 0 },
    onSplice: undefined,
    text: () => state.lines.join("\n"),
    selection: range,
    selectedText() {
      const selected = range()
      if (!selected) return ""
      if (selected.start.row === selected.end.row) return line(selected.start.row).slice(selected.start.col, selected.end.col)
      return [line(selected.start.row).slice(selected.start.col), ...state.lines.slice(selected.start.row + 1, selected.end.row), line(selected.end.row).slice(0, selected.end.col)].join("\n")
    },
    // Changed since the last save: compared line by line only once an edit was made, and lines no
    // edit touched are the same strings, so a long file compares quickly.
    dirty: () => state.stamp !== state.saved.stamp && !sameLines(state.lines, state.saved.lines),
    // The text as it is now, to mark saved once a save of it completes (mark()), so edits made
    // while it was written stay unsaved.
    mark: () => ({ stamp: state.stamp, lines: state.lines.slice() }),
    markSaved(mark = buffer.mark()) { state.saved = mark },
    // Runs `action` (a key's edits); one that throws leaves the text, the cursor and undo as they were and
    // its error is returned, so a key's listener never throws and never leaves half an edit behind.
    attempt(action) {
      const kept = { ...state, lines: state.lines.slice(), done: state.done.slice(), undone: state.undone.slice() }
      // A run of typing merges into the step before it in place.
      const previous = state.done.at(-1)
      const merged = previous && { ...previous }
      try {
        action()
        return undefined
      } catch (error) {
        const touched = kept.version !== state.version
        Object.assign(state, kept)
        if (previous) Object.assign(previous, merged)
        if (touched) {
          state.version++
          state.found = { key: "", matches: [] }
          buffer.onSplice?.(0, state.lines.length, state.lines.length)
        }
        return error
      }
    },
    setCursor(position, select = false) {
      state.goal = undefined
      move(position, select)
    },
    selectAll() {
      state.anchor = { row: 0, col: 0 }
      state.cursor = { row: state.lines.length - 1, col: line(state.lines.length - 1).length }
    },
    // A move: left, right, up, down, home, end, wordLeft, wordRight, top, bottom; `count` rows for
    // up and down (the page keys). With `wrap` ({ width }) up and down go by the rows on screen.
    move(direction, { select = false, count = 1, wrap } = {}) {
      const at = state.cursor
      const selected = range()
      if (direction === "up" || direction === "down") return vertical(direction === "up" ? -count : count, select, wrap)
      state.goal = undefined
      if (!select && selected && (direction === "left" || direction === "right")) return move(direction === "left" ? selected.start : selected.end, false)
      if (direction === "left") return move(at.col > 0 ? { row: at.row, col: at.col - (isLow(line(at.row), at.col - 1) ? 2 : 1) } : { row: at.row - 1, col: at.row > 0 ? line(at.row - 1).length : 0 }, select)
      if (direction === "right") return move(at.col < line(at.row).length ? { row: at.row, col: at.col + (isHigh(line(at.row), at.col) ? 2 : 1) }
        : at.row + 1 < state.lines.length ? { row: at.row + 1, col: 0 } : at, select)
      // Home goes to the line's first non-blank, and from there to its start.
      if (direction === "home") {
        const lead = /^\s*/.exec(line(at.row))[0].length
        return move({ row: at.row, col: at.col === lead ? 0 : lead }, select)
      }
      if (direction === "end") return move({ row: at.row, col: line(at.row).length }, select)
      if (direction === "top") return move({ row: 0, col: 0 }, select)
      if (direction === "bottom") return move({ row: state.lines.length - 1, col: line(state.lines.length - 1).length }, select)
      if (direction === "wordLeft") return move(at.col === 0 ? { row: at.row - 1, col: at.row > 0 ? line(at.row - 1).length : 0 } : { row: at.row, col: wordStart(line(at.row), at.col) }, select)
      if (direction === "wordRight") return move(at.col === line(at.row).length ? { row: at.row + 1, col: 0 } : { row: at.row, col: wordEnd(line(at.row), at.col) }, select)
    },
    // Typed text: a run of it on one line undoes as one step.
    type: (typed) => replace(typed, "type"),
    // Pasted or replaced text: a step of its own.
    insert: (inserted) => replace(inserted.replace(/\r\n?/g, "\n"), undefined),
    // Enter keeps the line's indentation, adds a level after an opening bracket or a colon, and
    // splits a bracket pair onto three lines.
    newline() {
      const at = range()?.start ?? state.cursor
      const head = line(at.row).slice(0, at.col)
      const lead = /^[\t ]*/.exec(head)[0]
      const last = head.trimEnd().at(-1)
      const deeper = Object.hasOwn(PAIRS, last) || last === ":" ? unit : ""
      const closing = Object.hasOwn(PAIRS, last) && line(range()?.end.row ?? at.row)[range()?.end.col ?? at.col] === PAIRS[last]
      replace(`\n${lead}${deeper}${closing ? `\n${lead}` : ""}`, undefined, (start) => ({ row: start.row + 1, col: lead.length + deeper.length }))
    },
    // Backspace in a line's indentation removes back to the indentation level before.
    backspace() {
      if (range()) return replace("", undefined)
      const at = state.cursor
      if (at.col === 0) {
        if (at.row === 0) return
        return edit(at.row - 1, at.row, [line(at.row - 1) + line(at.row)], { row: at.row - 1, col: line(at.row - 1).length }, "delete")
      }
      const head = line(at.row).slice(0, at.col)
      const width = unit === "\t" ? 1 : unit.length
      const back = /^ +$/.test(head) && unit !== "\t" ? (head.length % width || width) : isLow(head, at.col - 1) ? 2 : 1
      edit(at.row, at.row, [line(at.row).slice(0, at.col - back) + line(at.row).slice(at.col)], { row: at.row, col: at.col - back }, "delete")
    },
    deleteForward() {
      if (range()) return replace("", undefined)
      const at = state.cursor
      if (at.col === line(at.row).length) {
        if (at.row + 1 >= state.lines.length) return
        return edit(at.row, at.row + 1, [line(at.row) + line(at.row + 1)], at, "forward")
      }
      edit(at.row, at.row, [line(at.row).slice(0, at.col) + line(at.row).slice(at.col + (isHigh(line(at.row), at.col) ? 2 : 1))], at, "forward")
    },
    // Tab: across several selected lines it indents each (blank lines stay blank); else it types a level.
    indent() {
      const span = rows()
      if (!span.whole) return replace(unit, undefined)
      relines(span, (text) => text ? unit + text : text)
    },
    // Shift+Tab takes one level of indentation off the cursor's line or each selected line.
    outdent() {
      const span = rows()
      const width = unit === "\t" ? tab : unit.length
      relines(span, (text) => text.startsWith("\t") ? text.slice(1) : text.slice(Math.min(width, /^ */.exec(text)[0].length)))
    },
    undo() {
      const entry = state.done.pop()
      if (!entry) return false
      splice(entry.first, entry.inserted.length, entry.removed)
      state.cursor = clamp(entry.before.cursor)
      state.anchor = entry.before.anchor
      state.goal = undefined
      state.stamp = entry.stampBefore
      state.undone.push(entry)
      return true
    },
    redo() {
      const entry = state.undone.pop()
      if (!entry) return false
      splice(entry.first, entry.removed.length, entry.inserted)
      state.cursor = clamp(entry.after.cursor)
      state.anchor = undefined
      state.goal = undefined
      state.stamp = entry.stampAfter
      state.done.push(entry)
      return true
    },
    // The whole text replaced, as one step of undo (Revert); the cursor stays on its line, at its start.
    setText(next) {
      const row = state.cursor.row
      edit(0, state.lines.length - 1, next.split(/\r?\n/), { row: 0, col: 0 }, undefined)
      state.cursor = clamp({ row, col: 0 })
    },
    // Every match of `query`, in order: case-insensitive unless it has a capital letter.
    find(query) {
      const key = `${state.version}\u0000${query}`
      if (state.found.key === key) return state.found.matches
      // Matched on the line as written: lower-casing can change a line's length (İ), which would move the columns.
      const pattern = new RegExp(escapeRegExp(query), query !== query.toLowerCase() ? "gu" : "giu")
      const matches = []
      for (let row = 0; query && row < state.lines.length && matches.length < MATCH_LIMIT; row++) {
        pattern.lastIndex = 0
        for (let found = pattern.exec(state.lines[row]); found && matches.length < MATCH_LIMIT; found = pattern.exec(state.lines[row])) matches.push({ row, col: found.index, end: found.index + found[0].length })
      }
      state.found = { key, matches }
      return matches
    },
    // Selects the match after the selection (or the cursor), or before it, going round the ends;
    // `from` (a position) and `inclusive` choose where to start instead, as a search being typed does.
    // Returns { index, count }, index -1 when nothing matches.
    findNext(query, { backward = false, from, inclusive = false } = {}) {
      const matches = buffer.find(query)
      if (!matches.length) return { index: -1, count: 0 }
      const origin = from ?? range()?.start ?? state.cursor
      const after = (match) => inclusive ? !before(match, origin) : before(origin, match)
      const index = backward ? matches.findLastIndex((match) => before(match, origin)) : matches.findIndex(after)
      const chosen = index >= 0 ? index : backward ? matches.length - 1 : 0
      state.anchor = { row: matches[chosen].row, col: matches[chosen].col }
      state.cursor = { row: matches[chosen].row, col: matches[chosen].end }
      state.goal = undefined
      return { index: chosen, count: matches.length }
    },
    // The selected match becomes `replacement` (a step of its own), then the next match is selected.
    replaceNext(query, replacement) {
      const selected = range()
      const current = selected && buffer.find(query).find((match) => match.row === selected.start.row && match.col === selected.start.col && match.end === selected.end.col && selected.end.row === match.row)
      if (current) replace(replacement, undefined)
      return { replaced: Boolean(current), ...buffer.findNext(query, { from: state.cursor, inclusive: true }) }
    },
    // Every match replaced, as one step of undo; returns how many.
    replaceAll(query, replacement) {
      const matches = buffer.find(query)
      if (!matches.length) return 0
      const first = matches[0].row
      const last = matches.at(-1).row
      const byRow = matches.reduce((map, match) => map.set(match.row, [...map.get(match.row) ?? [], match]), new Map())
      const next = state.lines.slice(first, last + 1).map((text, index) => (byRow.get(first + index) ?? []).reduceRight((out, match) => out.slice(0, match.col) + replacement + out.slice(match.end), text))
      edit(first, last, next, state.cursor, undefined)
      state.cursor = clamp(state.cursor)
      return matches.length
    },
  }
  return buffer
}

/**
 * The display rows from `top` ({ row, part }: a line and which of its wrapped rows) that fill
 * `height`, as { row, part, start, end, last }: the line's slice [start, end) on that row, `last`
 * when it ends the line. Unwrapped, each line is one row. Only these lines are measured.
 */
export function viewRows(lines, top, height, width, { wrap = false, tab = 4 } = {}) {
  const rows = []
  for (let row = Math.max(0, top.row); row < lines.length && rows.length < height; row++) {
    const starts = wrap ? wrapStarts(lines[row], width, tab) : [0]
    for (let part = row === top.row ? Math.min(top.part, starts.length - 1) : 0; part < starts.length && rows.length < height; part++)
      rows.push({ row, part, start: starts[part], end: part + 1 < starts.length ? starts[part + 1] : lines[row].length, last: part === starts.length - 1 })
  }
  return rows
}

// The top row that keeps `cursor` on screen, moving as little as it can from `top`.
export function followCursor(lines, top, cursor, height, width, { wrap = false, tab = 4 } = {}) {
  if (!wrap) return { row: cursor.row < top.row ? cursor.row : cursor.row >= top.row + height ? cursor.row - height + 1 : top.row, part: 0 }
  const part = partOf(wrapStarts(lines[cursor.row] ?? "", width, tab), cursor.col)
  if (cursor.row < top.row || (cursor.row === top.row && part < top.part)) return { row: cursor.row, part }
  // Back from the cursor's row by the rows the screen holds: meeting `top` on the way, it shows.
  const reach = { row: cursor.row, part }
  for (let left = height - 1; left > 0; left--) {
    if (reach.row === top.row && reach.part === top.part) return top
    const step = visualStep(lines, reach, -1, width, tab)
    if (step.row < 0) break
    Object.assign(reach, step)
  }
  return reach.row > top.row || (reach.row === top.row && reach.part > top.part) ? reach : top
}

// `top` moved by `delta` display rows (the wheel), no further than the last line at the top of the screen.
export function scrollRows(lines, top, delta, height, width, { wrap = false, tab = 4 } = {}) {
  if (!wrap) return { row: Math.max(0, Math.min(Math.max(0, lines.length - height), top.row + delta)), part: 0 }
  const reach = { ...top }
  for (let left = Math.abs(delta); left > 0; left--) {
    const step = visualStep(lines, reach, Math.sign(delta), width, tab)
    if (step.row < 0 || step.row >= lines.length) break
    Object.assign(reach, step)
  }
  return reach
}

// The column a window `left` cells in should start at to show cell `x` in `width` cells.
export function followColumn(left, x, width) {
  if (x < left) return Math.max(0, x - Math.floor(width / 4))
  if (x >= left + width) return x - width + 1 + Math.floor(width / 4)
  return left
}

// One display row up or down from { row, part }; row -1 or past the end when there is none.
function visualStep(lines, at, delta, width, tab) {
  if (delta > 0) {
    const starts = wrapStarts(lines[at.row] ?? "", width, tab)
    return at.part + 1 < starts.length ? { row: at.row, part: at.part + 1 } : { row: at.row + 1, part: 0 }
  }
  if (at.part > 0) return { row: at.row, part: at.part - 1 }
  if (at.row === 0) return { row: -1, part: 0 }
  return { row: at.row - 1, part: wrapStarts(lines[at.row - 1] ?? "", width, tab).length - 1 }
}

// Where a line's wrapped rows start, `width` cells each: after the last space that fits when there
// is one, inside a word too long for a row, never inside a character.
export function wrapStarts(line, width, tab = 4) {
  const starts = [0]
  const row = { cells: 0, space: -1, spaceCells: 0 }
  for (let at = 0; at < line.length;) {
    const code = line.codePointAt(at)
    const size = charCells(code, row.cells, tab)
    const start = starts.at(-1)
    if (row.cells + size > width && at > start) {
      const from = row.space > start ? row.space : at
      starts.push(from)
      row.cells = from === at ? 0 : row.cells - row.spaceCells
      row.space = -1
      continue
    }
    row.cells += size
    at += code > 0xffff ? 2 : 1
    if (code === 32) Object.assign(row, { space: at, spaceCells: row.cells })
  }
  return starts
}

// Which wrapped row (of `starts`) a column is on.
export function partOf(starts, col) {
  return Math.max(0, starts.findLastIndex((start) => start <= col))
}

// The cells from column `from` to `col` of a line.
export function cellsBefore(line, col, tab = 4, from = 0) {
  let cells = 0
  for (let at = from; at < col && at < line.length;) {
    const code = line.codePointAt(at)
    cells += charCells(code, cells, tab)
    at += code > 0xffff ? 2 : 1
  }
  return cells
}

// The column `cells` in from `from`, within [from, to]; on a row that wraps on, never past its last
// character, so the cursor stays on that row.
export function colAt(line, cells, tab = 4, from = 0, to = line.length, wraps = false) {
  let used = 0
  for (let at = from; at < to;) {
    const code = line.codePointAt(at)
    const size = charCells(code, used, tab)
    if (used + size > cells) return at
    used += size
    const next = at + (code > 0xffff ? 2 : 1)
    if (wraps && next >= to) return at
    at = next
  }
  return to
}

export function charCells(code, cells, tab) {
  if (code === 9) return tab - (cells % tab)
  if (code >= 0x20 && code < 0x7f) return 1
  return cellWidth(String.fromCodePoint(code))
}

function wordStart(text, col) {
  const before = text.slice(0, col)
  const spaced = before.trimEnd()
  const word = /[\p{L}\p{N}_$]+$|[^\p{L}\p{N}_$\s]+$/u.exec(spaced)
  return word ? spaced.length - word[0].length : 0
}

function wordEnd(text, col) {
  const after = text.slice(col)
  const lead = /^\s*/.exec(after)[0].length
  const word = /^[\p{L}\p{N}_$]+|^[^\p{L}\p{N}_$\s]+/u.exec(after.slice(lead))
  return col + lead + (word ? word[0].length : 0)
}

const isHigh = (text, at) => /[\uD800-\uDBFF]/.test(text[at] ?? "") && /[\uDC00-\uDFFF]/.test(text[at + 1] ?? "")
const isLow = (text, at) => at > 0 && /[\uDC00-\uDFFF]/.test(text[at] ?? "") && /[\uD800-\uDBFF]/.test(text[at - 1] ?? "")
const same = (a, b) => a.row === b.row && a.col === b.col
const before = (a, b) => a.row < b.row || (a.row === b.row && a.col < b.col)

function sameLines(a, b) {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false
  return true
}
