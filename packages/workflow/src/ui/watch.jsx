/** @jsxImportSource @opentui/solid */
import { Index, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { afterKey } from "./key-bindings.js"
import { useTerminalDimensions } from "@opentui/solid"
import { truncateCells } from "./cells.js"
import { watchRows, watchWindow, watchScroll, watchHeader } from "./watch-model.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"

// The live view of one agent: who it is and what it is on, then the tail of its session as it
// is written. It renders what it is given and reports the user's choices; the plugin reads the
// session and sends mail. Scrolled up, the view holds still and says when new output arrives.
const KIND_COLOR = { reasoning: "textMuted", text: "text", user: "info", note: "textMuted", error: "error", sent: "accent" }
const TOOL_COLOR = { pending: "textMuted", running: "warning", completed: "success", error: "error" }

export function WatchScreen(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const dimensions = useTerminalDimensions()
  const [anchor, setAnchor] = createSignal()
  const retrying = () => props.missing() && (props.target().mail || props.target().kind === "audit")
  const header = createMemo(() => watchHeader({ card: props.card(), target: props.target(), state: props.state() }))
  const width = () => Math.max(10, dimensions().width - 4)
  // Rows inside the live box: the terminal less the header 3, the summary line, the banners that
  // show, the key hints and the box border 2. Scrolled up, the last row says what is below.
  const room = () => Math.max(2, dimensions().height - 3 - 1 - (props.waiting() ? 1 : 0) - (props.note() ? 1 : 0) - 1 - 2)
  const height = () => anchor() ? room() - 1 : room()
  const rows = createMemo(() => watchRows(props.lines(), width(), glyphs().ellipsis))
  const view = createMemo(() => watchWindow(rows(), height(), anchor()))
  const fit = (text, cells) => truncateCells(plain(glyphs(), text), Math.max(0, cells), glyphs().ellipsis)
  // The runtime's own key commands run before a plugin's keyboard handlers and take some keys
  // (the page keys scroll the hidden chat), so this view takes every key first, unless a
  // dialog is open above it, and no key reaches the chat or its commands. Esc goes back at once;
  // other actions run after their key (afterKey).
  const life = { gone: false }
  onCleanup(() => { life.gone = true })
  const later = afterKey(() => !life.gone && props.rt.dialog.depth() === 0)
  const keys = (event) => {
    if (props.rt.dialog.depth() > 0) return
    event.preventDefault()
    event.stopPropagation()
    if (event.ctrl || event.meta || event.super) return
    const page = Math.max(1, room() - 2)
    const moves = { up: -1, down: 1, pageup: -page, pagedown: page, home: -Infinity }
    if (Object.hasOwn(moves, event.name)) return setAnchor(watchScroll(rows(), room() - 1, anchor(), moves[event.name]))
    if (event.name === "end") return setAnchor(undefined)
    if (event.name === "escape") return props.onBack()
    const actions = { m: props.onMessage, w: () => props.waiting() && props.onAnswer() }
    if (actions[event.name]) later(actions[event.name])
  }
  onCleanup(props.rt.input.prepend({ key: keys }))
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <DesignBox design={props.design()} theme={theme()} direction="row" height={3} gap={2} shrink={0}>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().primary}><b>{`${glyphs().logo} NURELCODE`}</b></text>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>watching</text>
      <text selectable={false} wrapMode="none" fg={theme().text}><b>{fit(header().title, dimensions().width - 48)}</b></text>
      <box flexGrow={1} />
      <box flexShrink={0} onMouseUp={props.rt.input.click(() => props.onBack())}><text selectable={false} wrapMode="none" fg={theme().textMuted}>esc back</text></box>
    </DesignBox>
    <box flexDirection="row" paddingLeft={1} paddingRight={1} gap={2} flexShrink={0}>
      <text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit(header().summary, dimensions().width - 30)}</text>
      <box flexGrow={1} />
      <text selectable={false} wrapMode="none" flexShrink={0} fg={props.error() ? theme().error : props.state() === "working" ? theme().warning : theme().textMuted}>
        {plain(glyphs(), props.missing() ? retrying() ? "waiting for session · retrying" : "this session isn't available here" : props.error() && rows().length ? "its session could not be read again" : header().state)}</text>
    </box>
    <Show when={props.waiting()}>
      <box paddingLeft={1} flexShrink={0} backgroundColor={theme().warning}>
        <text selectable={false} wrapMode="none" fg={theme().background}>{fit(`${props.waiting().agent} is waiting for you: ${props.waiting().what} · press w to answer in the chat`, dimensions().width - 2)}</text>
      </box>
    </Show>
    <DesignBox design={props.design()} theme={theme()} grow={1} color={theme().borderActive ?? theme().primary} title={plain(glyphs(), " LIVE ")}>
      <Show when={props.target().sessionID} fallback={<text fg={theme().textMuted}>{props.target().empty}</text>}>
        <Show when={rows().length} fallback={<text fg={props.error() ? theme().error : theme().textMuted}>
          {retrying() ? "Waiting for the runtime to show this session. Retrying…" : props.missing() ? `This session isn't available here: ${props.error()}. It was removed, or belongs to another project folder.`
            : props.error() ? `The runtime could not read this session: ${props.error()}` : props.state() === "empty" ? "Its session has no messages yet." : "Reading its session…"}</text>}>
          <Index each={rows().slice(view().start, view().end)}>{(row) => <Show when={row().kind === "tool"}
            fallback={<text wrapMode="none" fg={colorOf(theme(), KIND_COLOR[row().kind] ?? "text")}>{plain(glyphs(), row().text)}</text>}>
            <text wrapMode="none" fg={theme().text}><span style={{ fg: colorOf(theme(), TOOL_COLOR[row().status] ?? "textMuted") }}>{plain(glyphs(), row().head)}</span>{plain(glyphs(), row().summary)}<span style={{ fg: colorOf(theme(), TOOL_COLOR[row().status] ?? "textMuted") }}>{plain(glyphs(), row().tail)}</span></text>
          </Show>}</Index>
        </Show>
        <box flexGrow={1} />
        <Show when={anchor()}>
          <text selectable={false} wrapMode="none" fg={view().fresh ? theme().warning : theme().textMuted}>{plain(glyphs(), view().fresh ? "↓ new output below · End follows it" : `↓ ${view().below} more below · End follows the newest`)}</text>
        </Show>
      </Show>
    </DesignBox>
    <Show when={props.note()}>
      <box paddingLeft={1} flexShrink={0}><text selectable={false} wrapMode="none" fg={colorOf(theme(), props.note().variant)}>{fit(props.note().text, dimensions().width - 2)}</text></box>
    </Show>
    <box paddingLeft={1} flexShrink={0}>
      <KeyHints theme={theme()} click={props.rt.input.click} width={dimensions().width - 2} keep={1} keys={[[plain(glyphs(), "↑↓"), "scroll"], ["pgup pgdn", "page"],
        ["end", "follow"], ...(props.target().mail ? [["m", "message", () => props.onMessage()]] : []), ["esc", "back", () => props.onBack()]]} />
    </box>
  </box>
}
