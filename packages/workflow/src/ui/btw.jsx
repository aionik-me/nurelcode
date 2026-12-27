/** @jsxImportSource @opentui/solid */
import { For, Show, createEffect, onCleanup } from "solid-js"
import { truncateCells, cellWidth, wrapCells } from "./cells.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"
import { btwKey } from "./council-model.js"

// The /btw side panel docked beside the chat: each question, where it stands and its answer as
// it streams, newest last. It only reports the user's choice; main's session is never touched
// from here except by send.
const STATUS_COLOR = { waiting: "textMuted", answering: "primary", answered: "success", refused: "error" }

export function BtwPanel(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const view = { scroll: undefined, leader: false }
  createEffect(() => {
    if (!props.focused() || props.rt.dialog.depth() > 0) { props.toggleKey.reset(); view.leader = false }
  })
  const later = (action) => setTimeout(action, 0)
  const actions = { talk: props.onTalk, send: props.onSend, ask: props.onAsk, council: props.onCouncil, pin: props.onPin, close: props.onClose }
  // Prepended, so while focused it sees a key before the runtime's commands; btwKey decides which
  // keys it takes (none while unfocused, never a Ctrl, Meta or Super combination).
  const keys = (event) => {
    if (!props.focused() || props.rt.dialog.depth() > 0) return
    const afterLeader = view.leader
    view.leader = props.rt.input.leader(event)
    // Let the runtime run the complete configured toggle, including a plain key or a sequence
    // whose prefix is not the runtime's leader; no partial sequence may become a panel action.
    if (props.toggleKey(event)) return
    const key = btwKey(event, { focused: props.focused(), dialog: props.rt.dialog.depth() > 0, leader: view.leader, afterLeader })
    if (!key.take) return
    event.preventDefault()
    event.stopPropagation()
    if (key.scroll) return view.scroll?.scrollBy(key.scroll)
    // Closing (Esc or x) gives the chat the keys at once, while its key is handled: a key after it
    // in the same read is the chat's, never the closing panel's (s would send its answer to main).
    if (event.name === "escape" && props.talk()) return props.onInterrupt()
    if (key.action === "close") return actions.close()
    if (key.action) later(actions[key.action])
  }
  onCleanup(props.rt.input.prepend({ key: keys }))
  const latest = () => props.entries().at(-1)?.view
  const focusHint = () => {
    const hint = `${props.toggleLabel ? `${props.toggleLabel} or ` : ""}click to use`
    return cellWidth(hint) + 4 <= props.width() ? hint : "click to use"
  }
  const localKey = (key) => props.toggleKey.starts({ name: key, ctrl: false, meta: false, shift: false, super: false }) ? "" : key
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().backgroundPanel}>
    <DesignBox design={props.design()} theme={theme()} grow={1} color={props.focused() ? theme().borderActive ?? theme().primary : theme().border}
      title={plain(glyphs(), ` /btw${props.pinned() ? " · pinned" : ""} `)} background={theme().backgroundPanel}>
      <box flexDirection="row" flexShrink={0}>
        <text selectable={false} wrapMode="none" flexShrink={1} fg={colorOf(theme(), STATUS_COLOR[latest()?.status])}>{truncateCells(plain(glyphs(), latest()?.label ?? ""), Math.max(0, props.width() - 4 - (props.focused() ? 0 : cellWidth(focusHint()) + 2)), glyphs().ellipsis)}</text>
        <box flexGrow={1} />
        <Show when={!props.focused()}><text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{focusHint()}</text></Show>
      </box>
      <box flexDirection="row" flexShrink={0}>
        <box onMouseUp={props.rt.input.click(props.onTalk)} flexShrink={0}>
          <text fg={theme().background} bg={props.talk() ? theme().error : theme().primary}><b>{props.talk() ? " ■ End Talk " : " 🎙 Talk "}</b></text>
        </box>
        <text wrapMode="none" fg={theme().textMuted}> {props.talk()?.phase ?? "t · ask on a copy of Main"}</text>
      </box>
      <Show when={props.talk()?.caption}>{caption => <text fg={theme().text} flexShrink={0}>{wrapCells(caption(), props.width() - 5).slice(-3).join("\n")}</text>}</Show>
      <scrollbox ref={(scroll) => { view.scroll = scroll }} flexGrow={1} scrollY scrollX={false} stickyScroll stickyStart="bottom">
        <For each={props.entries()}>{(entry, index) => <box flexDirection="column" flexShrink={0} paddingBottom={1}>
          <text fg={theme().text}><b>Q:</b> {entry.question}</text>
          <Show when={index() < props.entries().length - 1 && entry.view.status !== "answered"}>
            <text selectable={false} fg={colorOf(theme(), STATUS_COLOR[entry.view.status])}>{plain(glyphs(), entry.view.label)}</text>
          </Show>
          <Show when={entry.view.answer} fallback={<text fg={theme().textMuted}>{entry.view.status === "refused" ? "No answer." : "The answer appears here as it is written. Main's turn is untouched."}</text>}>
            <text fg={theme().text}>{entry.view.answer}</text>
          </Show>
        </box>}</For>
      </scrollbox>
      <Show when={props.note()}>
        <text selectable={false} wrapMode="none" flexShrink={0} fg={colorOf(theme(), props.note().variant)}>{truncateCells(plain(glyphs(), props.note().text), props.width() - 4, glyphs().ellipsis)}</text>
      </Show>
      <KeyHints theme={theme()} click={props.rt.input.click} width={props.width() - 4} keep={1}
        keys={[[localKey("s"), "send to main", props.onSend], [localKey("a"), "ask more", props.onAsk], [localKey("p"), props.pinned() ? "unpin" : "pin", props.onPin], [props.toggleLabel, "chat", props.onLeave],
          [localKey("c"), "ask the council", props.onCouncil], [localKey("x"), "close", props.onClose]]} />
    </DesignBox>
  </box>
}
