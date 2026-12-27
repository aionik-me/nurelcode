/** @jsxImportSource @opentui/solid */
import { Index, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { cellWidth, padCells, truncateCells } from "./cells.js"
import { oneCell } from "./avatars.js"
import { dialogRows, dialogSize } from "./detail-model.js"
import { TUI_DIALOG_WIDTH } from "../engine/ui.js"
import { Avatar, Chip, Gauge, KeyHints, DesignBox, Sparkline, colorOf, plain, tintOf } from "./blocks.jsx"

// The details of one agent or task as cards: who it is and its state on top, then sections of
// labelled rows, gauges and chips. It renders the view model view(now) returns and reports the
// user's choices: an agent's actions (actions(), as [key, label]: the same as on its Mission
// control card) by key or click, and a digit or click opens one of its tasks.
const PAD = 3
const LABEL = 13
// Themes load a moment after launch; until then the dialog draws in the default theme's shapes.
const FALLBACK = { glyphs: { ascii: false, ellipsis: "…", bar: { on: "▰", off: "▱" }, spark: [..."▁▂▃▄▅▆▇█"],
  border: { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│", lt: "├", rt: "┤" } } }

export function DetailDialog(props) {
  const theme = () => props.rt.colors
  const design = () => props.design() ?? FALLBACK
  const glyphs = () => design().glyphs
  const dimensions = useTerminalDimensions()
  const depth = props.rt.dialog.depth()
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 5000)
  const alive = { value: true }
  onCleanup(() => { alive.value = false; clearInterval(timer) })
  const view = createMemo(() => props.view(now()))
  const [expanded, setExpanded] = createSignal(false)
  const scroll = { box: undefined }
  const close = () => props.rt.dialog.close()
  // The runtime resets the size on every replace, and openDialog sets its widest right after
  // this mounts, so the size that leaves a margin follows a microtask later, and on each resize.
  const size = createMemo(() => dialogSize(dimensions().width))
  createEffect(() => {
    const next = size()
    queueMicrotask(() => { if (alive.value && props.rt.dialog.depth() === depth) props.rt.dialog.resize(next) })
  })
  // Beside the 3-row avatar, the title, two header lines and the agent's actions take a row more.
  const rows = () => Math.max(3, dialogRows(dimensions().height) - Math.max(0, view().header.lines.length + (props.actions?.().length ? 1 : 0) - 2))
  // Inside the runtime's box (its size, at most the terminal less 2): our padding and the scrollbar.
  const width = () => Math.max(20, Math.min(TUI_DIALOG_WIDTH[size()], dimensions().width - 2) - PAD * 2 - 1)
  const columns = () => width() >= 76 ? 2 : 1
  const grid = createMemo(() => Array.from({ length: Math.ceil(view().sections.length / columns()) }, (_, i) => view().sections.slice(i * columns(), (i + 1) * columns())))
  const cardWidth = (count) => count === 1 ? width() : Math.floor((width() - 2) / 2)
  const recent = () => view().sections.find((section) => section.key === "recent")?.rows.filter((row) => row.kind === "task").map((row) => row.id) ?? []
  const more = () => view().sections.some((section) => section.rows.some((row) => row.kind === "findings" && row.more))
  const fit = (text, cells) => truncateCells(plain(glyphs(), text), Math.max(0, cells), glyphs().ellipsis)
  const chipsWidth = (chips) => chips.reduce((sum, chip) => sum + cellWidth(plain(glyphs(), chip.text)) + 3, 0)
  // An agent's action (its live view, its settings, turning it off or on) runs once the dialog has
  // closed, after this key or click is handled.
  const run = (key) => { close(); setTimeout(() => props.onAction(key), 0) }
  onCleanup(props.rt.input.overlay((event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super || event.shift) return
    const page = Math.max(1, rows() - 1)
    // A task opens once this key cannot reach it.
    const actions = {
      ...Object.fromEntries((props.actions?.() ?? []).map(([key]) => [key, () => run(key)])),
      m: more() ? () => setExpanded((value) => !value) : undefined,
      return: close,
      up: () => scroll.box?.scrollBy(-1), down: () => scroll.box?.scrollBy(1), pageup: () => scroll.box?.scrollBy(-page), pagedown: () => scroll.box?.scrollBy(page),
      home: () => scroll.box?.scrollTo(0), end: () => scroll.box?.scrollTo(scroll.box.scrollHeight),
    }
    const task = /^[1-9]$/.test(event.name ?? "") && props.onTask ? recent()[Number(event.name) - 1] : undefined
    const action = task ? () => setTimeout(() => props.onTask(task), 0) : Object.hasOwn(actions, event.name) ? actions[event.name] : undefined
    if (!action) return
    event.preventDefault()
    event.stopPropagation()
    action()
  }, () => props.rt.dialog.depth() === depth))
  const StateChip = (chip) => <Chip text={plain(glyphs(), chip.text)} max={28} theme={theme()} design={design()}
    color={chip.filled ? "background" : chip.tone} background={chip.filled ? tintOf(theme(), chip.tone) : undefined} />
  const Row = (row) => {
    const cells = () => row.width
    const item = () => row.item
    const meter = () => `${item().text}${item().note ? ` · ${item().note}` : ""}`
    return <Switch>
      <Match when={item().kind === "title"}>
        <box height={1} onMouseUp={item().task && props.onTask ? props.rt.input.click(() => props.onTask(item().task)) : undefined}>
          <text wrapMode="none" fg={theme().text}><b>{fit(item().text, cells())}</b></text>
        </box>
      </Match>
      <Match when={item().kind === "chips"}>
        <box flexDirection="row" gap={1} height={1}>
          <Index each={item().chips}>{(chip) => <StateChip {...chip()} />}</Index>
          <text wrapMode="none" fg={theme().textMuted}>{fit(item().note ?? "", cells() - chipsWidth(item().chips))}</text>
        </box>
      </Match>
      <Match when={item().kind === "pair"}>
        <text wrapMode="none"><span style={{ fg: theme().textMuted }}>{padCells(plain(glyphs(), item().label), LABEL, glyphs().ellipsis)}</span><span style={{ fg: colorOf(theme(), item().tone) }}>{fit(item().value, cells() - LABEL)}</span></text>
      </Match>
      <Match when={item().kind === "gauge" || item().kind === "spark"}>
        <box flexDirection="row" height={1}>
          <text wrapMode="none" fg={theme().textMuted}>{padCells(plain(glyphs(), item().label), LABEL, glyphs().ellipsis)}</text>
          {/* Rows are kept by position: a refresh that puts another kind of row here can be read once by
              this branch before it switches, so spark values are read defensively. */}
          <Show when={item().kind === "spark"} fallback={<Show when={item().fraction !== undefined}>
            <Gauge theme={theme()} design={design()} width={Math.max(4, Math.min(16, cells() - LABEL - cellWidth(meter()) - 1))} fraction={item().fraction} color={item().tone} />
            <text> </text>
          </Show>}>
            <Sparkline values={(item().values ?? []).slice(-Math.max(4, Math.min(24, cells() - LABEL - cellWidth(meter()) - 1)))} design={design()} theme={theme()} color="primary" />
            <text> </text>
          </Show>
          <text wrapMode="none" fg={colorOf(theme(), item().kind === "spark" ? "text" : item().fraction === undefined ? "textMuted" : "text")}>
            {fit(meter(), cells() - LABEL)}</text>
        </box>
      </Match>
      <Match when={item().kind === "text"}>
        <text wrapMode="word" fg={colorOf(theme(), item().tone)}>{plain(glyphs(), item().text)}</text>
      </Match>
      <Match when={item().kind === "findings"}>
        <box flexDirection="column">
          <text wrapMode="none" fg={theme().textMuted}>findings</text>
          <text wrapMode="word" fg={theme().text}>{plain(glyphs(), expanded() ? item().full : item().preview)}</text>
          <Show when={item().more}>
            <box flexDirection="row" gap={1} height={1}>
              <Chip text={expanded() ? "fewer" : "more"} color="secondary" theme={theme()} design={design()} click={props.rt.input.click} onClick={() => setExpanded((value) => !value)} />
              <text wrapMode="none" fg={theme().textMuted}>or m</text>
            </box>
          </Show>
        </box>
      </Match>
      <Match when={item().kind === "task"}>
        <box flexDirection="row" height={1} onMouseUp={props.onTask ? props.rt.input.click(() => props.onTask(item().id)) : undefined}>
          <text wrapMode="none"><span style={{ fg: theme().textMuted }}>{`${item().index} `}</span><span style={{ fg: colorOf(theme(), item().tone) }}>{plain(glyphs(), "● ")}</span><span style={{ fg: theme().text }}>{fit(item().title, cells() - 5 - cellWidth(item().state))}</span></text>
          <box flexGrow={1} />
          <text wrapMode="none" fg={colorOf(theme(), item().tone)}>{plain(glyphs(), item().state)}</text>
        </box>
      </Match>
    </Switch>
  }
  // The header's text beside an avatar of up to 7 cells.
  const headerWidth = () => width() - 9
  return <box paddingLeft={PAD} paddingRight={PAD} gap={1}>
    <box flexDirection="row" gap={2} flexShrink={0}>
      <Avatar pack={view().header.pack} custom={view().header.custom} activity={view().header.activity} tick={props.tick ?? (() => 0)} color={view().header.color}
        theme={theme()} design={design()} icon={view().header.icon} />
      <box flexDirection="column" flexGrow={1}>
        <box flexDirection="row" gap={1} height={1}>
          <text wrapMode="none" flexShrink={0} fg={tintOf(theme(), view().header.color)}>
            <b>{fit(`${oneCell(view().header.icon, glyphs().tier ?? glyphs().ascii, glyphs().fit)} ${view().header.title}`, headerWidth() - chipsWidth(view().header.chips) - 5)}</b></text>
          <Index each={view().header.chips}>{(chip) => <StateChip {...chip()} />}</Index>
          <box flexGrow={1} />
          <box flexShrink={0} onMouseUp={() => close()}><text fg={theme().textMuted}>esc</text></box>
        </box>
        <Index each={view().header.lines}>{(line) => <text wrapMode="none" fg={colorOf(theme(), line().tone)}>{fit(line().text, headerWidth())}</text>}</Index>
        {/* The agent's actions sit beside it: on 1.19.3 the footer, which the scroll area pushes to the dialog's bottom edge, did not take their clicks. */}
        <Show when={props.actions?.().length}>
          <KeyHints theme={theme()} click={props.rt.input.click} width={headerWidth()} keys={props.actions().map(([key, label]) => [key, label, () => run(key)])} />
        </Show>
      </box>
    </box>
    <scrollbox ref={(box) => { scroll.box = box }} maxHeight={rows()} scrollX={false}
      contentOptions={{ minHeight: 0 }} wrapperOptions={{ flexGrow: 0 }} viewportOptions={{ flexGrow: 0 }}
      verticalScrollbarOptions={{ trackOptions: { backgroundColor: theme().backgroundPanel, foregroundColor: theme().borderActive } }}>
      <box flexDirection="column" gap={1} flexShrink={0}>
        <Index each={view().notes}>{(note) => <text wrapMode="word" fg={colorOf(theme(), note().tone)}>{plain(glyphs(), note().text)}</text>}</Index>
        <Index each={grid()}>{(line) => <box flexDirection="row" gap={2} flexShrink={0}>
          <Index each={line()}>{(section) => <DesignBox design={design()} theme={theme()} title={plain(glyphs(), ` ${section().title} `)} width={cardWidth(line().length)} shrink={0}>
            <Index each={section().rows}>{(item) => <Row item={item()} width={cardWidth(line().length) - 4} />}</Index>
          </DesignBox>}</Index>
        </box>}</Index>
      </box>
    </scrollbox>
    <box flexDirection="row" justifyContent="space-between" paddingBottom={1} flexShrink={0}>
      <KeyHints theme={theme()} click={props.rt.input.click} width={width() - 9} keys={[...(more() ? [["m", `${expanded() ? "fewer" : "more"} findings`, () => setExpanded((value) => !value)]] : []),
        ...(recent().length ? [[recent().length > 1 ? `1-${recent().length}` : "1", "open a task"]] : []), [plain(glyphs(), "↑↓"), "scroll"]]} />
      <box paddingLeft={3} paddingRight={3} backgroundColor={theme().primary} onMouseUp={() => close()}>
        <text fg={theme().background}>ok</text>
      </box>
    </box>
  </box>
}
