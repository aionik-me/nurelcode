/** @jsxImportSource @opentui/solid */
import { Index, Show, createEffect, createMemo, onCleanup } from "solid-js"
import { padCells, truncateCells } from "./cells.js"
import { colorOf, plain } from "./blocks.jsx"
import { channels } from "./paint.js"
import { blockPreview } from "./image-preview.js"
import { clearImageSequence, fitCells, imageSequence } from "./halfblock.js"
import { LABEL_CELLS, imageDetails, imageInfo, pictureStep, shotDetails, viewerLayout } from "./image-model.js"

// The one image viewer, used by the screenshots gallery (./screens.jsx) and the Files panel
// (./files.jsx): the picture fitted to its box (quadrant or half blocks, ./halfblock.js, or the
// terminal's own image protocol when it has one) and, for a screenshot, its record beside or below
// it, wherever the picture comes out larger (what was seen, asked and reported, the task, the
// review and the files its findings name), and for an image the image library keeps (props.entry(),
// src/image-library.js imageEntry) its id, caption, tags and versions, or why the library that would
// keep it cannot be read from here (an entry `unavailable`). Zoomed (props.zoom()), the
// picture takes the whole box. Both places take the same keys (imageActions): o full size, c copy,
// z zoom, t the task, e the library image's tags, ←→ frames, 1-9 a named file.

export function ImageView(props) {
  const theme = () => props.theme()
  const glyphs = () => props.glyphs()
  const fit = (text, cells) => truncateCells(plain(glyphs(), String(text ?? "")), Math.max(0, cells), glyphs().ellipsis)
  // The library's id and caption first: the id is what a message names the image by.
  const details = createMemo(() => [...imageDetails(props.entry?.()), ...shotDetails(props.record?.(), { findings: props.findings?.() })])
  const image = createMemo(() => {
    const source = props.image()
    if (!source?.bytes) return source
    return { ...source, info: imageInfo(source.bytes) }
  })
  const layout = createMemo(() => viewerLayout({ width: props.width(), height: props.height(), size: image()?.info, details: details(), zoom: props.zoom?.() }))
  const beside = () => layout().beside
  const previewWidth = () => layout().picture.columns
  const previewHeight = () => layout().picture.rows
  const background = () => channels(theme().background)
  // The real picture replaces the blocks only where the terminal draws it: Kitty's protocol takes
  // PNG, iTerm2's any format.
  const real = () => props.protocol && image()?.bytes && (props.protocol.protocol === "iterm" || image().info?.format === "PNG") ? props.protocol : undefined
  const cells = createMemo(() => {
    const source = image()
    if (real() || source?.info?.format !== "PNG") return undefined
    return blockPreview(source, { columns: previewWidth(), rows: previewHeight(), truecolor: props.truecolor, background: background(), blocks: props.blocks ?? "quadrant" })
  })
  const holder = { element: undefined, drawn: undefined }
  // Drawn after the renderer has painted the blank box, and again when it moves or resizes; taken
  // away when it closes, a dialog covers it or nothing drawable is selected (the terminal draws
  // pictures over text), so no picture is left over what is drawn next (pictureStep).
  createEffect(() => {
    const protocol = real()
    const source = image()
    const covered = props.covered?.() === true
    const size = protocol && source.info?.width ? fitCells(source.info.width, source.info.height, previewWidth(), previewHeight()) : undefined
    // One covered, drawn at another size (zoomed in or out) or with nothing drawable selected now
    // (one loading, failed or of a format the protocol cannot draw, or none left) goes at once,
    // before the renderer paints over its cells; one of the same size goes as its replacement is
    // drawn, so stepping through shots and frames does not flicker.
    if (pictureStep({ drawn: holder.drawn, wanted: size, covered }).clear) {
      props.write(clearImageSequence(props.protocol, holder.drawn))
      holder.drawn = undefined
    }
    if (!size || covered) return
    // The box's place is known once laid out, and the layout around it can move it without a
    // resize (a panel docked elsewhere, the details moving beside it): checked again while shown.
    const place = () => {
      const element = holder.element
      if (!element || element.isDestroyed) return
      const wanted = { x: element.x, y: element.y, columns: size.columns, rows: size.rows, bytes: source.bytes }
      const step = pictureStep({ drawn: holder.drawn, wanted })
      if (step.clear) props.write(clearImageSequence(protocol, holder.drawn))
      if (!step.draw) return
      props.write(imageSequence(source.bytes, protocol, wanted))
      holder.drawn = wanted
    }
    const timer = setTimeout(place, 60)
    const moves = setInterval(place, 250)
    onCleanup(() => { clearTimeout(timer); clearInterval(moves) })
  })
  onCleanup(() => { if (holder.drawn && props.protocol) props.write(clearImageSequence(props.protocol, holder.drawn)) })
  const caption = () => {
    const source = image()
    if (!source) return ""
    const size = source.info?.width ? `${source.info.width}×${source.info.height}` : ""
    return [props.label?.(), source.info?.format, size, real() ? "drawn by the terminal" : cells()?.rows ? `${props.truecolor ? "24-bit" : "256-color"} preview` : ""].filter(Boolean).join(" · ")
  }
  const message = () => {
    const source = image()
    if (!source) return "Nothing selected"
    if (source.loading) return "Reading…"
    if (source.error) return source.error
    if (cells()?.failure) return `Cannot preview it: ${cells().failure}. o opens it full size.`
    if (!real() && source.info?.format !== "PNG") return `${source.info?.format ?? "This file"} has no preview in a terminal without an image protocol: o opens it full size.`
    return ""
  }
  return <box flexDirection={beside() ? "row" : "column"} gap={beside() ? 1 : 0} width={props.width()} height={props.height()}>
    <box flexDirection="column" width={previewWidth()} height={previewHeight() + 1} flexShrink={0}>
      <box ref={(element) => { holder.element = element }} flexDirection="column" height={previewHeight()} flexShrink={0}>
        <Show when={cells()?.rows} fallback={<text wrapMode="word" fg={image()?.error || cells()?.failure ? theme().error : theme().textMuted}>{message()}</text>}>
          <Index each={cells().rows}>{(row) => <text selectable={false} wrapMode="none" height={1}>
            <Index each={row()}>{(run) => <span style={{ fg: run().fg, bg: run().bg }}>{run().text}</span>}</Index>
          </text>}</Index>
        </Show>
      </box>
      <text selectable={false} wrapMode="none" height={1} fg={theme().textMuted}>{fit(caption(), previewWidth())}</text>
    </box>
    <Show when={layout().details.height > 0}>
      <box flexDirection="column" width={layout().details.width} height={layout().details.height} flexShrink={0} overflow="hidden" border={beside() ? ["left"] : ["top"]} borderColor={theme().border} paddingLeft={beside() ? 1 : 0}>
        <Index each={details()}>{(line) => <box flexDirection="row" flexShrink={0}>
          <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{padCells(line().label, LABEL_CELLS)}</text>
          <text selectable={false} wrapMode={line().wrap ? "word" : "none"} flexGrow={1} fg={colorOf(theme(), line().tone)}>{line().wrap ? plain(glyphs(), line().text) : fit(line().text, layout().details.width - LABEL_CELLS - 2)}</text>
        </box>}</Index>
      </box>
    </Show>
  </box>
}

