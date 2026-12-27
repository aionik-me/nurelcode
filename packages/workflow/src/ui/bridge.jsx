/** @jsxImportSource @opentui/solid */
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { afterKey } from "./key-bindings.js"
import { useTerminalDimensions } from "@opentui/solid"
import { truncateCells, padCells } from "./cells.js"
import { windowOf } from "./layout.js"
import { BRIDGE_KIND_COLOR, bridgeColumns, bridgeConversation } from "./bridge-model.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"

// The bridge screen (src/bridge.js): the conversation with the external peer on the left, the
// selected message and the tasks reported to the peer on the right. It draws what it is given and
// reports what the user asks for; keys are ignored while a dialog is open above it.
export function BridgeScreen(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const dimensions = useTerminalDimensions()
  const data = () => props.data()
  const rows = createMemo(() => data().settings ? bridgeConversation(data().messages, data().settings, data().state) : [])
  const [picked, setPicked] = createSignal()
  const selected = () => { const found = rows().findIndex((row) => row.number === picked()); return found < 0 ? rows().length - 1 : found }
  const row = () => rows()[selected()]
  const columns = createMemo(() => bridgeColumns(dimensions().width))
  const listWidth = () => columns().list
  const sideWidth = () => columns().side
  const room = () => Math.max(3, dimensions().height - 3 - 1 - (props.note() ? 1 : 0) - 2)
  const shown = createMemo(() => windowOf(rows().length, selected(), room()))
  const move = (delta) => rows().length && setPicked(rows()[Math.max(0, Math.min(rows().length - 1, selected() + delta))].number)
  const life = { gone: false }
  onCleanup(() => { life.gone = true })
  const later = afterKey(() => !life.gone && props.rt.dialog.depth() === 0)
  onCleanup(props.rt.input.overlay((event) => {
    if (props.rt.dialog.depth() > 0) return
    // Drawn over the chat, which keeps its draft: every key stops here, and actions run after it
    // (afterKey). Esc and q go back at once: the keys after them in the same read are the chat's.
    event.preventDefault()
    event.stopPropagation()
    if (event.ctrl || event.meta || event.super) return
    if (event.name === "escape" || event.name === "q") return props.onBack()
    const actions = { up: () => move(-1), down: () => move(1),
      return: () => row() && props.onOpen(row()), w: () => props.onWrite(row()), o: () => props.onToggle(), s: () => props.onSetup() }
    if (actions[event.name]) later(actions[event.name])
  }, () => props.rt.dialog.depth() === 0))
  const settings = () => data().settings
  const head = () => !settings() ? "not set up: press s to connect main to an external model or harness"
    : [`${settings().as} ↔ ${settings().peers.join(", ")}`, settings().enabled === false ? "off" : "on", `merges ${settings().merge}`, settings().exchange].join(" · ")
  const tasks = () => Object.entries(data().state?.links ?? {})
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <DesignBox design={props.design()} theme={theme()} direction="row" height={3} gap={2} shrink={0}>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().primary}><b>{`${glyphs().logo} NURELCODE`}</b></text>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>bridge</text>
      <text selectable={false} wrapMode="none" fg={settings()?.enabled === false ? theme().textMuted : theme().text}>{truncateCells(plain(glyphs(), head()), Math.max(0, dimensions().width - 40), glyphs().ellipsis)}</text>
      <box flexGrow={1} />
      <box flexShrink={0} onMouseUp={props.rt.input.click(() => props.onBack())}><text selectable={false} wrapMode="none" fg={theme().textMuted}>esc back</text></box>
    </DesignBox>
    <box flexGrow={1} flexDirection="row" gap={1}>
      <DesignBox design={props.design()} theme={theme()} title=" Conversation " width={listWidth()}>
        <Show when={rows().length} fallback={<text selectable={false} fg={theme().textMuted}>{settings() ? "No messages yet. The peer posts to the exchange; main answers here." : "Press s to set up the bridge."}</text>}>
          <For each={rows().slice(shown().start, shown().end)}>{(item, index) => {
            const current = () => shown().start + index() === selected()
            return <box flexDirection="row" gap={1} backgroundColor={current() ? theme().backgroundElement : undefined}
              onMouseUp={props.rt.input.click(() => { setPicked(item.number); props.onOpen(item) })}>
              <text selectable={false} wrapMode="none" flexShrink={0} fg={item.unanswered ? theme().warning : theme().textMuted}>{padCells(`${item.unanswered ? "●" : " "}${item.number}`, 6)}</text>
              <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{padCells(item.inbound ? `${item.who} →` : `→ ${item.to}`, 14)}</text>
              <text selectable={false} wrapMode="none" flexShrink={0} fg={colorOf(theme(), BRIDGE_KIND_COLOR[item.kind])}>{padCells(item.kind, 20)}</text>
              <text selectable={false} wrapMode="none" fg={theme().text}>{truncateCells(plain(glyphs(), item.subject), Math.max(8, listWidth() - 46), glyphs().ellipsis)}</text>
            </box>
          }}</For>
        </Show>
      </DesignBox>
      <Show when={sideWidth() > 0}><box width={sideWidth()} flexDirection="column">
        <DesignBox design={props.design()} theme={theme()} title={row() ? ` #${row().number} ` : " Message "} grow={1}>
          <Show when={row()} fallback={<text selectable={false} fg={theme().textMuted}>Nothing selected.</text>}>
            <text selectable={false} wrapMode="none" fg={colorOf(theme(), BRIDGE_KIND_COLOR[row().kind])}>{truncateCells(`${row().kind}${row().refs ? ` · re ${row().refs}` : ""}${row().unanswered ? " · unanswered" : ""}`, sideWidth() - 4, glyphs().ellipsis)}</text>
            <text selectable={false} wrapMode="none" fg={theme().text}>{truncateCells(plain(glyphs(), row().subject), sideWidth() - 4, glyphs().ellipsis)}</text>
            <text selectable={false} fg={theme().textMuted}>{plain(glyphs(), (row().body ?? "").slice(0, 4000))}</text>
          </Show>
        </DesignBox>
        <DesignBox design={props.design()} theme={theme()} title=" Tasks reported to the peer " height={Math.min(8, tasks().length + 2)} shrink={0}>
          <Show when={tasks().length} fallback={<text selectable={false} fg={theme().textMuted}>None yet.</text>}>
            <For each={tasks()}>{([taskID, link]) => <text selectable={false} wrapMode="none" fg={theme().text}>{truncateCells(`${taskID.slice(0, 13)} for #${link.request}: ${link.reported ?? "starting"}`, sideWidth() - 4, glyphs().ellipsis)}</text>}</For>
          </Show>
        </DesignBox>
      </box></Show>
    </box>
    <Show when={props.note()}>
      <box paddingLeft={1}><text selectable={false} wrapMode="none" fg={colorOf(theme(), props.note().variant)}>{truncateCells(plain(glyphs(), props.note().text), dimensions().width - 2, glyphs().ellipsis)}</text></box>
    </Show>
    <box paddingLeft={1}>
      <KeyHints theme={theme()} click={props.rt.input.click} width={dimensions().width - 2} keep={2} keys={[["w", "write to the peer", () => props.onWrite(row())],
        ["o", settings()?.enabled === false ? "turn on" : "turn off", () => props.onToggle()], ["s", settings() ? "settings" : "set up", () => props.onSetup()],
        [plain(glyphs(), "⏎"), "open", () => row() && props.onOpen(row())], ["esc", "back", () => props.onBack()]]} />
    </box>
  </box>
}
