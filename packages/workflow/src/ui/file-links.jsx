/** @jsxImportSource @opentui/solid */
import { For, Show, createSignal, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { colorOf, plain } from "./blocks.jsx"

// The Files panel's link panel (^d, ^u): what the link is for, the keys that reach it from the
// machine the user sits at, and its text to select (./file-links-model.js words them all). While it
// shows the terminal has the mouse, as in the Copy panel, so a drag selects a link or a command.
// run(action) carries out a way and resolves { text, variant } to show under the heading, if
// anything; pending is such an outcome of a way already under way as the panel opens (a manager
// link opening in a browser), status what shows until then.
export function FileLinkDialog(props) {
  const theme = props.theme
  const text = (value) => plain(props.glyphs(), value)
  const dimensions = useTerminalDimensions()
  const view = { scroll: undefined }
  const depth = props.rt.dialog.depth()
  const [status, setStatus] = createSignal(props.status)
  const show = (outcome) => void Promise.resolve(outcome).then((shown) => { if (shown) setStatus(shown) }, (error) => setStatus({ text: error.message, variant: "error" }))
  // The native dialog starts a quarter down the terminal. Below the heading the panel scrolls, so a
  // short terminal never cuts off its link, its command or its keys.
  const height = () => Math.max(3, Math.floor(dimensions().height * 0.75) - 4)
  onCleanup(props.rt.mouse.release())
  onCleanup(props.rt.input.overlay((event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super) return
    const scroll = { up: -1, down: 1, pageup: 1 - height(), pagedown: height() - 1 }[event.name]
    const way = props.panel.ways.find((item) => item[0] === event.name)
    if (!way && scroll === undefined && !["return", "home", "end"].includes(event.name)) return
    event.preventDefault()
    event.stopPropagation()
    if (scroll !== undefined) return view.scroll?.scrollBy(scroll)
    if (event.name === "home") return view.scroll?.scrollTo(0)
    if (event.name === "end") return view.scroll?.scrollTo(view.scroll.scrollHeight)
    if (!way) return props.rt.dialog.close()
    show(props.run(way[2]))
  }, () => props.rt.dialog.depth() === depth))
  if (props.pending) show(props.pending)
  return <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
    <box flexDirection="row" justifyContent="space-between">
      <text fg={theme().text}><b>{text(props.panel.title)}</b></text>
      <text fg={theme().textMuted}>esc</text>
    </box>
    <scrollbox ref={(scroll) => { view.scroll = scroll }} maxHeight={height()} scrollX={false}
      contentOptions={{ minHeight: 0 }} wrapperOptions={{ flexGrow: 0 }} viewportOptions={{ flexGrow: 0 }}
      verticalScrollbarOptions={{ trackOptions: { backgroundColor: theme().backgroundPanel, foregroundColor: theme().borderActive } }}>
      <box gap={1} flexShrink={0}>
        <Show when={status()}>{(shown) => <text fg={colorOf(theme(), shown().variant)} wrapMode="word">{text(shown().text)}</text>}</Show>
        <text fg={theme().textMuted} wrapMode="word">{text(props.panel.intro)}</text>
        <box flexDirection="column">
          <For each={props.panel.ways}>{(way) => <text wrapMode="word" fg={theme().text}><span style={{ fg: theme().primary }}><b>{way[0]}</b></span>{`  ${text(way[1])}`}</text>}</For>
        </box>
        <For each={props.panel.items}>{(item) => <box flexDirection="column">
          <text fg={theme().textMuted} wrapMode="none">{text(item.label)}</text>
          <text fg={theme().text} wrapMode="char">{item.text}</text>
        </box>}</For>
        <text fg={theme().textMuted} wrapMode="word">{text(props.panel.footer)}</text>
      </box>
    </scrollbox>
  </box>
}
