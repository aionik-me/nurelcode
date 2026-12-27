/** @jsxImportSource @opentui/solid */
import { Index, createMemo, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { notesView } from "./launch-notes-model.js"
import { colorOf, plain } from "./blocks.jsx"

// Launch notes (/notes): every note the launch has, by group, as notesView lays them out for the
// terminal now, scrolling between the title and the keys. notes and checking are accessors: the
// checks' notes join while it is open. Its keys act only while it is the dialog on top.
export function LaunchNotesDialog(props) {
  const rt = props.rt
  const dimensions = useTerminalDimensions()
  const depth = rt.dialog.depth()
  const view = { scroll: undefined }
  const layout = createMemo(() => notesView(props.notes(), { columns: dimensions().width, rows: dimensions().height, checking: props.checking(),
    glyph: (text) => plain(props.design()?.glyphs ?? {}, text) }))
  onCleanup(rt.input.overlay((event) => {
    if (event.defaultPrevented || rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super || event.shift) return
    const page = Math.max(1, layout().height - 1)
    const actions = { return: () => rt.dialog.close(), up: () => view.scroll?.scrollBy(-1), down: () => view.scroll?.scrollBy(1),
      pageup: () => view.scroll?.scrollBy(-page), pagedown: () => view.scroll?.scrollBy(page),
      home: () => view.scroll?.scrollTo(0), end: () => view.scroll?.scrollTo(view.scroll.scrollHeight) }
    if (!Object.hasOwn(actions, event.name)) return
    event.preventDefault()
    event.stopPropagation()
    actions[event.name]()
  }, () => rt.dialog.depth() === depth))
  return <box paddingLeft={2} paddingRight={2} gap={1}>
    <box flexDirection="row" justifyContent="space-between">
      <text fg={rt.colors.text}><b>Launch notes</b></text>
      <text fg={rt.colors.textMuted} onMouseUp={() => rt.dialog.close()}>esc</text>
    </box>
    <scrollbox ref={(scroll) => { view.scroll = scroll }} maxHeight={layout().height} scrollX={false}
      contentOptions={{ minHeight: 0 }} wrapperOptions={{ flexGrow: 0 }} viewportOptions={{ flexGrow: 0 }}
      verticalScrollbarOptions={{ trackOptions: { backgroundColor: rt.colors.backgroundPanel, foregroundColor: rt.colors.borderActive } }}>
      <box flexDirection="column" flexShrink={0}>
        {/* Each line is laid out to fit: none wraps again or runs under the scrollbar. */}
        <Index each={layout().lines}>{(line) => <text wrapMode="none" fg={colorOf(rt.colors, line().tone)}>{line().bold ? <b>{line().text}</b> : line().text || " "}</text>}</Index>
      </box>
    </scrollbox>
    <box flexDirection="row" justifyContent="space-between" paddingBottom={1}>
      <text fg={rt.colors.textMuted} wrapMode="none">{layout().footer}</text>
      <box paddingLeft={3} paddingRight={3} backgroundColor={rt.colors.primary} onMouseUp={() => rt.dialog.close()}>
        <text fg={rt.colors.background}>ok</text>
      </box>
    </box>
  </box>
}
