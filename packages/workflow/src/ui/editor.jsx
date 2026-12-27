/** @jsxImportSource @opentui/solid */
import { Index, For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { cellWidth, truncateCells, stripControl } from "./cells.js"
import { mix, ground } from "./paint.js"
import { createBuffer, viewRows, followCursor, scrollRows, followColumn, cellsBefore, colAt, charCells } from "./editor-model.js"
import { languageOf, tokenizeLine } from "./syntax.js"
import { fileKind, indentUnit, withLineEnding, revertOf } from "./files-model.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"
import { fencedLines, markdownLine } from "./markdown-view.js"

// The Files panel's editor: the file's lines with their numbers in a gutter, colored by language
// (./syntax.js) in the theme's syntax colors, the cursor's line lit, soft wrap on Alt+Z, search and
// replace (Ctrl+F), go to line, undo and redo, selection with Shift and the arrows, indent and outdent,
// save and revert. Only the rows on screen are laid out and colored (./editor-model.js), so a long file
// scrolls as quickly as a short one. Saving goes through `store`: this machine's files, or the
// server's (./files-remote.js), alike. It takes the keys only while `active`, and pastes the same way.
const TAB = 4
const SYNTAX = { keyword: "syntaxKeyword", string: "syntaxString", number: "syntaxNumber", comment: "syntaxComment", function: "syntaxFunction", type: "syntaxType",
  constant: "syntaxNumber", operator: "syntaxOperator", punctuation: "syntaxPunctuation", property: "syntaxVariable", variable: "syntaxVariable", tag: "syntaxKeyword",
  attribute: "syntaxFunction", heading: "markdownHeading", emphasis: "markdownEmph", strong: "markdownStrong", code: "markdownCode", link: "markdownLink", quote: "markdownBlockQuote" }
const BOLD = new Set(["heading", "strong"])
const ITALIC = new Set(["comment", "emphasis"])

export function Editor(props) {
  const theme = props.theme
  const glyphs = props.glyphs
  const indent = indentUnit(props.file.text)
  // What the editor holds for this file is kept in the panel's memory, so the panel drawn again
  // (hidden and shown, or redrawn by the runtime) finds its text, undo, cursor and view as they were.
  // A read-only file's "expected" text is the runtime's copy, which Revert reads again.
  const kept = props.memory.editor?.file === props.file ? props.memory.editor : {
    file: props.file, buffer: createBuffer(props.file.text, { indent, tab: TAB }), syntax: { states: [""], valid: 1, known: 1 },
    state: { expected: props.file.readOnly ? props.file.text : props.file.expected, harnessConfirmed: false, endingsConfirmed: false, overwrite: false, saving: false, noted: false },
    // A file opened at a line (one a review names) starts there, the line a few rows down.
    view: { top: { row: Math.max(0, (props.file.line ?? 1) - 4), part: 0 }, left: 0, find: undefined, isNew: props.file.isNew === true },
  }
  props.memory.editor = kept
  // Edits left unsaved when the UI last went away (./unsaved-edits.js) come back as one edit: Ctrl+Z shows the file as saved.
  const recovered = props.memory.recovered
  if (recovered?.path === props.file.path && !props.file.readOnly && !props.file.image) {
    props.memory.recovered = undefined
    if (recovered.text !== kept.buffer.text()) {
      kept.buffer.setText(recovered.text)
      props.notify("Files", `Restored your unsaved edits to ${props.file.path} from the last run. Ctrl+S saves them; Ctrl+Z shows the file as saved`, "warning")
    }
  }
  if (props.file.line && kept.view.cursorPlaced !== true) {
    kept.buffer.setCursor({ row: Math.min(props.file.line, kept.buffer.lines.length) - 1, col: 0 })
    kept.view.cursorPlaced = true
  }
  const buffer = kept.buffer
  const state = kept.state
  const language = languageOf(props.file.path.split("/").at(-1))
  const [revision, setRevision] = createSignal(0)
  const [top, setTop] = createSignal(kept.view.top)
  const [left, setLeft] = createSignal(kept.view.left)
  const [wrap, setWrap] = createSignal(props.rt.prefs.get("nurel.files.wrap", false) === true)
  // The search bar: what is sought and what replaces it, the field typed into, where the search
  // started (a search being typed finds from there), and the match selected of how many.
  const [find, setFind] = createSignal(kept.view.find)
  const [isNew, setIsNew] = createSignal(kept.view.isNew)
  const [failure, setFailure] = createSignal("")
  createEffect(() => Object.assign(kept.view, { top: top(), left: left(), find: find(), isNew: isNew() }))
  const view = { box: undefined }
  const notify = (message, variant = "info") => props.notify("Files", message, variant)
  // Each line's syntax state at its start, worked out as far as a drawn row needs; after an edit,
  // from the edited line on, until a line starts as it did before (the rest is then as it was).
  const syntax = kept.syntax
  buffer.onSplice = (first, count, inserted) => {
    if (count > 1000 || inserted > 1000) return Object.assign(syntax, { states: [""], valid: 1, known: 1 })
    syntax.states.splice(first + 1, count, ...Array(inserted))
    syntax.known = syntax.known > first + 1 ? Math.max(first + 1, syntax.known - count + inserted) : syntax.known
    syntax.valid = Math.min(syntax.valid, first + 1)
  }
  const stateAt = (row) => {
    while (syntax.valid <= row) {
      const next = tokenizeLine(buffer.lines[syntax.valid - 1], language, syntax.states[syntax.valid - 1]).state
      if (syntax.valid < syntax.known && syntax.states[syntax.valid] === next) {
        syntax.valid = syntax.known
        continue
      }
      syntax.states[syntax.valid] = next
      syntax.valid++
      syntax.known = Math.max(syntax.known, syntax.valid)
    }
    return syntax.states[row]
  }
  const changed = () => setRevision((value) => value + 1)
  // A Markdown file reads rendered with Alt+P (./markdown-view.js), line for line; it is edited
  // again once that is turned off.
  const markdown = /\.(?:md|mdx|markdown)$/i.test(props.file.path)
  const [rendered, setRendered] = createSignal(false)
  const fences = createMemo(() => { revision(); return markdown ? fencedLines(buffer.lines) : [] })
  const dirty = createMemo(() => { revision(); return buffer.dirty() })
  const cursor = createMemo(() => { revision(); return buffer.cursor })
  const lineCount = createMemo(() => { revision(); return buffer.lines.length })
  onMount(() => { props.panel.closeEditor = close })
  onCleanup(() => { props.panel.closeEditor = undefined })

  const height = () => Math.max(3, props.height() - (props.full() ? 3 : 1) - (props.file.readOnly ? 1 : 0) - (props.waiting() ? 1 : 0) - (find() ? 1 : 0) - 1 - (props.note() ? 1 : 0) - 1)
  const digits = () => Math.max(3, String(lineCount()).length)
  const codeWidth = () => Math.max(4, props.width() - 2 - digits() - 3)
  const options = () => ({ wrap: wrap(), tab: TAB })
  // Keeps the cursor on screen: the rows scroll to it, and unwrapped the columns do too.
  const follow = () => {
    setTop((value) => followCursor(buffer.lines, value, buffer.cursor, height(), codeWidth(), options()))
    if (!wrap()) setLeft((value) => followColumn(value, cellsBefore(buffer.lines[buffer.cursor.row], buffer.cursor.col, TAB), codeWidth()))
  }
  createEffect(() => {
    height()
    codeWidth()
    wrap()
    untrack(() => { if (!wrap()) setLeft(0); follow() })
  })

  const save = () => {
    if (props.file.readOnly) return notify(`Read-only: ${props.file.reason}`, "warning")
    if (state.saving) return
    if (!dirty() && !isNew()) return notify("No changes to save")
    if (props.file.harness && !state.harnessConfirmed) return props.ask({ title: "Save inside .nurel?",
      message: `${props.file.path} is in a NurelCode harness folder. The harness, its agents and the coders' worktrees keep their state there, and a change can disturb a running team. Save anyway?`,
      onConfirm: () => { state.harnessConfirmed = true; setTimeout(save, 0) } })
    if (props.file.mixed && !state.endingsConfirmed) return props.ask({ title: "Save with one kind of line ending?",
      message: `${props.file.path} mixes CRLF and LF line endings. The editor saves every line with ${ending()}, the ending most of its lines use, so the other lines change too. Save anyway?`,
      onConfirm: () => { state.endingsConfirmed = true; setTimeout(save, 0) } })
    const mark = buffer.mark()
    const written = withLineEnding(buffer.text(), props.file.eol)
    const overwrite = state.overwrite
    state.saving = true
    state.overwrite = false
    props.store.save(props.file.path, written, { expected: state.expected, allowHarness: state.harnessConfirmed, overwrite }).then(() => {
      state.expected = written
      buffer.markSaved(mark)
      // A save can finish after the panel was drawn again; its memory hears of it too.
      kept.view.isNew = false
      setIsNew(false)
      changed()
      notify(`Saved ${props.file.path}${props.store.remote ? " on the server" : ""}`, "success")
      props.onSaved()
    }, (error) => {
      notify(error.message, "error")
      // The edits stay open: the user may keep them by saving over what changed on disk.
      if (error.code === "ECHANGED") props.ask({ title: `${props.file.path} changed on disk`,
        message: "Since you opened it, the file on disk was changed or removed. Save your version over it? What changed on disk is lost; Cancel keeps your edits open without saving.",
        onConfirm: () => { state.overwrite = true; setTimeout(save, 0) } })
    }).finally(() => { state.saving = false })
  }
  // Revert loads the file as it is now (on disk through the path guard, on the server, or the
  // runtime's copy of a read-only file) in place of the edits. It is one more edit, so Ctrl+Z brings
  // the edits back; nothing is written until Ctrl+S.
  const revert = () => {
    if (state.saving) return
    const reading = props.file.readOnly ? props.read(props.file.path) : props.store.read(props.file.path)
    void reading.then((disk) => {
      const plan = revertOf({ dirty: dirty(), disk, expected: state.expected })
      if (plan.nothing) return notify(`${props.file.path} has no unsaved edits to revert`)
      buffer.setText(plan.text)
      buffer.markSaved()
      state.expected = plan.expected
      setIsNew(plan.gone && !props.file.readOnly)
      changed()
      follow()
      const where = props.store.remote && !props.file.readOnly ? "on the server" : "on disk"
      notify(plan.gone ? `${props.file.path} is not ${where}; the editor is empty and Ctrl+S creates it` : plan.changedOnDisk
        ? `Loaded ${props.file.path} as it is ${where} now; it changed since you opened it. Ctrl+Z brings your text back`
        : `Reverted ${props.file.path} to the file ${where}. Ctrl+Z brings your edits back`, plan.changedOnDisk ? "warning" : "success")
    }, (error) => notify(`${props.file.path}: ${error.message}`, "error"))
  }
  const ending = () => props.file.eol === "\r\n" ? "CRLF" : "LF"
  const close = () => {
    if (!dirty()) return props.onClose(!isNew())
    props.ask({ title: `Discard changes to ${props.file.path}?`, message: "Your edits since the last save are lost. Cancel keeps editing; Ctrl+S saves.", onConfirm: () => props.onClose(false) })
  }
  // The line lands a third of the way down the screen.
  const goToLine = () => props.prompt({ title: "Go to line", placeholder: `1 to ${lineCount()}` }, (typed) => {
    props.rt.dialog.close()
    const line = Number.parseInt(typed.trim(), 10)
    if (!Number.isInteger(line) || line < 1) return notify("Type a line number", "warning")
    const row = Math.min(line, buffer.lines.length) - 1
    buffer.setCursor({ row, col: 0 })
    setTop({ row: Math.max(0, row - Math.floor(height() / 3)), part: 0 })
    changed()
    follow()
  })
  const toggleWrap = () => {
    setWrap((value) => !value)
    props.rt.prefs.set("nurel.files.wrap", wrap())
  }
  // A search being typed selects the first match from where it started; Enter and the arrows step.
  const seek = (next, step = {}) => {
    const result = buffer.findNext(next.query, step)
    setFind({ ...next, index: result.index, count: result.count })
    if (result.index < 0 && step.inclusive) buffer.setCursor(next.origin)
    changed()
    follow()
  }
  const openFind = () => {
    const selected = buffer.selection() && !buffer.selectedText().includes("\n") ? buffer.selectedText() : ""
    const query = selected || find()?.query || ""
    const origin = buffer.selection()?.start ?? buffer.cursor
    if (query) return seek({ query, replacement: find()?.replacement ?? "", field: "find", origin }, { from: origin, inclusive: true })
    setFind({ query, replacement: find()?.replacement ?? "", field: "find", origin, index: -1, count: 0 })
  }
  const findKey = (event) => {
    const bar = find()
    const field = bar.field
    const text = bar[field === "find" ? "query" : "replacement"]
    const typed = (next) => {
      const fields = { ...bar, [field === "find" ? "query" : "replacement"]: next }
      if (field === "find") return seek(fields, { from: bar.origin, inclusive: true })
      setFind(fields)
    }
    if (event.name === "escape") return setFind(undefined)
    if (event.name === "tab" && !event.ctrl) return setFind({ ...bar, field: field === "find" ? "replace" : "find" })
    if (event.name === "return" && field === "replace" && !props.file.readOnly) {
      const result = buffer.replaceNext(bar.query, bar.replacement)
      setFind({ ...bar, index: result.index, count: result.count })
      changed()
      return follow()
    }
    if (event.ctrl && event.name === "a" && field === "replace" && !props.file.readOnly) {
      const count = buffer.replaceAll(bar.query, bar.replacement)
      notify(count ? `Replaced ${count} match${count === 1 ? "" : "es"}; Ctrl+Z undoes them all` : `No match for ${bar.query}`, count ? "success" : "warning")
      setFind({ ...bar, index: -1, count: 0 })
      changed()
      return follow()
    }
    const backward = event.shift || event.name === "up" || (event.ctrl && event.name === "p")
    if (event.name === "return" || event.name === "up" || event.name === "down" || event.name === "f3" || (event.ctrl && (event.name === "n" || event.name === "p")))
      return bar.query ? seek(bar, { backward }) : undefined
    if (event.name === "backspace") return typed(text.slice(0, -1))
    if (event.ctrl || event.meta) return false
    if (event.name === "space") return typed(`${text} `)
    if (event.sequence && event.sequence.charCodeAt(0) >= 32 && event.sequence.charCodeAt(0) !== 127) return typed(text + event.sequence)
    return false
  }
  // Like the tree, the editor takes every key before the runtime's commands while the panel is
  // focused, so the chat never sees them. A key something took already is not typing: a keymap
  // runtime acts on its leader's chord (Ctrl+X F, which moves the keys here) before this listener
  // hears the F. Esc closes the search bar, then leaves the file open and steps out to the docked
  // panel or the chat, at once, so the keys after it in the same read go where it left them.
  const keys = (event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() > 0 || !props.active()) return
    event.preventDefault()
    event.stopPropagation()
    guarded(() => keyAction(event))
  }
  // A key or a paste the editor fails on is reported in the status line and leaves the text as it was:
  // an error thrown out of a key listener would stop the runtime's handling of that key midway.
  const guarded = (action) => {
    const failed = buffer.attempt(action)
    setFailure(failed ? `That key failed (${failed.message}); the text is as it was` : "")
    if (failed) changed()
  }
  const keyAction = (event) => {
    if (props.panelKey(event)) return
    const later = (action) => setTimeout(action, 0)
    if (find() && findKey(event) !== false) return
    if (event.ctrl && event.name === "s") return later(save)
    if (event.ctrl && event.name === "r") return later(revert)
    if (event.ctrl && event.name === "g") return later(goToLine)
    if (event.ctrl && event.name === "w") return later(close)
    if (event.ctrl && event.name === "f") return openFind()
    if (event.name === "f3" && find()?.query) return seek(find(), { backward: event.shift })
    if (event.meta && event.name === "z") return toggleWrap()
    if (markdown && event.meta && event.name === "p") return setRendered((value) => !value)
    if (event.name === "escape") return props.onEscape()
    if (moveKey(event)) {
      changed()
      return follow()
    }
    if (rendered()) return
    if (props.file.readOnly) {
      if (!state.noted) notify(`Read-only: ${props.file.reason}`, "warning")
      state.noted = true
      return
    }
    const acted = editKey(event)
    if (!acted) return
    changed()
    follow()
  }
  const moveKey = (event) => {
    const select = event.shift
    const word = event.ctrl || event.meta || event.option
    const page = Math.max(1, height() - 1)
    const wrapping = wrap() ? { width: codeWidth() } : undefined
    if (event.ctrl && event.name === "a") return buffer.selectAll() ?? true
    if (event.name === "pageup" || event.name === "pagedown") {
      const delta = event.name === "pageup" ? -page : page
      setTop((value) => scrollRows(buffer.lines, value, delta, height(), codeWidth(), options()))
      return buffer.move(delta < 0 ? "up" : "down", { select, count: page, wrap: wrapping }) ?? true
    }
    if (event.name === "home" || event.name === "end") return buffer.move(event.ctrl ? (event.name === "home" ? "top" : "bottom") : event.name, { select }) ?? true
    if (event.name === "up" || event.name === "down") return buffer.move(event.name, { select, wrap: wrapping }) ?? true
    if (event.name === "left" || event.name === "right") return buffer.move(word ? (event.name === "left" ? "wordLeft" : "wordRight") : event.name, { select }) ?? true
    // Alt+B and Alt+F, as terminals send Alt with the arrows.
    if (event.meta && (event.name === "b" || event.name === "f")) return buffer.move(event.name === "b" ? "wordLeft" : "wordRight", { select }) ?? true
    return false
  }
  const editKey = (event) => {
    if (event.ctrl && (event.name === "z" && !event.shift)) return buffer.undo() || notify("Nothing to undo") || true
    if (event.ctrl && (event.name === "y" || (event.name === "z" && event.shift))) return buffer.redo() || notify("Nothing to redo") || true
    if (event.name === "tab" && !event.ctrl && !event.meta) return (event.shift ? buffer.outdent() : buffer.indent()) ?? true
    if (event.name === "return" || event.name === "enter") return buffer.newline() ?? true
    if (event.name === "backspace") return buffer.backspace() ?? true
    if (event.name === "delete") return buffer.deleteForward() ?? true
    if (event.ctrl || event.meta || event.super) return false
    if (event.name === "space") return buffer.type(" ") ?? true
    if (event.sequence && event.sequence.charCodeAt(0) >= 32 && event.sequence.charCodeAt(0) !== 127) return buffer.type(stripControl(event.sequence)) ?? true
    return false
  }
  // A paste goes into the text (or the search bar) only while the editor is shown and holds the keys.
  const paste = (event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() > 0 || !props.active()) return
    event.preventDefault()
    event.stopPropagation()
    guarded(() => pasteAction(new TextDecoder().decode(event.bytes).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")))
  }
  const pasteAction = (text) => {
    if (!text) return
    const bar = find()
    if (bar) {
      const field = bar.field === "find" ? "query" : "replacement"
      const next = { ...bar, [field]: bar[field] + text.replace(/\n/g, " ") }
      return bar.field === "find" ? seek(next, { from: bar.origin, inclusive: true }) : setFind(next)
    }
    if (props.file.readOnly) return notify(`Read-only: ${props.file.reason}`, "warning")
    // The rendered Markdown shows no cursor to paste at: the text it holds stays as it is.
    if (rendered()) return notify(`Showing the preview: ${props.localKey("M-p")} edits the text, then paste`, "warning")
    buffer.insert(text)
    changed()
    follow()
  }
  onCleanup(props.rt.input.prepend({ key: keys, paste }))

  // The wheel scrolls the rows; a click puts the cursor where it lands.
  const wheel = (event) => {
    const direction = event.scroll?.direction
    if (direction !== "up" && direction !== "down") return
    event.stopPropagation?.()
    setTop((value) => scrollRows(buffer.lines, value, direction === "up" ? -3 : 3, height(), codeWidth(), options()))
  }
  const place = (event) => {
    const box = view.box
    const row = rows()[event.y - (box?.y ?? 0)]
    if (!box || !row) return
    // The rows start after the box's padding and the gutter.
    const x = Math.max(0, event.x - box.x - 1 - digits() - 3) + (wrap() ? 0 : left())
    buffer.setCursor({ row: row.row, col: colAt(buffer.lines[row.row], x, TAB, row.start, row.end, !row.last) })
    changed()
  }

  // The rows on screen, each its line number (on its first row), whether the cursor is on its line,
  // and its text as runs of one look: syntax color, selection, search matches and the cursor.
  const rows = createMemo(() => {
    revision()
    return viewRows(buffer.lines, top(), height(), codeWidth(), options())
  })
  const looks = createMemo(() => {
    const colors = theme()
    const base = ground(colors)
    const syntaxColor = (kind) => colors[SYNTAX[kind]] ?? colors.text
    return { colors, base, line: mix(base, colors.text, 0.07), selection: mix(base, colors.primary, 0.4), match: mix(base, colors.warning, 0.35), current: mix(base, colors.warning, 0.7), syntaxColor, cache: new Map() }
  })
  const painted = createMemo(() => {
    revision()
    const look = looks()
    const at = buffer.cursor
    const selected = buffer.selection()
    const bar = find()
    const matches = bar?.query ? buffer.find(bar.query) : []
    const chosen = bar && bar.index >= 0 ? matches[bar.index] : undefined
    const shown = rows()
    const firstRow = shown[0]?.row ?? 0
    const lastRow = shown.at(-1)?.row ?? 0
    // The matches on screen, found by binary search in the ordered list.
    const from = lowerBound(matches, firstRow)
    const visible = matches.slice(from, lowerBound(matches, lastRow + 1))
    const showCursor = props.active()
    return shown.map((view) => {
      const text = buffer.lines[view.row]
      const tokens = language ? tokenizeLine(text, language, stateAt(view.row)).tokens : []
      const selection = selected && view.row >= selected.start.row && view.row <= selected.end.row
        ? [view.row === selected.start.row ? selected.start.col : 0, view.row === selected.end.row ? selected.end.col : Infinity] : undefined
      const marks = { selection, matches: visible.filter((match) => match.row === view.row), chosen, cursor: showCursor && view.row === at.row && at.col >= view.start && (at.col < view.end || (view.last && at.col === view.end)) ? at.col : undefined }
      return { view, number: view.part === 0 ? String(view.row + 1) : "", current: view.row === at.row,
        runs: rendered() ? previewRow(text, view, fences()[view.row], codeWidth(), look) : paintRow(text, view, tokens, marks, wrap() ? 0 : left(), codeWidth(), look) }
    })
  })
  const label = () => rendered() ? "preview" : props.file.readOnly ? "view" : isNew() ? "new file" : "edit"
  const escapeLabel = () => props.full() ? "dock" : "chat"
  const separator = () => glyphs().ascii ? "|" : glyphs().border.v
  const findLine = () => {
    const bar = find()
    const caret = plain(glyphs(), "▏")
    const count = !bar.query ? "" : bar.count ? `${bar.index + 1}/${bar.count}` : "no match"
    return { find: `${bar.query}${bar.field === "find" ? caret : ""}`, replace: `${bar.replacement}${bar.field === "replace" ? caret : ""}`, count }
  }
  return <>
    <Show when={props.full()} fallback={<box flexDirection="row" flexShrink={0} paddingLeft={1} gap={1} height={1}>
      <box flexShrink={0} onMouseUp={props.rt.input.click(close)}><text selectable={false} wrapMode="none" fg={theme().primary}>{plain(glyphs(), "‹")}</text></box>
      <text selectable={false} wrapMode="none" fg={theme().text}>{props.fit(props.file.path, props.width() - 30)}</text>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{label()}</text>
      <Show when={dirty()}><text selectable={false} wrapMode="none" flexShrink={0} fg={theme().warning}>{plain(glyphs(), "● modified")}</text></Show>
    </box>}>
      <Header {...props} label={label()} title={props.file.path} width={props.width} extra={dirty() ? "● modified" : ""} back="esc dock" onBack={props.onEscape} />
    </Show>
    <Show when={props.file.readOnly}>
      <box paddingLeft={1} flexShrink={0}><text selectable={false} wrapMode="none" fg={theme().warning}>{props.fit(`Read-only: ${props.file.reason}`, props.width() - 2)}</text></box>
    </Show>
    <Waiting {...props} width={props.width} />
    <box ref={(element) => { view.box = element }} paddingLeft={1} height={height()} flexShrink={0} flexDirection="column" onMouseScroll={wheel} onMouseDown={place}>
      <Index each={painted()}>{(row) => <box flexDirection="row" height={1} flexShrink={0} backgroundColor={row().current ? looks().line : undefined}>
        <text selectable={false} wrapMode="none" flexShrink={0} fg={row().current ? theme().text : theme().textMuted}>{`${row().number.padStart(digits())} `}<span style={{ fg: theme().border }}>{separator()}</span>{" "}</text>
        <text wrapMode="none" flexGrow={1}><For each={row().runs}>{(run) => <span style={run.look}>{run.text}</span>}</For></text>
      </box>}</Index>
    </box>
    <Show when={find()}>
      <box paddingLeft={1} flexDirection="row" gap={1} flexShrink={0} height={1}>
        <text selectable={false} wrapMode="none" flexShrink={0} fg={find().field === "find" ? theme().primary : theme().textMuted}>find</text>
        <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().text}>{props.fit(findLine().find, Math.max(8, Math.floor(props.width() / 3)))}</text>
        <text selectable={false} wrapMode="none" flexShrink={0} fg={findLine().count === "no match" ? theme().warning : theme().textMuted}>{findLine().count}</text>
        <Show when={!props.file.readOnly}>
          <text selectable={false} wrapMode="none" flexShrink={0} fg={find().field === "replace" ? theme().primary : theme().textMuted}>replace</text>
          <text selectable={false} wrapMode="none" fg={theme().text}>{props.fit(findLine().replace, Math.max(8, Math.floor(props.width() / 4)))}</text>
        </Show>
      </box>
    </Show>
    <box paddingLeft={1} flexDirection="row" gap={2} flexShrink={0}>
      <text selectable={false} wrapMode="none" fg={theme().textMuted}>{plain(glyphs(), [`Ln ${cursor().row + 1}, Col ${cursor().col + 1}`, `${lineCount()} line${lineCount() === 1 ? "" : "s"}`,
        ...(props.width() >= 70 ? [fileKind(props.file.path.split("/").at(-1), "file")] : []),
        ...(props.full() ? [props.file.mixed ? `mixed endings, saved as ${ending()}` : ending(), indent === "\t" ? "tabs" : `${indent.length} spaces`] : [])].join(" · "))}</text>
      <box flexShrink={0} onMouseUp={props.rt.input.click(toggleWrap)}><text selectable={false} wrapMode="none" fg={wrap() ? theme().primary : theme().textMuted}>{wrap() ? "wrap" : "no wrap"}</text></box>
      <box flexGrow={1} />
      <text selectable={false} wrapMode="none" fg={failure() ? theme().error : dirty() ? theme().warning : theme().textMuted}>{failure() ? props.fit(failure(), Math.max(8, props.width() - 40)) : props.file.readOnly ? "read-only" : dirty() ? "unsaved changes" : isNew() ? "not created yet" : props.store.remote ? "saved on the server" : "saved"}</text>
    </box>
    <Note {...props} width={props.width} />
    <box paddingLeft={1} flexShrink={0}>
      <KeyHints theme={theme()} click={props.rt.input.click} width={props.width() - 2} keep={1} keys={find()
        ? [[plain(glyphs(), [props.localKey("⏎", "return"), props.localKey("↓", "down")].filter(Boolean).join(" ")), find().field === "replace" ? "replace" : "next"],
          [plain(glyphs(), [props.localKey("⇧⏎", "return"), props.localKey("↑", "up")].filter(Boolean).join(" ")), "previous"],
          ...(props.file.readOnly ? [] : [[props.localKey("tab"), find().field === "find" ? "replace…" : "find…"], [props.localKey("^a"), "replace all"]]),
          [props.localKey("^z"), "undo"], [props.localKey("esc", "escape"), "done"]]
        : props.file.readOnly
          ? [[plain(glyphs(), `${props.localKey("↑", "up")}${props.localKey("↓", "down")}`), "scroll"], ...(markdown ? [[props.localKey("M-p"), rendered() ? "source" : "preview", () => setRendered((value) => !value)]] : []), [props.localKey("^f"), "find", openFind], [props.localKey("^r"), "reload", revert],
            [props.localKey("esc", "escape"), escapeLabel(), props.onEscape], [props.localKey("^o"), props.full() ? "dock" : "full view", props.onEnlarge],
            [props.localKey("^g"), "go to line", goToLine], [props.localKey("M-z"), "wrap", toggleWrap], [props.localKey("^w"), "close", close]]
          : [[props.localKey("^s"), "save", save], ...(markdown ? [[props.localKey("M-p"), rendered() ? "edit" : "preview", () => setRendered((value) => !value)]] : []), [props.localKey("^f"), "find", openFind], [props.localKey("^z"), "undo"], [props.localKey("^y"), "redo"], [props.localKey("^r"), "revert", revert],
            [props.localKey("esc", "escape"), escapeLabel(), props.onEscape], [props.localKey("^o"), props.full() ? "dock" : "full view", props.onEnlarge], [props.localKey("^g"), "go to line", goToLine],
            [props.localKey("M-z"), "wrap", toggleWrap], [plain(glyphs(), [props.localKey("tab"), props.localKey("⇧tab", "tab")].filter(Boolean).join(" ")), "indent"], [props.localKey("^w"), "close", close]]} />
    </box>
  </>
}

