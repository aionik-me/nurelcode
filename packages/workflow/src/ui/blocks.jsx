/** @jsxImportSource @opentui/solid */
import { For, createMemo, createSignal } from "solid-js"
import { truncateCells, cellWidth, asciiText } from "./cells.js"
import { avatarFrame } from "./avatars.js"
import { symbolFor } from "./glyph-tiers.js"
import { mix, sparkCells, gaugeCells, sweepOffset, chartLines, toneRuns, legible, ground, boxTitle, torchTone } from "./paint.js"
import { torchLit } from "../design.js"

// Interactive blocks take the engine's selection-aware `click` factory.
// The building blocks of Mission control and the sidebar. They draw with the active design's
// glyphs and the runtime theme's colors; an agent color is a theme token name or #rrggbb.
export const colorOf = (theme, value) => typeof value === "string" && !value.startsWith("#") ? theme[value] ?? theme.primary : value ?? theme.text

// A color drawn as a mark on the theme's background (avatars, graph nodes, gauges): moved
// toward the text color when it would not read there, light theme or dark.
export const tintOf = (theme, value) => legible(colorOf(theme, value), ground(theme), theme.text)

// Text an ASCII design shows in plain ASCII; other designs show it as the terminal can draw it
// (src/design.js fitDesign), each symbol it lacks replaced.
export const plain = (glyphs, text) => glyphs.ascii ? asciiText(text) : glyphs.fit ? glyphs.fit.text(text) : text

// A provider slot or model glyph from the design; a state nothing measured reads "?".
export const slotGlyph = (glyphs, state) => ({ busy: glyphs.slot.busy, reading: glyphs.slot.read, free: glyphs.slot.free })[state] ?? "?"

// A provider's mark and theme color, by its state (src/providers-view.js) or health: filled when it
// answered its last check, a dotted ring while it is checked or loads its model, a cross when it did
// not answer, a hollow ring when nothing asked it (PROVIDERS keys them under its list).
export const healthMark = (glyphs, health) => ["up", "ready"].includes(health) ? [symbolFor(glyphs, "●", "+"), "success"]
  : ["down", "unreachable"].includes(health) ? [symbolFor(glyphs, "✕", "x"), "error"]
    : ["loading", "connecting", "standby"].includes(health) ? [symbolFor(glyphs, "◌", "~"), "warning"] : [symbolFor(glyphs, "○", "?"), "textMuted"]

// A framed box in the design's border; selected, in its selected border. Its top edge carries the
// title in the design's banner ends and its battlements (boxTitle), laid out for the box's width once
// the runtime has measured it. Given the clock's tick, a selected box of a torch-lit design
// (torchLit: full motion only) flickers in the theme's warm tones.
export function DesignBox(props) {
  const [width, setWidth] = createSignal(0)
  const border = () => props.selected ? props.design.glyphs.selected ?? props.design.glyphs.border : props.design.glyphs.border
  const color = () => props.color ?? props.theme.border
  // The runtime calls onSizeChange on the box itself, after each layout that changes its size.
  return <box border borderColor={props.selected && props.tick && torchLit(props.design) ? torchTone(props.theme, color(), props.tick()) : color()}
    title={boxTitle(props.design.glyphs, width(), props.title)} titleAlignment="left" onSizeChange={function () { setWidth(this.width) }}
    customBorderChars={{ topLeft: border().tl, topRight: border().tr, bottomLeft: border().bl, bottomRight: border().br,
      horizontal: border().h, vertical: border().v, leftT: border().lt, rightT: border().rt, topT: border().h, bottomT: border().h, cross: border().h }}
    backgroundColor={props.background} width={props.width} height={props.height} minHeight={props.minHeight} flexGrow={props.grow} flexShrink={props.shrink ?? 1}
    flexDirection={props.direction ?? "column"} alignItems={props.align} paddingLeft={props.padding ?? 1} paddingRight={props.padding ?? 1} gap={props.gap ?? 0} onMouseUp={props.onMouseUp}>
    {props.children}
  </box>
}

export function Sparkline(props) {
  const cells = createMemo(() => sparkCells(props.values, props.design.glyphs.spark))
  const color = () => tintOf(props.theme, props.color)
  return <text selectable={false} wrapMode="none">
    <For each={cells()}>{(cell) => <span style={{ fg: mix(props.theme.textMuted, color(), 0.35 + 0.65 * cell.level) }}>{cell.glyph}</span>}</For>
  </text>
}

