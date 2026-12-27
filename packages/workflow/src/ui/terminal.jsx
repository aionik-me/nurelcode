/** @jsxImportSource @opentui/solid */
import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { createScreen, runsOf } from "./terminal-screen.js"
import { cellLook, focusHint, gridOf, keyBytes, pasteBytes, splitAcross, tabLabel, terminalPalette, wheelBytes } from "./terminal-model.js"
import { KeyHints, DesignBox, colorOf, plain } from "./blocks.jsx"
import { DockButtons, DockEdge, dockChord, splitHints } from "./dock.jsx"
import { cellWidth, truncateCells } from "./cells.js"
import { channels, luminance } from "./paint.js"
import { terminalKeys } from "./terminal-input.js"
import { chordHint } from "./key-bindings.js"

// Tabs closed lately, newest first, for the switcher and Ctrl+X R; the newest few keep their
// screens, so a tab opened again shows what it showed.
const CLOSED_KEPT = 10
const CLOSED_SCREENS = 3

// The terminals of this TUI: shells opened through the runtime adapter's transport (on the
// machine that runs the session's server), each read into a terminal screen. A tab is a plain
// record changed in place; tick() counts redraws, at most one a frame, held back while a program
// draws a synchronized update. Split, two tabs show at once and the keys go to the current one.
// env() is what each new shell's environment adds (the services view's marker).
export function createTerminals({ rt, directory, notify, colors, env = () => ({}) }) {
  const transport = rt.terminals
  const [list, setList] = createSignal([])
  const [currentKey, setCurrentKey] = createSignal()
  const [split, setSplit] = createSignal()
  const [tick, setTick] = createSignal(0)
  const closed = []
  const view = { timer: undefined, held: 0, seen: 0, count: 0, size: { cols: 80, rows: 24 }, resizeTimer: undefined, adopted: false, flipped: false }
  // A change after a quiet moment (nothing for three frames) draws at once, so a typed key's echo
  // shows without waiting out a frame; while output keeps coming it draws once a frame, since more
  // frames would take the time reading the output needs.
  const redraw = () => {
    const quiet = performance.now() - view.seen > 48
    view.seen = performance.now()
    if (view.timer) return
    view.timer = setTimeout(() => {
      view.timer = undefined
      const terminal = current()
      if (terminal?.screen.modes.synchronized && view.held++ < 6) return redraw()
      view.held = 0
      setTick((value) => value + 1)
    }, quiet ? 0 : 16)
  }
  const current = () => list().find((terminal) => terminal.key === currentKey()) ?? list().at(-1)
  const shown = (terminal) => terminal === current() || Boolean(split()?.keys.includes(terminal.key))
  const screenFor = (terminal) => createScreen({ cols: view.size.cols, rows: view.size.rows, reply: (text) => terminal.handle?.write(text), colors })
  // A tab whose program is about to start: nothing typed yet, nothing scrolled back.
  const starting = () => ({ status: "starting", scroll: 0, activity: false, exitCode: undefined, failure: undefined, pending: [], handle: undefined, typing: undefined })

  // A new tab: a shell, or `command` as its program (its output stays when it ends, and Enter runs
  // it again), in `cwd`. `from` is a closed tab opened again, with its screen when it kept one.
  async function open({ title, command, id, pid, cwd, from } = {}) {
    if (!transport) return notify("Terminal", "This runtime cannot open terminals here: it needs the runtime's Bun terminal or a server connection", "warning")
    const terminal = Object.assign(from ?? { key: `t${++view.count}` }, { title: title ?? command ?? (process.env.SHELL ?? "shell").split("/").at(-1), command, cwd: cwd ?? directory, closedAt: undefined }, starting())
    if (terminal.screen) {
      terminal.screen.resize(view.size.cols, view.size.rows)
      terminal.screen.resume(`── reopened ${new Date().toLocaleTimeString()} ──`)
    }
    terminal.screen ??= screenFor(terminal)
    setList((items) => [...items, terminal])
    select(terminal.key)
    return start(terminal, id, pid)
  }

  // Runs a tab's program, again for a restart or a tab opened again. What is typed while it starts
  // (a server's takes most of a second) waits in pending; a program the tab no longer runs (closed,
  // restarted) draws nothing there and is ended once it has started.
  async function start(terminal, id, pid) {
    const run = {}
    terminal.run = run
    const opened = await transport.open({ id, pid, title: terminal.title, command: terminal.command, cwd: terminal.cwd, cols: view.size.cols, rows: view.size.rows, env: env() }, {
      data: (text) => {
        if (terminal.run !== run) return
        terminal.screen.write(text)
        // A tab out of sight only needs its activity mark drawn, once.
        if (!shown(terminal)) {
          if (terminal.activity) return
          terminal.activity = true
        }
        redraw()
      },
      exit: (code) => {
        if (terminal.run !== run) return
        terminal.status = "exited"
        terminal.exitCode = code
        redraw()
      },
      // The server replays the shell's output from the start whenever it connects again.
      reset: () => { if (terminal.run === run) terminal.screen = screenFor(terminal) },
    }).catch((error) => ({ error }))
    if (terminal.run !== run) return opened.error ? undefined : opened.close()
    if (opened.error) {
      terminal.status = "exited"
      terminal.failure = opened.error.message
      notify("Terminal", opened.error.message, "error")
      return redraw()
    }
    terminal.handle = opened
    terminal.status = "running"
    if (terminal.pending.length) opened.write(terminal.pending.join(""))
    terminal.pending = []
    redraw()
    return terminal
  }

  // Shells already running on the server (opened by an earlier TUI) come back as tabs.
  async function adopt() {
    if (view.adopted || !transport?.remote) return
    view.adopted = true
    const known = new Set(list().map((terminal) => terminal.handle?.id))
    const running = await transport.list().catch(() => [])
    for (const item of running.filter((item) => !known.has(item.id))) await open({ id: item.id, pid: item.pid, title: item.title, cwd: item.cwd })
  }

  // A closed tab is remembered with its title, folder and last command (the newest few with their
  // screens) for the switcher and Ctrl+X R.
  function close(key) {
    const terminal = list().find((item) => item.key === key)
    if (!terminal) return
    // A shell on this machine that exited is gone already; a server's is still listed there until removed.
    if (terminal.status !== "exited" || transport.remote) terminal.handle?.close()
    terminal.run = undefined
    const index = list().indexOf(terminal)
    const rest = list().filter((item) => item !== terminal)
    setList(rest)
    const pair = split()
    if (pair?.keys.includes(key)) setSplit(undefined)
    if (currentKey() === key) setCurrentKey(pair?.keys.includes(key) ? pair.keys.find((item) => item !== key) : rest[Math.min(index, rest.length - 1)]?.key)
    Object.assign(terminal, { closedAt: Date.now(), cwd: terminal.screen.cwd || terminal.cwd })
    closed.unshift(terminal)
    closed.splice(CLOSED_KEPT)
    closed.slice(CLOSED_SCREENS).forEach((item) => { item.screen = undefined })
    redraw()
  }

  // The closed tab at `index` (the last closed by default) opens again: its title, folder and
  // command (a command tab runs it again), below what it showed when its screen was kept.
  function reopen(index = 0) {
    const terminal = closed.splice(index, 1)[0]
    if (!terminal) return notify("Terminal", "No closed terminal to reopen", "info")
    return open({ title: terminal.title, command: terminal.command, cwd: terminal.cwd, from: terminal })
  }

  // Split, a tab not on screen takes the place of the current one; one on screen takes the keys.
  function select(key) {
    const terminal = list().find((item) => item.key === key)
    if (!terminal) return
    terminal.activity = false
    const pair = split()
    if (pair && !pair.keys.includes(key)) setSplit({ ...pair, keys: pair.keys.map((item) => item === current()?.key ? key : item) })
    setCurrentKey(key)
    redraw()
  }

  // Two tabs at once: the current one and the next (a new shell when there is no other), the keys
  // in the second. Again, back to the current one alone, once the shell the split opened has drawn:
  // pressed again before that, it is the same press repeated (a busy machine reads both before it
  // draws the split), and undoing it would leave the new shell alone in the dock, a new tab where
  // the split should be.
  function toggleSplit() {
    const pair = split()
    if (pair) {
      const opened = list().find((terminal) => terminal.key === pair.opened && pair.keys.includes(terminal.key))
      if (opened && opened.status !== "exited" && !opened.screen.text().some(Boolean)) return
      setSplit(undefined)
      return redraw()
    }
    const first = current()
    if (!first) return
    const at = list().indexOf(first)
    const second = list()[at + 1] ?? list()[at - 1]
    const opening = second ? undefined : open()
    const other = second ?? current()
    if (other === first) return
    setSplit({ keys: [first.key, other.key], flipped: view.flipped, opened: second ? undefined : other.key })
    select(other.key)
    return opening
  }

  // The keys move to the split's other tab.
  function other() {
    const pair = split()
    if (pair) select(pair.keys.find((key) => key !== current()?.key))
  }

  // Side by side becomes one above the other, and back; the next split keeps the choice.
  function flip() {
    if (!split()) return
    view.flipped = !view.flipped
    setSplit({ ...split(), flipped: view.flipped })
  }

  // A new size reaches the screens at once and the shells once it settles, so stepping the dock's
  // size does not send each step.
  function resize(cols, rows) {
    if (cols === view.size.cols && rows === view.size.rows) return
    view.size = { cols, rows }
    list().forEach((terminal) => terminal.screen.resize(cols, rows))
    clearTimeout(view.resizeTimer)
    view.resizeTimer = setTimeout(() => list().forEach((terminal) => terminal.handle?.resize(cols, rows)), 80)
    redraw()
  }

  // Typing shows the live screen again. Where the cursor stands at a line's first key is noted; a
  // line ends with Enter, Ctrl+C or Ctrl+D, and on Enter the rows typed on are kept: the switcher
  // reads the tab's last command from them (typedCommand), by then echoed by the shell.
  function write(text, terminal = current()) {
    if (!terminal || terminal.status === "exited") return
    if (terminal.scroll) { terminal.scroll = 0; redraw() }
    if (text === "\r" && terminal.typing) terminal.entered = { rows: terminal.screen.view().slice(terminal.typing.y), x: terminal.typing.x }
    const ended = text === "\r" || text === "\x03" || text === "\x04"
    terminal.typing = ended ? undefined : terminal.typing ?? (terminal.screen.alternate ? undefined : terminal.screen.cursor)
    if (terminal.status === "starting") return terminal.pending.push(text)
    terminal.handle.write(text)
  }

  function scroll(lines, terminal = current()) {
    if (!terminal) return
    terminal.scroll = Math.max(0, Math.min(terminal.screen.history, terminal.scroll + lines))
    redraw()
  }

  // An exited tab runs its program again in place, on a fresh screen.
  function restart(key) {
    const terminal = list().find((item) => item.key === key)
    if (!terminal || terminal.status !== "exited") return
    if (transport.remote) terminal.handle?.close()
    Object.assign(terminal, starting(), { screen: screenFor(terminal) })
    redraw()
    return start(terminal)
  }

  // Shells on this machine end with the TUI; shells on a server keep running there.
  function dispose() {
    clearTimeout(view.timer)
    clearTimeout(view.resizeTimer)
    list().forEach((terminal) => transport?.remote ? terminal.handle?.detach?.() : terminal.handle?.close())
  }

  return { available: Boolean(transport), where: transport?.where ?? "", remote: Boolean(transport?.remote), list, current, split, closed: () => closed, tick,
    open, adopt, close, reopen, select, toggleSplit, other, flip, resize, write, scroll, restart, dispose,
    running: () => { tick(); return list().filter((terminal) => terminal.status === "running").length } }
}