// A Markdown line as it reads (./markdown-view.js), in the editor's looks for its syntax, cut to the
// row's width; a wrapped line shows on its first row.
function previewRow(text, view, fenced, width, look) {
  if (view.part > 0) return []
  return markdownLine(text, { fenced, width }).reduce((state, run) => {
    const shown = truncateCells(run.text.replaceAll("\t", "    "), Math.max(0, width - state.used), "…")
    if (shown) state.runs.push({ text: shown, look: { fg: run.kind ? look.syntaxColor(run.kind) : look.colors.text, bold: BOLD.has(run.kind), italic: ITALIC.has(run.kind) } })
    state.used += cellWidth(shown)
    return state
  }, { runs: [], used: 0 }).runs
}

// One row's text as runs of one look, from cell `left` for `width` cells: tabs drawn as spaces, a
// character cut by the left edge as a space, and a cell for the cursor past the line's end.
function paintRow(text, view, tokens, marks, left, width, look) {
  const runs = []
  const push = (shown, key, style) => {
    const last = runs.at(-1)
    if (last?.key === key) return void (last.text += shown)
    runs.push({ key, text: shown, look: style })
  }
  const styleOf = (kind, col) => {
    const selected = marks.selection && col >= marks.selection[0] && col < marks.selection[1]
    const match = marks.matches.find((item) => col >= item.col && col < item.end)
    const cursor = marks.cursor === col
    const key = `${kind}|${selected ? 1 : 0}|${match ? (match === marks.chosen ? 2 : 1) : 0}|${cursor ? 1 : 0}`
    const known = look.cache.get(key)
    if (known) return [key, known]
    const fg = look.syntaxColor(kind)
    const bg = cursor ? look.colors.primary : selected ? look.selection : match ? (match === marks.chosen ? look.current : look.match) : undefined
    const style = { fg: cursor ? look.base : fg, bg, bold: BOLD.has(kind) || undefined, italic: ITALIC.has(kind) || undefined }
    look.cache.set(key, style)
    return [key, style]
  }
  const end = { cells: 0 }
  for (let at = view.start, token = 0; at < view.end;) {
    const code = text.codePointAt(at)
    const size = charCells(code, end.cells, TAB)
    if (end.cells + size > left && end.cells < left + width) {
      while (token < tokens.length && tokens[token].end <= at) token++
      const [key, style] = styleOf(tokens[token]?.kind ?? "text", at)
      const cut = code === 9 || end.cells < left || end.cells + size > left + width || code < 0x20 || code === 0x7f
      push(cut ? " ".repeat(Math.min(end.cells + size, left + width) - Math.max(end.cells, left)) : String.fromCodePoint(code), key, style)
    }
    end.cells += size
    at += code > 0xffff ? 2 : 1
    if (end.cells >= left + width) break
  }
  // The cursor past the line's end, and a selection running on to the next line, take a cell.
  const tail = view.last && end.cells >= left && end.cells < left + width
  if (tail && marks.cursor === view.end) push(" ", ...styleOf("text", view.end))
  if (tail && marks.cursor !== view.end && marks.selection && marks.selection[1] > view.end) push(" ", ...styleOf("text", view.end))
  return runs
}

