/** @jsxImportSource @opentui/solid */
import { Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { cellWidth, truncateCells } from "./cells.js"
import { dialogRows, dialogSize } from "./detail-model.js"
import { TUI_DIALOG_WIDTH } from "../engine/ui.js"
import { Avatar, plain, tintOf } from "./blocks.jsx"
import { optionLine, optionStrip, pickerLayout, pickerRows, stepChoice } from "./avatar-picker-model.js"

// The team's avatars over the Themes list, drawn in the theme being previewed and
// moving as they do at work, so the user sees them before choosing (TeamPreview); and the avatar
// picker (AvatarPicker), where ↑↓ picks who and ←→ what they wear, saved at once (onChoose), and a
// click picks the row, arrow or option drawn under the pointer. Both take the rows of
// src/ui/avatar-picker-model.js, and its layout for the dialog's width.
// Themes load a moment after launch; until then these draw in the default theme's shapes.
const FALLBACK = { glyphs: { ascii: false, ellipsis: "…", back: "◀", head: "▶" } }
// The widest avatar; a preview column puts it over a name of up to 10 cells.
const AVATAR = 7
const COLUMN = 10

export function TeamPreview(props) {
  const theme = () => props.rt.colors
  const design = () => props.design() ?? FALLBACK
  const dimensions = useTerminalDimensions()
  const layout = createMemo(() => pickerLayout(Math.min(TUI_DIALOG_WIDTH.xlarge, dimensions().width - 2)))
  const shown = createMemo(() => {
    const fit = Math.max(1, Math.floor((layout().room + 2) / (COLUMN + 2)))
    const team = props.team()
    // One column gives way to the count of those that do not fit.
    return team.length > fit ? { rows: team.slice(0, fit - 1), more: team.length - fit + 1 } : { rows: team, more: 0 }
  })
  // A short terminal keeps its rows for the list.
  return <Show when={dimensions().height >= 28}><box paddingLeft={layout().pad} paddingRight={layout().pad} paddingTop={1} flexDirection="column" flexShrink={0}>
    <box flexDirection="row" gap={2} flexShrink={0}>
      {/* Each avatar starts a few frames after the one before, so the team does not move in step. */}
      <Index each={shown().rows}>{(row, index) => <box flexDirection="column" width={COLUMN} flexShrink={0}>
        {/* A row may carry its own design: the glyph choice shows one avatar in each tier. */}
        <Avatar pack={row().pack} custom={row().custom} activity={row().activity} tick={() => props.tick() + index * 3} color={row().color} theme={theme()} design={row().design ?? design()} icon={row().icon} />
        <text wrapMode="none" fg={tintOf(theme(), row().color)}>{truncateCells(plain(design().glyphs, row().title), COLUMN, design().glyphs.ellipsis)}</text>
      </box>}</Index>
      <Show when={shown().more > 0}><text wrapMode="none" fg={theme().textMuted}>{`+${shown().more}`}</text></Show>
    </box>
  </box></Show>
}

export function AvatarPicker(props) {
  const theme = () => props.rt.colors
  const design = () => props.design() ?? FALLBACK
  const glyphs = () => design().glyphs
  const dimensions = useTerminalDimensions()
  const depth = props.rt.dialog.depth()
  const alive = { value: true }
  onCleanup(() => { alive.value = false })
  // The runtime resets the size on every replace, and openDialog sets its widest right after this
  // mounts, so the size that leaves a margin follows a microtask later, and on each resize.
  const size = createMemo(() => dialogSize(dimensions().width))
  createEffect(() => {
    const next = size()
    queueMicrotask(() => { if (alive.value && props.rt.dialog.depth() === depth) props.rt.dialog.resize(next) })
  })
  const layout = createMemo(() => pickerLayout(Math.min(TUI_DIALOG_WIDTH[size()], dimensions().width - 2)))
  const width = () => layout().room
  // The selected row by key, so a list that changes under it (a council read late) keeps it.
  const [selected, setSelected] = createSignal()
  const rows = () => props.targets()
  // A row is as tall as its avatar, with a line between rows; those around the selected one show.
  const room = () => Math.max(1, Math.floor((dialogRows(dimensions().height) + 1) / 4))
  const view = createMemo((previous) => pickerRows(rows(), selected(), previous.first, room()), { first: 0 })
  const at = () => view().at
  const row = () => rows()[at()]
  // The selected row also shows options beside its own, as many as fit; they hold still while
  // its current one is among them.
  const gallery = () => layout().gallery
  const strip = createMemo((previous) => row() ? optionStrip(row(), gallery(), previous) : undefined)
  const step = (target, by) => props.onChoose(target, stepChoice(target, by))
  // A click acts on the row drawn where it was pressed, found again by its key when the action runs.
  const press = (target, action) => (event) => {
    const key = target().key
    props.rt.input.click(() => {
      setSelected(key)
      const now = rows().find((item) => item.key === key)
      if (now && action) action(now)
    })(event)
  }
  const fit = (text, cells) => truncateCells(plain(glyphs(), text), Math.max(0, cells), glyphs().ellipsis)
  onCleanup(props.rt.input.overlay((event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super || event.shift) return
    const actions = { up: () => setSelected(rows()[Math.max(0, at() - 1)]?.key), down: () => setSelected(rows()[Math.min(rows().length - 1, at() + 1)]?.key),
      left: () => { if (row()) step(row(), -1) }, right: () => { if (row()) step(row(), 1) }, return: () => props.rt.dialog.close() }
    if (!Object.hasOwn(actions, event.name)) return
    event.preventDefault()
    event.stopPropagation()
    actions[event.name]()
  }, () => props.rt.dialog.depth() === depth))
  return <box paddingLeft={layout().pad} paddingRight={layout().pad} gap={1}>
    <box flexDirection="row" flexShrink={0}>
      <text wrapMode="none" fg={theme().text}><b>{fit("Avatars", width() - 10)}</b></text>
      <box flexGrow={1} />
      <box flexShrink={0} onMouseUp={() => props.rt.dialog.close()}><text fg={theme().textMuted}>esc</text></box>
    </box>
    <text wrapMode="word" flexShrink={0} fg={theme().textMuted}>{plain(glyphs(), "Who wears which avatar, shown as each moves at work. A choice is saved at once; choose again to undo it.")}</text>
    <box flexDirection="column" gap={1} flexShrink={0}>
      <Index each={view().rows}>{(target, index) => {
        const mine = () => view().first + index === at()
        // The arrows keep their cells whatever the option's name (src/ui/avatar-picker-model.js optionLine).
        const line = () => optionLine(plain(glyphs(), target().options.find((option) => option.choice === target().choice)?.label ?? target().choice ?? ""), layout().text, glyphs())
        return <box flexDirection="row" gap={2} flexShrink={0} onMouseUp={press(target)}>
          <box width={AVATAR} flexShrink={0}>
            <Avatar pack={target().pack} custom={target().custom} activity={target().activity} tick={() => props.tick() + index * 3} color={target().color} theme={theme()} design={design()} icon={target().icon} />
          </box>
          <box flexDirection="column" width={layout().text} flexShrink={0}>
            {/* The marker, the title and " · " with the tag, which gives way first in a narrow dialog. */}
            <text wrapMode="none">
              <span style={{ fg: mine() ? theme().primary : theme().text }}>{mine() ? (glyphs().ascii ? "> " : "› ") : "  "}</span>
              <span style={{ fg: tintOf(theme(), target().color) }}><b>{fit(target().title, layout().text - 5 - Math.min(cellWidth(target().tag), Math.max(0, layout().text - 16)))}</b></span>
              <span style={{ fg: theme().textMuted }}>{` · ${fit(target().tag, Math.max(0, layout().text - 16))}`}</span>
            </text>
            <box flexDirection="row" flexShrink={0}>
              <box width={line().back.column} flexShrink={0} />
              <box width={line().back.width} flexShrink={0} onMouseUp={press(target, (now) => step(now, -1))}><text wrapMode="none" fg={mine() ? theme().primary : theme().textMuted}>{line().back.text}</text></box>
              <box width={line().name.width} flexShrink={0}><text wrapMode="none" fg={mine() ? theme().text : theme().textMuted}>{line().name.text}</text></box>
              <box width={line().head.width} flexShrink={0} onMouseUp={press(target, (now) => step(now, 1))}><text wrapMode="none" fg={mine() ? theme().primary : theme().textMuted}>{line().head.text}</text></box>
            </box>
          </box>
          <Show when={mine() && gallery() > 0}>
            <box flexDirection="row" gap={2} flexShrink={0}>
              {/* A click on an option wears it. */}
              <Index each={strip()?.options ?? []}>{(option) => <box width={AVATAR} flexShrink={0} onMouseUp={press(target, (now) => props.onChoose(now, option().choice))}>
                <Avatar pack={option().pack} custom={option().custom} activity={target().activity} tick={props.tick} color={option().current ? target().color : "textMuted"} theme={theme()} design={design()} icon={target().icon} />
              </box>}</Index>
            </box>
          </Show>
        </box>
      }}</Index>
    </box>
    <box flexDirection="row" justifyContent="space-between" paddingBottom={1} flexShrink={0}>
      <text wrapMode="none" fg={theme().textMuted}>{fit(`↑↓ who · ←→ avatar · enter done · ${at() + 1}/${rows().length}`, width() - 12)}</text>
      <box paddingLeft={3} paddingRight={3} backgroundColor={theme().primary} onMouseUp={props.rt.input.click(() => props.rt.dialog.close())}>
        <text fg={theme().background}>done</text>
      </box>
    </box>
  </box>
}
