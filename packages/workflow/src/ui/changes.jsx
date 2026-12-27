/** @jsxImportSource @opentui/solid */
import { Index, Show, Switch, Match, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import path from "node:path"
import { EVENT_TYPES } from "../engine/index.js"
import { truncateCells, cellWidth, stripControl } from "./cells.js"
import { windowOf } from "./layout.js"
import { mix } from "./paint.js"
import { readChanges, readDiff, groupChanges, changeKey, DIFF_LINES } from "../files-git.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"

// The Changes view: what changed in the project's git working tree, grouped as git sees it,
// and one file's diff at a time. The list reads every few seconds while the view is shown and
// soon after the runtime reports file edits; a diff is read only when opened. `design`, `width`,
// `height` and `focused` may be accessors or values; keys are handled only while focused
// (default true). A host panel keeps Tab, Esc and its Ctrl keys, so Esc is bound only when the
// host passes onBack; Left or Backspace leave a diff. `exclusive` takes every key, as a
// full-screen view must so none reaches the chat's commands underneath. The view shows diffs
// itself; a host's onOpenDiff is not called (the Files panel's opens its editor), and `o` calls
// onOpenFile.
const LETTERS = { modified: ["M", "warning"], added: ["A", "success"], deleted: ["D", "error"], renamed: ["R", "info"], untracked: ["U", "success"], conflicted: ["C", "error"] }
const current = (value) => typeof value === "function" ? value() : value

export function ChangesView(props) {
  const theme = () => props.rt.colors
  const glyphs = () => current(props.design).glyphs
  const width = () => Math.max(24, current(props.width) ?? 80)
  const height = () => Math.max(6, current(props.height) ?? 24)
  const focused = () => props.focused === undefined || current(props.focused)
  const [changes, setChanges] = createSignal()
  const [failure, setFailure] = createSignal()
  const [message, setMessage] = createSignal()
  const [selectedKey, setSelectedKey] = createSignal()
  const [diff, setDiff] = createSignal()
  const [top, setTop] = createSignal(0)
  const view = { alive: true, reading: false, again: false, reloadAgain: false, timer: undefined, events: undefined, said: undefined, index: 0 }
  const source = () => ({ root: props.root, client: props.api.client, directory: props.directory })
  onCleanup(() => {
    view.alive = false
    clearTimeout(view.timer)
    clearTimeout(view.events)
    clearTimeout(view.said)
  })
  const say = (text) => {
    setMessage(text)
    clearTimeout(view.said)
    view.said = setTimeout(() => { if (view.alive) setMessage(undefined) }, 5000)
  }
  // One read at a time; a request meanwhile reads once more after it, reloading the open diff if
  // any request meanwhile asked for that. A runtime elsewhere is asked less often, since each of
  // its status reads counts every untracked file's lines.
  const refresh = (reloadDiff = false) => {
    if (view.reading) {
      view.again = true
      view.reloadAgain = view.reloadAgain || reloadDiff
      return
    }
    view.reading = true
    clearTimeout(view.timer)
    readChanges(source()).then((next) => {
      if (!view.alive) return
      const open = untrack(diff)
      const now = open && next.files.find((file) => changeKey(file) === open.key)
      setChanges(next)
      setFailure(undefined)
      if (now && (reloadDiff || [now.status, now.added, now.removed].join() !== [open.entry.status, open.entry.added, open.entry.removed].join())) loadDiff(now)
    }, (error) => { if (view.alive) setFailure(error.message) }).finally(() => {
      view.reading = false
      if (!view.alive) return
      if (view.again) {
        const reload = view.reloadAgain
        view.again = false
        view.reloadAgain = false
        return refresh(reload)
      }
      view.timer = setTimeout(refresh, untrack(changes)?.local === false ? 6000 : 2000)
    })
  }
  onMount(() => refresh())
  // The runtime reports edits by agents and the user (and git's own files changing); the list
  // reads soon after a burst ends, and an open diff locally too.
  {
    const touched = () => {
      clearTimeout(view.events)
      view.events = setTimeout(() => refresh(untrack(changes)?.local !== false), 300)
    }
    const stops = [props.api.event.on(EVENT_TYPES.fileEdited, touched), props.api.event.on(EVENT_TYPES.fileUpdated, touched)]
    onCleanup(() => stops.forEach((stop) => stop()))
  }
  const groups = createMemo(() => groupChanges(changes()?.files ?? [], changes()?.local !== false))
  const rows = createMemo(() => groups().flatMap((group) => [{ group }, ...group.files.map((file) => ({ file, key: changeKey(file) }))]))
  const files = createMemo(() => rows().filter((row) => row.file))
  // A file that leaves the list (committed, reverted) passes the selection to its neighbour.
  const selectedIndex = createMemo(() => {
    const found = files().findIndex((row) => row.key === selectedKey())
    view.index = found >= 0 ? found : Math.min(view.index, Math.max(0, files().length - 1))
    return view.index
  })
  const selected = () => files()[selectedIndex()]
  const select = (index) => {
    const row = files()[Math.max(0, Math.min(files().length - 1, index))]
    if (row) setSelectedKey(row.key)
  }
  const loadDiff = (entry) => {
    const key = changeKey(entry)
    setDiff((open) => open?.key === key ? { ...open, entry } : { key, entry, loading: true })
    readDiff({ ...source(), path: entry.path, staged: entry.staged, status: entry.status, from: entry.from }).then(
      (data) => { if (view.alive && untrack(diff)?.key === key) setDiff((open) => ({ ...open, data, loading: false, error: undefined })) },
      (error) => { if (view.alive && untrack(diff)?.key === key) setDiff((open) => ({ ...open, loading: false, error: error.message })) })
  }
  const openDiff = (row) => {
    if (!row) return
    setSelectedKey(row.key)
    setTop(0)
    loadDiff(row.file)
  }
  const closeDiff = () => setDiff(undefined)
  const openFile = (file) => {
    if (!file) return
    if (file.status === "deleted") return say(`${file.path} was deleted; there is no file to open`)
    props.onOpenFile?.(file.path)
  }
  // Rows below the header line (and the note line when one shows), above the key hints.
  const note = () => failure() ? `Could not read git: ${failure()}` : message() ?? (changes()?.omitted ? `${changes().omitted} more changed files are not listed` : changes()?.note)
  const body = () => Math.max(1, height() - 2 - (note() ? 1 : 0))
  const diffRows = createMemo(() => {
    const data = diff()?.data
    if (!data) return []
    const lines = (data.hunks ?? []).flatMap((hunk, index) => [{ hunk: index, header: hunk.header }, ...hunk.lines.map((line) => ({ line }))])
    return data.truncated ? [...lines, { cut: true }] : lines
  })
  const hunkStarts = createMemo(() => diffRows().flatMap((row, index) => row.header !== undefined ? [index] : []))
  const maxTop = () => Math.max(0, diffRows().length - body())
  // Scrolling stops at the last screenful; a jump to a late hunk may start below it.
  const scroll = (delta) => setTop((value) => Math.max(0, delta > 0 ? Math.min(Math.max(maxTop(), value), value + delta) : value + delta))
  const jump = (direction) => {
    const target = direction > 0 ? hunkStarts().find((start) => start > top()) : hunkStarts().findLast((start) => start < top())
    if (target !== undefined) setTop(target)
  }
  const hunkAt = () => hunkStarts().filter((start) => start <= top()).length
  const page = () => Math.max(1, body() - 1)
  const listKeys = {
    up: () => select(selectedIndex() - 1), down: () => select(selectedIndex() + 1), k: () => select(selectedIndex() - 1), j: () => select(selectedIndex() + 1),
    pageup: () => select(selectedIndex() - page()), pagedown: () => select(selectedIndex() + page()), home: () => select(0), end: () => select(files().length - 1),
    return: () => openDiff(selected()), right: () => openDiff(selected()), o: () => openFile(selected()?.file), r: () => refresh(),
    // Back at once, while Esc is handled: the keys after it in the same read are the chat's.
    escape: props.onBack,
  }
  const diffKeys = {
    up: () => scroll(-1), down: () => scroll(1), k: () => scroll(-1), j: () => scroll(1), pageup: () => scroll(-page()), pagedown: () => scroll(page()), space: () => scroll(page()),
    home: () => setTop(0), end: () => setTop(maxTop()), n: () => jump(1), p: () => jump(-1), o: () => openFile(diff()?.entry), r: () => refresh(true),
    escape: props.onBack && closeDiff, left: closeDiff, backspace: closeDiff,
  }
  const keys = (event) => {
    if (props.rt.dialog.depth() > 0 || !focused()) return
    // The child receives keys first; a reserved panel shortcut must precede local actions.
    if (props.panelKey?.(event)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const plainKey = !event.ctrl && !event.meta && !event.super
    const action = plainKey ? (diff() ? diffKeys : listKeys)[event.name] : event.ctrl && event.name === "r" ? () => refresh(Boolean(diff())) : undefined
    if (!action && !props.exclusive) return
    event.preventDefault()
    event.stopPropagation()
    action?.()
  }
  onCleanup(props.rt.input.prepend({ key: keys }))
  const fit = (text, cells) => truncateCells(plain(glyphs(), text), Math.max(0, cells), glyphs().ellipsis)
  const localKey = (key, name) => props.localKey?.(key, name) ?? key
  const span = () => windowOf(rows().length, Math.max(0, rows().findIndex((row) => row.key === selected()?.key)), body())
  const totals = createMemo(() => {
    const list = changes()?.files ?? []
    return { files: new Set(list.map((file) => file.path)).size, added: list.reduce((sum, file) => sum + (file.added ?? 0), 0), removed: list.reduce((sum, file) => sum + (file.removed ?? 0), 0) }
  })
  return <box flexDirection="column" width={width()} height={height()}>
    <Show when={diff()} fallback={<BranchLine theme={theme} glyphs={glyphs} changes={changes} totals={totals} width={width} fit={fit} />}>
      <DiffLine theme={theme} glyphs={glyphs} diff={diff} width={width} fit={fit} at={hunkAt} hunks={() => hunkStarts().length} click={props.rt.input.click} onBack={closeDiff} />
    </Show>
    <Show when={note()}>
      <text selectable={false} wrapMode="none" fg={failure() ? theme().error : message() ? theme().warning : theme().textMuted}>{fit(note(), width())}</text>
    </Show>
    <box flexDirection="column" height={body()} flexShrink={0} onMouseScroll={(event) => {
      const step = { up: -1, down: 1 }[event.scroll?.direction]
      if (step) diff() ? scroll(step * 3) : select(selectedIndex() + step)
    }}>
      <Show when={diff()} fallback={<Switch>
        <Match when={rows().length}>
          <Index each={rows().slice(span().start, span().end)}>{(row) => <Show when={row().file} fallback={<GroupRow theme={theme} glyphs={glyphs} group={row().group} width={width} fit={fit} />}>
            <FileRow theme={theme} glyphs={glyphs} file={row().file} selected={row().key === selected()?.key} width={width} fit={fit} click={props.rt.input.click} onClick={() => openDiff(row())} />
          </Show>}</Index>
        </Match>
        <Match when={changes()?.repo === false}><text fg={theme().textMuted}>{fit(`Not a git repository: ${changes().reason ?? props.root}`, width() * 2)}</text></Match>
        <Match when={changes()}><text selectable={false} wrapMode="none" fg={theme().textMuted}>No changes: the working tree matches HEAD</text></Match>
        <Match when={!failure()}><text selectable={false} wrapMode="none" fg={theme().textMuted}>Reading git status…</text></Match>
      </Switch>}>
        <DiffBody theme={theme} glyphs={glyphs} diff={diff} rows={diffRows} top={top} body={body} width={width} fit={fit} />
      </Show>
    </box>
    <KeyHints theme={theme()} click={props.rt.input.click} width={width()} keep={1} keys={diff()
      ? [[plain(glyphs(), `${localKey("↑", "up")}${localKey("↓", "down")}`), "scroll"], [[localKey("n"), localKey("p")].filter(Boolean).join(" "), "next/prev hunk", () => jump(1)], [localKey("o"), "open file", () => openFile(diff()?.entry)], props.onBack ? [localKey("esc", "escape"), "back to list", closeDiff] : [plain(glyphs(), localKey("←", "left")), "back to list", closeDiff]]
      : [[plain(glyphs(), `${localKey("↑", "up")}${localKey("↓", "down")}`), "move"], [plain(glyphs(), localKey("⏎", "return")), "diff", () => openDiff(selected())], [localKey("o"), "open file", () => openFile(selected()?.file)], [localKey("r"), "refresh", () => refresh()],
        ...props.onBack ? [[localKey("esc", "escape"), "back", props.onBack]] : []]} />
  </box>
}

function BranchLine(props) {
  const theme = props.theme
  const info = () => props.changes()
  const sync = () => {
    if (!info()?.upstream) return []
    if (info().ahead === undefined) return []
    if (!info().ahead && !info().behind) return [[" in sync", "textMuted"]]
    return [[info().ahead ? ` ↑${info().ahead}` : "", "success"], [info().behind ? ` ↓${info().behind}` : "", "warning"]]
  }
  const head = () => info()?.repo === false ? "" : info()?.detached ? `detached at ${info().detached}` : info()?.branch ?? (info() ? "no branch" : "")
  const counts = () => props.totals().files ? `${props.totals().files} file${props.totals().files === 1 ? "" : "s"} ` : ""
  const room = () => props.width() - cellWidth(counts()) - 16
  return <box flexDirection="row" height={1} flexShrink={0}>
    <text selectable={false} wrapMode="none">
      <span style={{ fg: info()?.detached ? theme().warning : theme().primary }}><b>{props.fit(head(), Math.max(8, Math.floor(room() / 2)))}</b></span>
      <span style={{ fg: theme().textMuted }}>{props.fit(info()?.upstream ? ` → ${info().upstream}` : info()?.initial ? " · no commits yet" : "", Math.max(0, Math.floor(room() / 2)))}</span>
      <Index each={sync()}>{(part) => <span style={{ fg: colorOf(theme(), part()[1]) }}>{props.fit(part()[0], 8)}</span>}</Index>
    </text>
    <box flexGrow={1} />
    <text selectable={false} wrapMode="none" flexShrink={0}>
      <span style={{ fg: theme().textMuted }}>{counts()}</span>
      <Show when={props.totals().added}><span style={{ fg: theme().diffAdded ?? theme().success }}>{`+${props.totals().added} `}</span></Show>
      <Show when={props.totals().removed}><span style={{ fg: theme().diffRemoved ?? theme().error }}>{`-${props.totals().removed}`}</span></Show>
    </text>
  </box>
}

function GroupRow(props) {
  return <text selectable={false} wrapMode="none" fg={props.theme().textMuted}>
    <b>{props.fit(`${props.group.label.toUpperCase()} ${props.group.files.length}`, props.width())}</b>
  </text>
}

function FileRow(props) {
  const theme = props.theme
  const letter = () => LETTERS[props.file.status] ?? ["?", "textMuted"]
  const name = () => path.posix.basename(props.file.path)
  const folder = () => path.posix.dirname(props.file.path) === "." ? "" : path.posix.dirname(props.file.path)
  const counts = () => props.file.binary ? "bin" : [props.file.added ? `+${props.file.added}` : "", props.file.removed ? `-${props.file.removed}` : ""].filter(Boolean).join(" ")
  const room = () => props.width() - 4 - cellWidth(counts()) - 1
  const shownName = () => props.fit(name(), Math.max(4, room()))
  const extra = () => props.fit(props.file.from ? ` ${props.glyphs().ascii ? "<-" : "←"} ${props.file.from}` : folder() ? ` ${folder()}` : "", Math.max(0, room() - cellWidth(shownName())))
  return <box flexDirection="row" height={1} backgroundColor={props.selected ? theme().backgroundElement : undefined} onMouseUp={props.click(props.onClick)}>
    <text selectable={false} wrapMode="none" flexShrink={0}>
      <span style={{ fg: colorOf(theme(), letter()[1]) }}>{` ${letter()[0]}  `}</span>
      <span style={{ fg: props.file.status === "deleted" ? theme().textMuted : theme().text }}>{shownName()}</span>
      <span style={{ fg: theme().textMuted }}>{extra()}</span>
    </text>
    <box flexGrow={1} />
    <text selectable={false} wrapMode="none" flexShrink={0}>
      <span style={{ fg: props.file.binary ? theme().textMuted : theme().diffAdded ?? theme().success }}>{props.file.binary ? "bin" : props.file.added ? `+${props.file.added}` : ""}</span>
      <span style={{ fg: theme().diffRemoved ?? theme().error }}>{!props.file.binary && props.file.removed ? `${props.file.added ? " " : ""}-${props.file.removed}` : ""}</span>
    </text>
  </box>
}

function DiffLine(props) {
  const theme = props.theme
  const entry = () => props.diff().entry
  const letter = () => LETTERS[entry().status] ?? ["?", "textMuted"]
  const side = () => entry().status === "untracked" || entry().status === "conflicted" ? "" : entry().staged ? " staged" : " unstaged"
  const where = () => props.hunks() ? ` hunk ${Math.max(1, props.at())}/${props.hunks()}` : ""
  return <box flexDirection="row" height={1} flexShrink={0}>
    <box flexShrink={0} onMouseUp={props.click(props.onBack)}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{plain(props.glyphs(), "◀ ")}</text></box>
    <text selectable={false} wrapMode="none">
      <span style={{ fg: colorOf(theme(), letter()[1]) }}>{`${letter()[0]} `}</span>
      <span style={{ fg: theme().text }}><b>{props.fit(entry().path, props.width() - 30)}</b></span>
      <span style={{ fg: theme().textMuted }}>{props.fit(entry().from ? ` from ${entry().from}` : side(), 30)}</span>
    </text>
    <box flexGrow={1} />
    <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{where()}</text>
  </box>
}

function DiffBody(props) {
  const theme = props.theme
  const data = () => props.diff().data
  const digits = createMemo(() => String(Math.max(1, ...(data()?.hunks ?? []).flatMap((hunk) => hunk.lines.map((line) => Math.max(line.old ?? 0, line.new ?? 0))))).length)
  const number = (value) => value === undefined ? " ".repeat(digits()) : String(value).padStart(digits())
  const text = (value) => stripControl(value.replaceAll("\t", "    "))
  const marks = { add: "+", del: "-", context: " " }
  const colors = () => ({
    add: { fg: theme().diffAdded ?? theme().success, bg: theme().diffAddedBg ?? mix(theme().background, theme().success, 0.15) },
    del: { fg: theme().diffRemoved ?? theme().error, bg: theme().diffRemovedBg ?? mix(theme().background, theme().error, 0.15) },
    context: { fg: theme().diffContext ?? theme().text, bg: undefined },
  })
  const status = () => {
    if (props.diff().error) return [`Could not read the diff: ${props.diff().error}`, "error"]
    if (props.diff().loading && !data()) return ["Reading the diff…", "textMuted"]
    if (data()?.unavailable) return [data().unavailable, "warning"]
    if (data()?.binary) return ["Binary file: no text diff to show. o opens it.", "textMuted"]
    if (!data()?.hunks?.length) return ["No line changes: only the file's mode or name changed", "textMuted"]
    return undefined
  }
  const cr = () => props.glyphs().ascii ? "^M" : "␍"
  return <Show when={!status()} fallback={<text fg={colorOf(theme(), status()[1])}>{status()[0]}</text>}>
    <Index each={props.rows().slice(props.top(), props.top() + props.body())}>{(row) => <Switch>
      <Match when={row().header !== undefined}>
        <box height={1} backgroundColor={theme().backgroundElement}><text selectable={false} wrapMode="none" fg={theme().diffHunkHeader ?? theme().info}>{props.fit(row().header, props.width())}</text></box>
      </Match>
      <Match when={row().cut}>
        <text selectable={false} wrapMode="none" fg={theme().warning}>{props.fit(`Cut at ${DIFF_LINES} lines, or git's output limit; o opens the whole file`, props.width())}</text>
      </Match>
      <Match when={row().line}>
        <box height={1} flexDirection="row" backgroundColor={colors()[row().line.kind].bg}>
          <text selectable={false} wrapMode="none">
            <span style={{ fg: theme().diffLineNumber ?? theme().textMuted }}>{`${number(row().line.old)} ${number(row().line.new)} `}</span>
            <span style={{ fg: colors()[row().line.kind].fg }}>{`${marks[row().line.kind]} `}</span>
            <span style={{ fg: row().line.kind === "context" ? colors().context.fg : theme().text }}>{truncateCells(text(row().line.text), Math.max(1, props.width() - digits() * 2 - 4), props.glyphs().ellipsis)}</span>
            <span style={{ fg: theme().textMuted }}>{`${row().line.cr && data().mixedEndings ? ` ${cr()}` : ""}${row().line.noNewline ? "  no newline at end of file" : ""}`}</span>
          </text>
        </box>
      </Match>
    </Switch>}</Index>
  </Show>
}

// The view full screen, for /changes: a frame, a banner when a permission or question waits in
// the chat underneath, the latest message below the frame, and every key taken while open.
export function ChangesScreen(props) {
  const dimensions = useTerminalDimensions()
  const theme = () => props.rt.colors
  const waiting = () => props.waiting?.()
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <Show when={waiting()}>
      <box paddingLeft={1} flexShrink={0} backgroundColor={theme().warning}>
        <text selectable={false} wrapMode="none" fg={theme().background}>{truncateCells(`${waiting().agent} is waiting for you: ${waiting().what} · Esc returns to the chat`, dimensions().width - 2)}</text>
      </box>
    </Show>
    <DesignBox design={props.design()} theme={theme()} grow={1} color={theme().borderActive ?? theme().primary} title={truncateCells(plain(props.design().glyphs, ` CHANGES · ${props.root ?? "project"} `), Math.max(10, dimensions().width - 6))}>
      <ChangesView api={props.api} rt={props.rt} design={props.design} root={props.root} width={() => dimensions().width - 4} height={() => dimensions().height - 2 - (waiting() ? 1 : 0) - (props.note() ? 1 : 0)} exclusive
        onOpenFile={props.onOpenFile} onBack={props.onBack} />
    </DesignBox>
    <Show when={props.note()}>
      <box paddingLeft={1} flexShrink={0}><text selectable={false} wrapMode="none" fg={colorOf(theme(), props.note().variant)}>{truncateCells(plain(props.design().glyphs, props.note().text), dimensions().width - 2, props.design().glyphs.ellipsis)}</text></box>
    </Show>
  </box>
}
