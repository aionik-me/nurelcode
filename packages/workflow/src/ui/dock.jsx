/** @jsxImportSource @opentui/solid */
import { For, Show, createSignal } from "solid-js"
import { SIDES, dockStep } from "./dock-model.js"

// What the docked panels (the terminal and the Files panel) share on screen: their state with its
// side and sizes kept in the runtime's store, the drags that resize them, the buttons that snap,
// zoom and hide them, the edge toward the chat that is dragged, and, while two share a strip, the
// divider between them or the row of tabs above them. Where they sit is ./dock-model.js.

// A docked panel's state: open, holding the keys, zoomed, its side and a size for each side, the
// side and sizes kept under nurel.<name>.side and nurel.<name>.sizes. step(action, fits) runs one of
// dockStep's commands; size(side, size) sets a side's size, which keep() stores once it settles.
export function createDock({ rt, name, side = "right" }) {
  const [state, setState] = createSignal({ open: false, focused: false, full: false, side: rt.prefs.get(`nurel.${name}.side`, side), sizes: rt.prefs.get(`nurel.${name}.sizes`, {}) })
  return {
    state,
    step(action, fits) {
      if (SIDES.includes(action)) rt.prefs.set(`nurel.${name}.side`, action)
      setState((dock) => dockStep(dock, action, fits))
    },
    size: (at, size) => setState((dock) => ({ ...dock, sizes: { ...dock.sizes, [at]: size }, full: false })),
    keep: () => rt.prefs.set(`nurel.${name}.sizes`, state().sizes),
  }
}

// Dragging a dock's inner edge (or the divider between two docks) resizes it: a press there starts,
// each move (wherever it lands first: the full-screen layer, the edge or the dock itself) gives
// to(point) the cell it reached, and the value it maps to (a size or a share, in twentieths) goes to
// onSize when it changes; the release keeps it. A move with no button held ends a drag whose
// release came before the layer was drawn.
export function dockDrag({ value, to, onSize, onDone }) {
  const [active, setActive] = createSignal(false)
  const end = (event) => {
    if (!active()) return
    event?.stopPropagation?.()
    setActive(false)
    onDone()
  }
  return {
    active, end,
    start: (event) => { event.stopPropagation?.(); setActive(true) },
    move: (event) => {
      if (!active()) return
      if (event.type === "move") return end(event)
      event.stopPropagation?.()
      const next = to({ x: event.x, y: event.y })
      if (next !== undefined && next !== value()) onSize(next)
    },
  }
}

// While an edge is dragged this layer lies over the whole screen, above the other panels, and takes
// the pointer, so a drag across the chat stays the dock's.
export function DockDragLayer(props) {
  return <box position="absolute" left={0} top={0} width="100%" height="100%" zIndex={200}
    onMouseDrag={props.drag.move} onMouseMove={props.drag.move} onMouseUp={props.drag.end} onMouseDown={props.drag.end} />
}

// The edge toward the chat: a press there starts a drag that resizes the dock; pointed at, it says
// so through onLit, and the dock's border lights up.
export function DockEdge(props) {
  const edge = () => {
    const shape = props.shape()
    if (shape.side === "bottom") return { left: 0, top: 0, width: shape.width, height: 1 }
    return { left: shape.side === "left" ? shape.width - 1 : 0, top: 0, width: 1, height: shape.height }
  }
  return <Show when={!props.shape().full}>
    <box position="absolute" left={edge().left} top={edge().top} width={edge().width} height={edge().height} zIndex={5}
      onMouseDown={props.drag.start} onMouseDrag={props.drag.move} onMouseUp={props.drag.end} onMouseOver={() => props.onLit(true)} onMouseOut={() => props.onLit(false)} />
  </Show>
}

// The line between two panels splitting a strip (a row beside the chat, a column below it): a press
// on it starts a drag that moves it; pointed at or dragged, it lights up.
export function DockDivider(props) {
  const [lit, setLit] = createSignal(false)
  const line = () => {
    const border = props.glyphs().border
    const corner = props.divider().side === "bottom" ? border.v : border.h
    return { topLeft: corner, topRight: corner, bottomLeft: corner, bottomRight: corner, horizontal: border.h, vertical: border.v, leftT: corner, rightT: corner, topT: corner, bottomT: corner, cross: corner }
  }
  return <box position="absolute" left={props.divider().x} top={props.divider().y} width={props.divider().width} height={props.divider().height} zIndex={95}
    border={[props.divider().side === "bottom" ? "left" : "top"]} borderColor={lit() || props.drag.active() ? props.theme().accent : props.theme().border} customBorderChars={line()}
    onMouseDown={props.drag.start} onMouseDrag={props.drag.move} onMouseUp={props.drag.end} onMouseOver={() => setLit(true)} onMouseOut={() => setLit(false)} />
}