export function Gauge(props) {
  const cells = () => gaugeCells(props.fraction, props.width)
  return <text selectable={false} wrapMode="none">
    <span style={{ fg: tintOf(props.theme, props.color) }}>{props.design.glyphs.bar.on.repeat(cells().on)}</span>
    <span style={{ fg: props.theme.textMuted }}>{props.design.glyphs.bar.off.repeat(cells().off)}</span>
  </text>
}

// The reading indicator: a block bouncing across the bar, since the prompt's total size is
// unknown until generation starts.
export function Sweep(props) {
  const offset = () => sweepOffset(props.tick(), props.width)
  const bar = () => props.design.glyphs.bar
  return <text selectable={false} wrapMode="none">
    <span style={{ fg: props.theme.textMuted }}>{bar().off.repeat(offset())}</span>
    <span style={{ fg: tintOf(props.theme, props.color ?? "info") }}>{bar().on.repeat(3)}</span>
    <span style={{ fg: props.theme.textMuted }}>{bar().off.repeat(Math.max(0, props.width - offset() - 3))}</span>
  </text>
}

export function Chart(props) {
  const lines = createMemo(() => chartLines(props.values, props.width, props.height, props.design.glyphs.chart))
  return <box flexDirection="column">
    <For each={lines()}>{(line) => <text selectable={false} wrapMode="none" fg={tintOf(props.theme, props.color)}>{line}</text>}</For>
  </box>
}

export function Chip(props) {
  return <box backgroundColor={props.background ?? props.theme.backgroundElement} paddingLeft={1} paddingRight={1} flexShrink={0} onMouseUp={props.onClick ? props.click(props.onClick) : undefined}>
    <text selectable={false} wrapMode="none" fg={props.background ? colorOf(props.theme, props.color) : legible(colorOf(props.theme, props.color), props.theme.backgroundElement, props.theme.text)}>{truncateCells(props.text, props.max ?? 40, props.design?.glyphs.ellipsis)}</text>
  </box>
}

export function Avatar(props) {
  const frame = createMemo(() => avatarFrame(props.pack, props.activity, props.tick(), { ascii: props.design.glyphs.ascii, tier: props.design.glyphs.tier, fit: props.design.glyphs.fit, icon: props.icon, custom: props.custom }))
  const tones = createMemo(() => {
    const color = tintOf(props.theme, props.color)
    return { d: mix(props.theme.textMuted, color, 0.35), b: color, h: mix(color, props.theme.text, 0.3) }
  })
  return <box flexDirection="column" flexShrink={0} onMouseUp={props.onClick ? props.click(props.onClick) : undefined}>
    <For each={frame().rows}>{(row, index) => <text selectable={false} wrapMode="none">
      <For each={toneRuns(row, frame().tones[index()])}>{(run) => <span style={{ fg: tones()[run.tone] }}>{run.text}</span>}</For>
    </text>}</For>
  </box>
}

// Hints that do not fit the width are dropped from the end of the leading ones; the last
// `keep` hints (help and back) always show.
export function KeyHints(props) {
  const shown = createMemo(() => {
    const keep = props.keep ?? 1
    const costs = props.keys.map(([key, label]) => cellWidth(key) + 3 + cellWidth(label) + 2)
    const room = (props.width ?? Infinity) - costs.slice(-keep).reduce((sum, cost) => sum + cost, 0)
    const ends = costs.map((_, i) => costs.slice(0, i + 1).reduce((sum, cost) => sum + cost, 0))
    return [...props.keys.slice(0, -keep).filter((_, i) => ends[i] <= room), ...props.keys.slice(-keep)]
  })
  return <box flexDirection="row" gap={2} flexShrink={0}>
    <For each={shown()}>{([key, label, action]) => <box flexDirection="row" gap={1} onMouseUp={action ? props.click(action) : undefined}>
      <box backgroundColor={props.theme.textMuted} paddingLeft={1} paddingRight={1}><text selectable={false} wrapMode="none" fg={props.theme.background}>{key}</text></box>
      <text selectable={false} wrapMode="none" fg={props.theme.textMuted}>{label}</text>
    </box>}</For>
  </box>
}

// A row of tabs; the active one is filled. hint says how to switch with keys.
export function Tabs(props) {
  const theme = props.theme
  return <box flexDirection="row" gap={1} paddingLeft={1} height={1}>
    <For each={props.names}>{(name, index) => <box backgroundColor={props.active() === index() ? theme().primary : theme().backgroundElement} paddingLeft={1} paddingRight={1}
      onMouseUp={props.click(() => props.onPick(index()))}>
      <text selectable={false} wrapMode="none" fg={props.active() === index() ? theme().background : theme().textMuted}>{name}</text>
    </box>}</For>
    <text selectable={false} wrapMode="none" fg={theme().textMuted}>{props.hint ?? " [ ] switch"}</text>
  </box>
}
