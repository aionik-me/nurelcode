/** @jsxImportSource @opentui/solid */
import { For, Show, createMemo, createSignal } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { padCells } from "./cells.js"
import { oneCell } from "./avatars.js"
import { DesignBox, colorOf, tintOf, plain } from "./blocks.jsx"
import { shortcutLayout } from "./home-model.js"

// The home screen below the runtime's prompt, drawn in the design's glyphs and the theme's colors.

// A dock reserves room only after the runtime adapter has actually reflowed the chat.
export function useHomeDimensions(reserved) {
  const dimensions = useTerminalDimensions()
  return createMemo(() => ({
    width: Math.max(0, dimensions().width - reserved().left - reserved().right),
    height: Math.max(0, dimensions().height - reserved().bottom),
  }))
}

// The team on one line (homeTeam): each agent's icon and name, and whether it is off or what it is
// doing; a click opens the agent, and the count of those that did not fit opens Mission control.
export function TeamLine(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  return <box flexDirection="row" gap={2}>
    <For each={props.team().shown}>{(agent) => <box onMouseUp={props.rt.input.click(() => props.onAgent(agent.id))}>
      <text selectable={false} wrapMode="none" fg={agent.on ? theme().text : theme().textMuted}>
        <span style={{ fg: agent.on ? tintOf(theme(), agent.color) : theme().textMuted }}>{oneCell(agent.icon, glyphs().tier ?? glyphs().ascii, glyphs().fit)}</span>
        {` ${plain(glyphs(), agent.title)}`}
        <span style={{ fg: colorOf(theme(), agent.stateColor) }}>{agent.state ? ` ${plain(glyphs(), agent.state)}` : ""}</span>
      </text>
    </box>}</For>
    <Show when={props.team().more}><box onMouseUp={props.rt.input.click(props.onMore)}>
      <text selectable={false} wrapMode="none" fg={theme().secondary}>{`+${props.team().more} more`}</text>
    </box></Show>
  </box>
}

// What NurelCode does, each with its command and key (shortcuts: [{ label, slash, key, run }]),
// clickable (one without run, a key to know, only shows): a bordered grid of fewer columns on a
// narrow terminal, one line of commands on a short one.
export function ShortcutPanel(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const layout = createMemo(() => shortcutLayout(props.shortcuts(), { columns: props.dimensions().width, rows: props.dimensions().height }))
  const [hovered, setHovered] = createSignal()
  return <>
    <Show when={layout().mode === "grid"}>
      <DesignBox design={props.design()} theme={theme()} title={` ${plain(glyphs(), "Shortcuts")} `} shrink={0}>
        <For each={layout().rows}>{(row) => <box flexDirection="row" gap={3}>
          <For each={row}>{(item, column) => <box flexDirection="row" gap={2} backgroundColor={hovered() === item.label ? theme().backgroundElement : undefined}
            onMouseOver={() => setHovered(item.run && item.label)} onMouseOut={() => setHovered(undefined)} onMouseUp={item.run && props.rt.input.click(item.run)}>
            <text selectable={false} wrapMode="none" fg={theme().text}>{padCells(plain(glyphs(), item.label), layout().widths[column()][0])}</text>
            <text selectable={false} wrapMode="none" fg={theme().secondary}>{padCells(item.slash, layout().widths[column()][1])}</text>
            <text selectable={false} wrapMode="none" fg={theme().textMuted}>{padCells(plain(glyphs(), item.key), layout().widths[column()][2])}</text>
          </box>}</For>
        </box>}</For>
      </DesignBox>
    </Show>
    <Show when={layout().mode === "line"}>
      <box flexDirection="row" gap={2} paddingLeft={2}>
        <For each={layout().items}>{(item) => <box onMouseUp={props.rt.input.click(item.run)}>
          <text selectable={false} wrapMode="none" fg={theme().secondary}>{item.slash}</text>
        </box>}</For>
      </box>
    </Show>
  </>
}