// The row of tabs over two panels sharing one place, the one shown lit; a click on a tab, or the
// other's own key (hint), shows it with the keys.
export function DockTabs(props) {
  const active = (id) => props.tabs().active === id
  return <box position="absolute" left={props.tabs().x} top={props.tabs().y} width={props.tabs().width} height={1} zIndex={props.tabs().full ? 115 : 95}
    flexDirection="row" backgroundColor={props.theme().backgroundPanel}>
    <For each={props.tabs().ids}>{(id, index) =>
      <box flexDirection="row" flexShrink={0} onMouseUp={props.click(() => props.onPick(id))}>
        <Show when={index() > 0}><text selectable={false} wrapMode="none" fg={props.theme().border}>{props.glyphs().border.v}</text></Show>
        <box paddingLeft={1} paddingRight={1} backgroundColor={active(id) ? props.theme().backgroundElement : undefined}>
          <text selectable={false} wrapMode="none" fg={active(id) ? props.theme().primary : props.theme().textMuted}>{active(id) ? <b>{props.labels[id]}</b> : props.labels[id]}</text>
        </box>
      </box>}</For>
    <box flexGrow={1} />
    <Show when={props.hint()}><box flexShrink={0} paddingRight={1}><text selectable={false} wrapMode="none" fg={props.theme().textMuted}>{props.hint()}</text></box></Show>
  </box>
}

// The dock's buttons: a side to snap to (the current one lit), zoom, and hide.
export function DockButtons(props) {
  const icons = () => props.glyphs().ascii ? { left: "<", right: ">", bottom: "v", full: "^", close: "x" } : { left: "◧", right: "◨", bottom: "⬓", full: "▣", close: "✕" }
  return <box flexDirection="row" flexShrink={0}>
    <For each={["left", "right", "bottom"]}>{(side) =>
      <box flexShrink={0} paddingLeft={1} onMouseUp={props.click(() => props.onSnap(side))}>
        <text selectable={false} wrapMode="none" fg={props.shape().side === side && !props.shape().full ? props.theme().primary : props.theme().textMuted}>{icons()[side]}</text>
      </box>}</For>
    <box flexShrink={0} paddingLeft={1} onMouseUp={props.click(() => props.onZoom())}>
      <text selectable={false} wrapMode="none" fg={props.shape().full ? props.theme().primary : props.theme().textMuted}>{icons().full}</text>
    </box>
    <box flexShrink={0} paddingLeft={1} paddingRight={1} onMouseUp={props.click(() => props.onHide())}>
      <text selectable={false} wrapMode="none" fg={props.theme().textMuted}>{icons().close}</text>
    </box>
  </box>
}

// The keys after the leader that work the dock, alike in every docked panel: arrows (or h l b) snap,
// up or z zooms, [ ] step the size, , . move the divider between two panels sharing a strip, e
// swaps them, q hides. Returns the action for a key, or undefined.
export function dockChord(name, props) {
  const actions = { left: () => props.onSnap("left"), h: () => props.onSnap("left"), right: () => props.onSnap("right"), l: () => props.onSnap("right"),
    down: () => props.onSnap("bottom"), b: () => props.onSnap("bottom"), up: () => props.onZoom(), z: () => props.onZoom(),
    "[": () => props.onSize(-1), "]": () => props.onSize(1), ",": () => props.onSplit(-1), ".": () => props.onSplit(1), e: () => props.onSwap(), q: () => props.onHide() }
  return Object.hasOwn(actions, name) ? actions[name] : undefined
}

// The hints for those split keys while the panel shares its place: the divider's (it moves up or
// down beside the chat, left or right below it) and the swap; tabs only swap.
export function splitHints(props, chord) {
  const shape = props.shape()
  if (!shape.shared) return []
  const swap = [chord("e"), "swap", () => props.onSwap()]
  if (shape.shared === "tabs") return [swap]
  const [back, ahead] = shape.side === "bottom" ? ["left", "right"] : ["up", "down"]
  return [[chord(","), `divider ${back}`, () => props.onSplit(-1)], [chord("."), `divider ${ahead}`, () => props.onSplit(1)], swap]
}