/**
 * The viewer's keys and their hints, the same wherever it shows: o opens the picture full size
 * (openLabel names what it does there), c copies where it is, z zooms it to the whole view and
 * back (zoomed()), t opens the shot's task, e edits the tags of the image library's image (entry(),
 * through onTags), ← → step through a shot's frames and 1-9 open a file the review's findings name,
 * at its line. Each callback may be missing, and then so is its key. run(event) handles a key and
 * says whether it was one.
 */
export function imageActions(props) {
  const refs = createMemo(() => shotDetails(props.record?.(), { findings: props.findings?.() }).filter((line) => line.ref).map((line) => line.ref))
  const frames = () => props.frames?.() ?? 1
  const keys = () => ({
    o: props.onOpen, c: props.onCopy, z: props.onZoom, t: props.record?.()?.task && props.onTask ? () => props.onTask(props.record().task) : undefined,
    e: props.entry?.()?.record && props.onTags ? () => props.onTags(props.entry().record) : undefined,
    left: frames() > 1 ? () => props.setFrame((props.frame() + frames() - 1) % frames()) : undefined,
    right: frames() > 1 ? () => props.setFrame((props.frame() + 1) % frames()) : undefined,
    ...Object.fromEntries(refs().map((ref, index) => [String(index + 1), props.onFile ? () => props.onFile(ref) : undefined])),
  })
  return {
    run(event, later = (action) => setTimeout(action, 0)) {
      if (event.ctrl || event.meta || event.super) return false
      const action = keys()[event.name]
      if (!action) return false
      later(action)
      return true
    },
    // Zoomed, Esc unzooms too (each place maps it), so the hint names both keys.
    hints: () => [["o", props.openLabel?.() ?? "full size", props.onOpen], ["c", props.copyLabel ?? "copy path", props.onCopy], [props.zoomed?.() ? "z esc" : "z", props.zoomed?.() ? "unzoom" : "zoom", props.onZoom],
      ...(frames() > 1 ? [[plain(props.glyphs(), "←→"), `frame ${props.frame() + 1}/${frames()}`]] : []),
      ...(keys().t ? [["t", "task", keys().t]] : []), ...(keys().e ? [["e", "tags", keys().e]] : []), ...(refs().length ? [[refs().length > 1 ? `1-${refs().length}` : "1", "open file"]] : [])].filter((hint) => hint[2] !== undefined || !["o", "c", "z", "z esc"].includes(hint[0])),
  }
}