// The index of the first match on `row` or after it.
function lowerBound(matches, row) {
  const span = { low: 0, high: matches.length }
  while (span.low < span.high) {
    const middle = (span.low + span.high) >> 1
    const earlier = matches[middle].row < row
    span.low = earlier ? middle + 1 : span.low
    span.high = earlier ? span.high : middle
  }
  return span.low
}

// The panel's header when enlarged: the logo, what it shows, and the way back.
export function Header(props) {
  const theme = props.theme
  return <DesignBox design={props.design()} theme={theme()} direction="row" height={3} gap={2} shrink={0}>
    <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().primary}><b>{`${props.glyphs().logo} NURELCODE`}</b></text>
    <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{props.label}</text>
    <text selectable={false} wrapMode="none" fg={theme().text}>{truncateCells(plain(props.glyphs(), props.title), Math.max(0, props.width() - 40 - (props.extra?.length ?? 0)), props.glyphs().ellipsis)}</text>
    <Show when={props.extra}><text selectable={false} wrapMode="none" flexShrink={0} fg={theme().warning}>{plain(props.glyphs(), props.extra)}</text></Show>
    <box flexGrow={1} />
    <box flexShrink={0} onMouseUp={props.rt.input.click(() => props.onBack())}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{props.back}</text></box>
  </DesignBox>
}

// A permission or question waits in the chat underneath: say so, since this view covers it.
export function Waiting(props) {
  return <Show when={props.waiting()}>
    <box paddingLeft={1} flexShrink={0} backgroundColor={props.theme().warning}>
      <text selectable={false} wrapMode="none" fg={props.theme().background}>{truncateCells(plain(props.glyphs(), `${props.waiting().agent} is waiting for you: ${props.waiting().what} · Esc returns to the chat`), props.width() - 2, props.glyphs().ellipsis)}</text>
    </box>
  </Show>
}

// Toasts draw under full-screen views, so the latest message repeats here.
export function Note(props) {
  return <Show when={props.note()}>
    <box paddingLeft={1} flexShrink={0}><text selectable={false} wrapMode="none" fg={colorOf(props.theme(), props.note().variant)}>{truncateCells(plain(props.glyphs(), props.note().text), props.width() - 2, props.glyphs().ellipsis)}</text></box>
  </Show>
}