// The dock: tabs on top, the shell's screen (or two, split), the keys at the bottom. It draws what
// it is given and reports what the user asks for. While it holds the keys every key and paste goes
// to the shell, except its configured toggle, the leader then Esc and the local leader commands.
// Its hint row starts by saying where typed keys go: here (back() names where the toggle returns
// them) or elsewhere().
export function TerminalDock(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const light = () => luminance(`#${channels(theme().background).map((value) => value.toString(16).padStart(2, "0")).join("")}`) > 0.4
  const palette = createMemo(() => terminalPalette(theme(), light()))
  const across = createMemo(() => props.terms.split() ? splitAcross(props.shape(), props.terms.split().flipped) : undefined)
  const grid = createMemo(() => gridOf(props.shape(), across()))
  createEffect(() => props.terms.resize(grid().cols, grid().rows))
  const terminal = () => { props.terms.tick(); return props.terms.current() }
  // The tabs on screen: the current one, or the split's two in their places.
  const panes = createMemo(() => {
    const pair = props.terms.split()
    if (!pair) return [props.terms.current()].filter(Boolean)
    return pair.keys.map((key) => props.terms.list().find((item) => item.key === key)).filter(Boolean)
  })
  const cache = new WeakMap()
  const input = terminalKeys({ leader: props.rt.input.leader, toggle: props.toggleKey })
  createEffect(() => { if (!props.focused() || props.rt.dialog.depth() > 0) input.reset() })
  onCleanup(input.reset)
  const binding = createMemo(() => props.rt.input.leaderKey())
  const sendLeader = (event = binding()?.event) => {
    const bytes = event && keyBytes(event, props.terms.current()?.screen.modes)
    if (bytes) props.terms.write(bytes)
  }
  const icons = () => glyphs().ascii ? { close: "x", done: "ok", activity: "*" } : { close: "✕", done: "✓", activity: "●" }
  // The dock's own chords (snap, zoom, size, split, hide) are every docked panel's (dockChord). Each
  // chord acts at once, while its key is handled, as the tab keys do: a key typed right after it in
  // the same read goes where it left the keys (the pane it chose, or the chat once Ctrl+X Q hides
  // the dock), never to a hidden shell. A dialog (the switcher, the command to run, the question
  // before a running shell closes) opens once its key is handled.
  const leaderActions = {
    n: () => { void props.terms.open() }, w: () => props.onClose(), r: () => { void props.terms.reopen() },
    s: () => setTimeout(props.onSwitch, 0), p: () => setTimeout(props.onRun, 0),
    v: () => { void props.terms.toggleSplit() }, o: () => props.terms.other(), tab: () => props.terms.other(), "-": () => props.terms.flip(),
  }
  const keys = (event) => {
    if (event.defaultPrevented || !props.focused() || props.rt.dialog.depth() > 0) return
    event.preventDefault()
    event.stopPropagation()
    const intent = input(event)
    if (intent.type === "send-leader") return sendLeader(intent.event)
    if (intent.type === "leave") return props.onLeave()
    if (intent.type === "prefix") return
    if (intent.type === "leader") {
      const name = event.name
      if (name === "x") return sendLeader(intent.held)
      if (/^[1-9]$/.test(name ?? "")) return props.terms.select(props.terms.list()[Number(name) - 1]?.key)
      const action = leaderActions[name] ?? dockChord(name, props)
      if (action) return action()
      return props.onChord?.(name)
    }
    const shown = props.terms.current()
    if (!shown) return event.name === "return" && void props.terms.open()
    if (shown.status === "exited") return event.name === "return" && void props.terms.restart(shown.key)
    if (event.shift && (event.name === "pageup" || event.name === "pagedown")) return props.terms.scroll((event.name === "pageup" ? 1 : -1) * Math.max(1, grid().rows - 1))
    const bytes = keyBytes(event, shown.screen.modes)
    if (bytes) props.terms.write(bytes)
  }
  // A paste goes to the shell only while the dock is shown and holds the keys.
  const paste = (event) => {
    if (event.defaultPrevented || !props.focused() || props.rt.dialog.depth() > 0) return
    event.preventDefault()
    event.stopPropagation()
    const shown = props.terms.current()
    if (shown?.status === "running") props.terms.write(pasteBytes(new TextDecoder().decode(event.bytes), shown.screen.modes))
  }
  onCleanup(props.rt.input.prepend({ key: keys, paste }))
  // The wheel over a pane goes to its tab; `offset` is where the pane starts in the dock's screen area.
  const wheel = (event, shown, offset) => {
    const direction = event.scroll?.direction
    if (!shown || (direction !== "up" && direction !== "down")) return
    event.stopPropagation?.()
    const sent = wheelBytes(direction, { x: Math.max(0, (event.x ?? 0) - props.shape().x - 1 - offset.x), y: Math.max(0, (event.y ?? 0) - props.shape().y - 2 - offset.y), modes: shown.screen.modes, alternate: shown.screen.alternate })
    if (typeof sent === "string") return shown.status === "running" && props.terms.write(sent, shown)
    props.terms.scroll(sent.scroll, shown)
  }
  // A click in a pane gives its tab the keys (the panel takes them from the chat).
  const pick = (shown) => {
    if (shown !== props.terms.current()) props.terms.select(shown.key)
  }
  const tabs = () => { props.terms.tick(); return props.terms.list() }
  const title = () => {
    const shown = terminal()
    const where = props.terms.remote ? `on ${props.terms.where}` : ""
    const cwd = shown?.screen.cwd ? shown.screen.cwd.replace(process.env.HOME ?? "\0", "~") : ""
    // The runtime drops an overlong border title entirely. Keep the host
    // visible when the shell reports a deep working directory after startup.
    const room = props.shape().width - 4
    const label = ` TERMINAL${where ? ` · ${where}` : ""}`
    const full = plain(glyphs(), `${label}${cwd ? ` · ${cwd}` : ""} `)
    if (cellWidth(full) <= room) return full
    const leaf = cwd.split("/").filter(Boolean).at(-1)
    const compact = plain(glyphs(), `${label}${leaf ? ` · ${glyphs().ellipsis}/${leaf}` : ""} `)
    return truncateCells(compact, room, glyphs().ellipsis)
  }
  // Each hint is also a button: a click does what its keys do, on the tab current then. Snap moves
  // to the next side and size steps larger, wrapping to the smallest. A narrow dock keeps the last
  // (what Enter does in an ended tab, the way back to live output, the leader sent to the shell) and
  // the first that fit. A redraw that leaves every hint as it was (each key typed) passes nothing on.
  // While the keys are elsewhere the leader chords go there, not here (Ctrl+X Q in the chat leaves
  // NurelCode), so none is offered: the note before the hints says how to bring the keys back.
  const hints = createMemo(() => {
    const shown = terminal()
    const key = binding()?.label
    const chord = (suffix) => chordHint(binding(), props.toggleKey, suffix)
    const restart = () => { const now = props.terms.current(); if (now?.status === "exited") void props.terms.restart(now.key) }
    const reopen = props.terms.closed().length ? [[chord("r"), "reopen", () => { void props.terms.reopen() }]] : []
    const pair = props.terms.split()
    const listed = !props.focused() ? [[icons().close, "hide", () => props.onHide()]]
      : shown?.scroll ? [[`↑ ${shown.scroll} lines`, "", () => {}], ["⇧PgDn", "back to live", () => props.terms.scroll(-(props.terms.current()?.scroll ?? 0))]]
      : shown && shown.status !== "running" ? [[chord("w"), "close", () => props.onClose()], [chord("s"), "switch", () => props.onSwitch()],
        ["⏎", shown.status === "starting" ? "starting…" : shown.command ? "run again" : "restart", restart]]
      : [[chord("s"), "switch", () => props.onSwitch()],
        ...pair ? [[chord("o"), "other pane", () => props.terms.other()], [chord("v"), "unsplit", () => { void props.terms.toggleSplit() }]] : [],
        [chord("←→↓"), "snap", () => props.onSnap({ right: "bottom", bottom: "left", left: "right" }[props.shape().side] ?? "right")], [chord("n"), "new", () => { void props.terms.open() }],
        ...pair ? [[chord("-"), "flip", () => props.terms.flip()]] : [[chord("v"), "split", () => { void props.terms.toggleSplit() }]],
        [chord("p"), "run", () => props.onRun()], [chord("["), "smaller", () => props.onSize(-1)], [chord("]"), "bigger", () => props.onSize(1)], ...splitHints(props, chord), [chord("z"), "zoom", () => props.onZoom()],
        ...reopen, [chord("w"), "close", () => props.onClose()], [chord("q"), "hide", () => props.onHide()],
        ...key ? [[chord("x") || chord("<leader>"), `sends ${key}`, sendLeader]] : []]
    return listed.map(([keys, label, action]) => [plain(glyphs(), keys), label, action])
  }, [], { equals: (before, after) => before.length === after.length && before.every((hint, index) => hint[0] === after[index][0] && hint[1] === after[index][1]) })
  // Where typed keys go, first on the hint row: as long as the room the hints leave when all fit,
  // else half the row (each hint takes its key, its label and the gaps KeyHints draws). A click on
  // it moves the keys as it says, so its press does not reach the dock, which takes them on a press.
  const focusNote = createMemo(() => {
    const row = props.shape().width - 4
    const hinted = hints().reduce((cells, hint) => cells + cellWidth(hint[0]) + 3 + cellWidth(hint[1]) + 2, 0)
    return focusHint({ focused: props.focused(), key: plain(glyphs(), props.toggleLabel ?? ""), back: props.back?.() ?? "chat", elsewhere: props.elsewhere?.() ?? "chat",
      width: Math.max(Math.floor(row / 2), row - hinted - 2) })
  })
  // The dock holding the keys lights its border and title in the theme's accent (as does its edge,
  // pointed at or dragged); its shell alone shows a cursor then.
  const [edgeLit, setEdgeLit] = createSignal(false)
  const focusColor = () => edgeLit() || props.drag.active() || props.focused() ? theme().accent : theme().border
  const line = () => {
    const border = glyphs().border
    return { topLeft: border.h, topRight: border.h, bottomLeft: border.h, bottomRight: border.h, horizontal: border.h, vertical: border.v, leftT: border.v, rightT: border.v, topT: border.h, bottomT: border.h, cross: border.h }
  }
  return <box width={props.shape().width} height={props.shape().height} flexDirection="column" backgroundColor={theme().background} onMouseDrag={props.drag.move} onMouseUp={props.drag.end}>
    <DesignBox design={props.design()} theme={theme()} selected={props.focused()} color={focusColor()} title={title()} grow={1} padding={0}>
      <box flexDirection="row" height={1} flexShrink={0} backgroundColor={theme().backgroundPanel}>
        <box flexDirection="row" flexShrink={1}><For each={tabs()}>{(item, index) => {
          const active = () => item === terminal()
          const paired = () => !active() && Boolean(props.terms.split()?.keys.includes(item.key))
          const label = () => { props.terms.tick(); return `${index() + 1} ${tabLabel({ title: item.title, screenTitle: item.screen.title })}` }
          const state = () => { props.terms.tick(); return item.status === "exited" ? ` ${item.exitCode === 0 ? icons().done : `${icons().close}${item.exitCode ?? ""}`}` : item.activity ? ` ${icons().activity}` : "" }
          return <box flexShrink={0} paddingLeft={1} paddingRight={1} backgroundColor={active() || paired() ? theme().backgroundElement : undefined}
            onMouseUp={props.rt.input.click(() => { props.terms.select(item.key); props.onFocus() })}>
            <text selectable={false} wrapMode="none" fg={active() ? theme().primary : paired() ? theme().text : theme().textMuted}>
              {active() ? <b>{label()}</b> : label()}
              <span style={{ fg: item.status === "exited" ? item.exitCode === 0 ? theme().success : theme().textMuted : theme().warning }}>{state()}</span>
            </text>
          </box>
        }}</For></box>
        <box flexShrink={0} paddingLeft={1} paddingRight={1} onMouseUp={props.rt.input.click(() => { void props.terms.open(); props.onFocus() })}>
          <text selectable={false} wrapMode="none" fg={theme().accent}>+</text>
        </box>
        <box flexGrow={1} />
        <DockButtons theme={theme} glyphs={glyphs} click={props.rt.input.click} shape={props.shape} onSnap={props.onSnap} onZoom={props.onZoom} onHide={props.onHide} />
      </box>
      <box flexGrow={1} flexDirection={across() === "column" ? "column" : "row"} backgroundColor={palette().bg}>
        <Show when={terminal()} fallback={<text selectable={false} fg={theme().textMuted}>{props.terms.available ? "No terminal open. Press Enter or click + to open one." : "Terminals need the runtime's Bun terminal or a server connection."}</text>}>
          <For each={panes()}>{(item, index) => {
            const offset = () => index() === 0 ? { x: 0, y: 0 } : across() === "row" ? { x: grid().cols + 1, y: 0 } : { x: 0, y: grid().rows + 1 }
            const focused = () => props.focused() && item === props.terms.current()
            return <box flexDirection={across() === "column" ? "column" : "row"} flexShrink={0} onMouseScroll={(event) => wheel(event, item, offset())} onMouseUp={() => pick(item)}>
              <Show when={index() > 0 && across() === "row"}><box width={1} flexShrink={0} border={["left"]} borderColor={theme().border} customBorderChars={line()} /></Show>
              <Show when={index() > 0 && across() === "column"}>
                <text selectable={false} wrapMode="none" height={1} fg={item === props.terms.current() ? theme().primary : theme().border}>
                  {truncateCells(`${glyphs().border.h.repeat(2)} ${plain(glyphs(), tabLabel({ title: item.title, screenTitle: item.screen.title }))} ${glyphs().border.h.repeat(grid().cols)}`, grid().cols, "")}
                </text>
              </Show>
              <Pane terminal={item} terms={props.terms} grid={grid} palette={palette} cursor={focused} cache={cache} />
            </box>
          }}</For>
        </Show>
      </box>
      <box paddingLeft={1} height={1} flexShrink={0}>
        <Show when={props.note()} fallback={<box flexDirection="row" gap={2} flexShrink={0}>
          <box flexDirection="row" gap={1} flexShrink={0} onMouseDown={(event) => event.stopPropagation()} onMouseUp={props.rt.input.click(() => props.focused() ? props.onLeave() : props.onFocus())}>
            <Show when={focusNote().status}>
              <text selectable={false} wrapMode="none" fg={props.focused() ? theme().accent : theme().textMuted}>{props.focused() ? <b>{focusNote().status}</b> : focusNote().status}</text>
            </Show>
            <Show when={focusNote().key}>
              <box backgroundColor={props.focused() ? theme().accent : theme().textMuted} paddingLeft={1} paddingRight={1}><text selectable={false} wrapMode="none" fg={theme().background}>{focusNote().key}</text></box>
            </Show>
            <text selectable={false} wrapMode="none" fg={props.focused() ? theme().text : theme().textMuted}>{focusNote().label}</text>
          </box>
          <KeyHints theme={theme()} click={props.rt.input.click} width={props.shape().width - 4 - focusNote().cells - 2} keep={1} keys={hints()} />
        </box>}>
          <text selectable={false} wrapMode="none" fg={colorOf(theme(), props.note().variant)}>{truncateCells(plain(glyphs(), props.note().text), props.shape().width - 4, glyphs().ellipsis)}</text>
        </Show>
      </box>
    </DesignBox>
    <DockEdge shape={props.shape} drag={props.drag} onLit={setEdgeLit} />
  </box>
}

