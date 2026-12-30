/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { Portal } from "@opentui/solid"
import { wrapCells } from "./cells.js"

// Preview only. Editing the buffer here would let Enter submit a partial and
// could overwrite the user's typed draft, pasted images or undo history.
export function TalkTranscript(props) {
  const editor = props.editor
  if (editor.isDestroyed || !editor.parent) return
  const parent = editor.parent
  const [width, setWidth] = createSignal(editor.width)
  const [occupied, setOccupied] = createSignal(Boolean(editor.plainText))
  const resize = () => setWidth(editor.width)
  editor.on("resize", resize)
  onCleanup(() => editor.off("resize", resize))
  onCleanup(props.rt.input.onEditorChange(editor, () => setOccupied(Boolean(editor.plainText))))
  const rows = createMemo(() => wrapCells(props.text(), width() - 2).slice(-2))
  // Leave a cell for the cursor. Restore the runtime's own hint only if
  // it hasn't already replaced ours when the prompt changed modes.
  createEffect(() => {
    if (occupied() || editor.isDestroyed) return
    // Keep the hint mounted across caption updates. Restoring and rewriting
    // it on every partial transcript makes the prompt flash.
    let previous = editor.placeholder
    let preview
    createEffect(() => {
      if (editor.isDestroyed) return
      if (editor.placeholder !== preview) previous = editor.placeholder
      preview = " " + rows().at(-1)
      if (editor.placeholder !== preview) editor.placeholder = preview
    })
    onCleanup(() => {
      if (!editor.isDestroyed && editor.placeholder === preview) editor.placeholder = previous
    })
  })
  // Longer captions and speech over an existing draft share the prompt's
  // layout, immediately above the editable line.
  const above = () => occupied() ? rows().join("\n") : rows().slice(0, -1).join("\n")
  return <Show when={above()}>
    <Portal mount={parent} ref={box => parent.insertBefore(box, editor)}>
      <text fg={props.rt.colors.textMuted} wrapMode="none" selectable={false}>{above()}</text>
    </Portal>
  </Show>
}

// Keep suggestions outside the actual prompt. Only Add brief writes a draft.
export function AdvisorCard(props) {
  const editor = props.editor
  if (editor.isDestroyed || !editor.parent) return
  const parent = editor.parent
  const [width, setWidth] = createSignal(editor.width)
  const resize = () => setWidth(editor.width)
  editor.on("resize", resize)
  onCleanup(() => editor.off("resize", resize))
  const rows = (text, count) => {
    const lines = wrapCells(text ?? "", width() - 4)
    return lines.length <= count ? lines.join("\n") : lines.slice(0, count).join("\n") + "…"
  }
  const colors = props.rt.colors
  return <Portal mount={parent} ref={box => parent.insertBefore(box, editor)}>
    <box flexDirection="column" paddingLeft={1} border={["left"]} borderColor={colors.primary}>
      <text fg={colors.primary} wrapMode="none"><b>● ADVISOR</b> · {props.advice()?.warning || (props.advice()?.missed ? "Audio gaps · verify notes" : "Listening · suggestions only")}</text>
      <Show when={props.advice()?.heard}>
        <text fg={colors.textMuted} wrapMode="none">{rows("Heard  " + props.advice()?.heard, 1)}</text>
      </Show>
      <Show when={props.advice()?.brief}>
        <text fg={colors.textMuted} wrapMode="none">{rows("Brief  " + props.advice()?.brief, 2)}</text>
      </Show>
      <Show when={props.advice()?.say}>
        <text fg={colors.text} wrapMode="none"><b>{rows(props.advice()?.say, 4)}</b></text>
        <Show when={props.advice()?.source}>
          <text fg={colors.primary} wrapMode="none">{props.advice()?.source}</text>
        </Show>
      </Show>
    </box>
  </Portal>
}
