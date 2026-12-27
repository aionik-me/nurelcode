/** @jsxImportSource @opentui/solid */
import { Index, Show, createEffect, createMemo, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { cellWidth, padCells, truncateCells } from "./cells.js"
import { miniGlyph, oneCell } from "./avatars.js"
import { dialogRows, dialogSize } from "./detail-model.js"
import { TUI_DIALOG_WIDTH } from "../engine/ui.js"
import { Avatar, plain, tintOf } from "./blocks.jsx"
import { WELCOME_TEAM } from "./welcome-model.js"

// The welcome a first launch opens with, before anything is set up: NurelCode's team, each role
// with its avatar moving as it does at work, its icon and what it does; a terminal too short for
// the avatars lists the roles one a line, each with its moving one-cell glyph. Enter or next goes
// on (onContinue); Esc, which the runtime's dialog takes, skips. next says what comes after.
const PAD = 3
// Themes load a moment after launch; until then the welcome draws in the default theme's shapes.
const FALLBACK = { glyphs: { ascii: false, ellipsis: "…", logo: "◢◤" } }
// The text beside an avatar of up to 7 cells and the gap after it.
const AVATAR = 9
// A short terminal's list: each title padded to the longest and a space.
const TITLE = Math.max(...WELCOME_TEAM.map((item) => cellWidth(item.title))) + 1

export function Welcome(props) {
  const theme = () => props.rt.colors
  const design = () => props.design() ?? FALLBACK
  const glyphs = () => design().glyphs
  const dimensions = useTerminalDimensions()
  const depth = props.rt.dialog.depth()
  const alive = { value: true }
  onCleanup(() => { alive.value = false })
  const scroll = { box: undefined }
  // The runtime resets the size on every replace, and openDialog sets its widest right after this
  // mounts, so the size that leaves a margin follows a microtask later, and on each resize.
  const size = createMemo(() => dialogSize(dimensions().width))
  createEffect(() => {
    const next = size()
    queueMicrotask(() => { if (alive.value && props.rt.dialog.depth() === depth) props.rt.dialog.resize(next) })
  })
  const width = () => Math.max(20, Math.min(TUI_DIALOG_WIDTH[size()], dimensions().width - 2) - PAD * 2 - 1)
  const columns = () => width() >= 76 ? 2 : 1
  const cardWidth = () => columns() === 1 ? width() : Math.floor((width() - 2) / 2)
  const grid = createMemo(() => Array.from({ length: Math.ceil(WELCOME_TEAM.length / columns()) }, (_, i) => WELCOME_TEAM.slice(i * columns(), (i + 1) * columns())))
  // A card is as tall as its avatar or its title over its wrapped line, whichever is taller.
  const roomy = createMemo(() => {
    const card = Math.max(3, 1 + Math.ceil(Math.max(...WELCOME_TEAM.map((item) => cellWidth(item.line))) / Math.max(1, cardWidth() - AVATAR)))
    return grid().length * (card + 1) - 1 <= dialogRows(dimensions().height)
  })
  const fit = (text, cells) => truncateCells(plain(glyphs(), text), Math.max(0, cells), glyphs().ellipsis)
  onCleanup(props.rt.input.overlay((event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super || event.shift) return
    const actions = { return: props.onContinue, up: () => scroll.box?.scrollBy(-1), down: () => scroll.box?.scrollBy(1) }
    if (!Object.hasOwn(actions, event.name)) return
    event.preventDefault()
    event.stopPropagation()
    actions[event.name]()
  }, () => props.rt.dialog.depth() === depth))
  return <box paddingLeft={PAD} paddingRight={PAD} gap={1}>
    <box flexDirection="row" flexShrink={0}>
      <text wrapMode="none" fg={theme().primary}><b>{fit(`${glyphs().logo ?? FALLBACK.glyphs.logo} Welcome to NurelCode`, width() - 10)}</b></text>
      <box flexGrow={1} />
      <box flexShrink={0} onMouseUp={() => props.rt.dialog.close()}><text fg={theme().textMuted}>esc skip</text></box>
    </box>
    <text wrapMode="word" flexShrink={0} fg={theme().textMuted}>{plain(glyphs(), `Meet your team: main plans, coders build, code reviewers check each change, and the council advises when you ask with /council. ${props.next}`)}</text>
    <scrollbox ref={(box) => { scroll.box = box }} maxHeight={dialogRows(dimensions().height)} scrollX={false}
      contentOptions={{ minHeight: 0 }} wrapperOptions={{ flexGrow: 0 }} viewportOptions={{ flexGrow: 0 }}
      verticalScrollbarOptions={{ trackOptions: { backgroundColor: theme().backgroundPanel, foregroundColor: theme().borderActive } }}>
      <Show when={roomy()} fallback={<box flexDirection="column" flexShrink={0}>
        <Index each={WELCOME_TEAM}>{(item, index) => <text wrapMode="none">
          <span style={{ fg: tintOf(theme(), item().color) }}>
            <b>{`${miniGlyph(item().activity, props.tick() + index * 3, { ascii: glyphs().ascii, tier: glyphs().tier, fit: glyphs().fit, icon: item().icon, spinner: glyphs().spinner })} ${padCells(plain(glyphs(), item().title), TITLE, glyphs().ellipsis)}`}</b></span>
          <span style={{ fg: theme().text }}>{fit(item().line, width() - TITLE - 2)}</span>
        </text>}</Index>
      </box>}>
        <box flexDirection="column" gap={1} flexShrink={0}>
          <Index each={grid()}>{(line, row) => <box flexDirection="row" gap={2} flexShrink={0}>
            <Index each={line()}>{(item, column) => <box flexDirection="row" gap={2} width={cardWidth()} flexShrink={0}>
              {/* Each avatar starts a few frames after the one before, so the team does not move in step. */}
              <Avatar pack={item().pack} activity={item().activity} tick={() => props.tick() + (row * columns() + column) * 3} color={item().color}
                theme={theme()} design={design()} icon={item().icon} />
              <box flexDirection="column" flexGrow={1}>
                <text wrapMode="none">
                  <span style={{ fg: tintOf(theme(), item().color) }}><b>{fit(`${oneCell(item().icon, glyphs().tier ?? glyphs().ascii, glyphs().fit)} ${item().title}`, cardWidth() - AVATAR - cellWidth(item().tag) - 3)}</b></span>
                  <span style={{ fg: theme().textMuted }}>{` · ${item().tag}`}</span>
                </text>
                <text wrapMode="word" fg={theme().text}>{plain(glyphs(), item().line)}</text>
              </box>
            </box>}</Index>
          </box>}</Index>
        </box>
      </Show>
    </scrollbox>
    <box flexDirection="row" justifyContent="space-between" paddingBottom={1} flexShrink={0}>
      <text wrapMode="none" fg={theme().textMuted}>{fit("enter choose a theme · esc skip", width() - 12)}</text>
      <box paddingLeft={3} paddingRight={3} backgroundColor={theme().primary} onMouseUp={props.rt.input.click(props.onContinue)}>
        <text fg={theme().background}>next</text>
      </box>
    </box>
  </box>
}