// One tab's screen, row by row as runs of one look; a row unchanged since it was last drawn (its
// version, the cursor on it, the colors and the width the same) keeps its runs.
function Pane(props) {
  const rows = createMemo(() => {
    props.terms.tick()
    const shown = props.terminal
    const cursor = shown.screen.cursor
    const at = props.cursor() && !shown.scroll && cursor.visible && shown.status === "running" ? cursor : undefined
    const colors = props.palette()
    const width = props.grid().cols
    return shown.screen.view(shown.scroll).slice(0, props.grid().rows).map((row, y) => {
      const column = at && y === at.y ? at.x : undefined
      const known = props.cache.get(row)
      if (known && known.version === row.version && known.column === column && known.colors === colors && known.width === width) return known.runs
      const runs = runsOf(row, width, column).map((run) => ({ text: run.text, look: cellLook(shown.screen.styleOf(run.style), colors, { cursor: run.cursor }) }))
      props.cache.set(row, { version: row.version, column, colors, width, runs })
      return runs
    })
  })
  return <box flexDirection="column" width={props.grid().cols} flexShrink={0}>
    <Index each={rows()}>{(runs) => <text wrapMode="none" height={1}><For each={runs()}>{(run) =>
      <span style={{ fg: run.look.fg, bg: run.look.bg, bold: run.look.bold, italic: run.look.italic, underline: run.look.underline, strikethrough: run.look.strike }}>{run.text}</span>}</For></text>}</Index>
  </box>
}
