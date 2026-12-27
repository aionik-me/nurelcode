/** @jsxImportSource @opentui/solid */
import { For, Index, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { readFrame } from "./image-preview.js"
import { truncateCells, padCells, stripControl } from "./cells.js"
import { windowOf } from "./layout.js"
import { screenKeys } from "./key-bindings.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"
import { groupShots } from "../screenshots.js"
import { imageEntry } from "../image-library.js"
import { galleryRows, ago } from "./image-model.js"
import { ImageView, imageActions } from "./image-view.jsx"

// Full screen, for /screens: the screenshots agents took with the app view, reviewers' of the
// candidate they review among them (src/screenshots.js),
// grouped by task, then review round, newest first, beside the image viewer (./image-view.jsx)
// showing the selected shot and its record. ↑↓ choose a shot; the viewer's own keys (o full size,
// c copy, z zoom, t task, ←→ frames, 1-9 a file the review names) work here as in the Files panel;
// zoomed, the picture takes the whole view (no list, no record) until z or Esc. Enter shows the
// shot in the Files panel, g opens the review gallery's web page. Each frame is an image of the
// image library (props.library(), src/image-library.js): the viewer shows its id, caption, tags and
// versions, and e edits its tags (props.onTags). props.shots() is { list, read,
// error } and props.focus a task whose newest shot is selected first. props.shared() is the review
// gallery's network share while one runs (o then stops it); props.mac() says a Mac companion is
// connected (o opens the picture on the Mac, c copies its path there). Every key is taken while it
// shows, and only while no dialog is open above it.
export function ScreensScreen(props) {
  const dimensions = props.dimensions ?? useTerminalDimensions()
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const fit = (text, cells) => truncateCells(plain(glyphs(), stripControl(String(text ?? ""))), Math.max(0, cells), glyphs().ellipsis)
  const width = () => dimensions().width - 4
  const groups = createMemo(() => groupShots(props.shots().list, props.tasks()))
  const rows = createMemo(() => galleryRows(groups()))
  const positions = createMemo(() => new Map(rows().map((row, index) => [row.key, index])))
  const shotRows = createMemo(() => rows().filter((row) => row.kind === "shot"))
  const first = () => shotRows().find((row) => !props.focus || row.task?.id === props.focus) ?? shotRows()[0]
  const [selectedID, setSelectedID] = createSignal()
  const [frame, setFrame] = createSignal(0)
  const [zoomed, setZoomed] = createSignal(false)
  const selected = createMemo(() => rows()[positions().get(selectedID())] ?? first())
  const selectedShot = () => selected()?.shot
  const following = () => !positions().has(selectedID())
  const select = (step) => {
    const index = shotRows().indexOf(selected())
    const next = shotRows()[Math.max(0, Math.min(shotRows().length - 1, index + step))]
    if (next) setSelectedID(next.key)
  }
  // Follow incoming playthrough frames until the user chooses a shot or frame.
  // Ordinary captures still open at their first frame.
  createEffect(on(createMemo(() => selected()?.key), () => setFrame(0)))
  createEffect(() => { if (following() && selectedShot()?.pending) setFrame(selectedShot().frames.length - 1) })
  // The selected frame's bytes, read when the selection rests; a picture already read stays.
  const [image, setImage] = createSignal()
  createEffect(on(() => [selectedShot()?.id, frame(), selectedShot()?.frames.length], () => {
    const shot = selectedShot()
    const chosen = shot?.frames[Math.min(frame(), shot.frames.length - 1)]
    if (!chosen) return setImage(undefined)
    const previous = image()
    const same = previous?.bytes && previous.file === chosen.file
    if (!same) setImage({ loading: true, name: chosen.name, file: chosen.file })
    // Open immediately, but let rapid scrolling settle before reading another picture.
    const controller = new AbortController()
    const read = () => void readFrame(chosen, previous, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setImage(result) },
        (error) => { if (!controller.signal.aborted) setImage({ name: chosen.name, error: `Could not read ${chosen.name}: ${error.message}` }) })
    const timer = previous && !same ? setTimeout(read, 60) : undefined
    if (!timer) read()
    onCleanup(() => { clearTimeout(timer); controller.abort() })
  }))
  const findings = () => props.findingsOf(selectedShot())
  const entry = createMemo(() => imageEntry(props.library?.(), image()?.bytes))
  const viewer = imageActions({ glyphs, record: selectedShot, findings, entry, onTags: props.onTags, frames: () => selectedShot()?.frames.length ?? 1, frame,
    setFrame: (index) => { setSelectedID(selected()?.key); setFrame(index) },
    onOpen: () => selectedShot() && props.onOpen(selectedShot(), frame()), onCopy: () => selectedShot() && props.onCopy(selectedShot(), frame()),
    get copyLabel() { return props.ssh && !props.mac?.() ? "copy gallery URL" : "copy path" },
    openLabel: () => props.mac?.() ? "open on your Mac" : props.shared?.() ? "stop gallery share" : undefined, onTask: props.onTask, onFile: props.onFile,
    onZoom: () => setZoomed((value) => !value), zoomed })
  const actions = {
    "?": () => props.onKeys("Screens keys", hints()),
    up: () => select(-1), down: () => select(1), k: () => select(-1), j: () => select(1), home: () => select(-shotRows().length), end: () => select(shotRows().length),
    pageup: () => select(-5), pagedown: () => select(5), return: () => selectedShot() && props.onReveal(selectedShot(), frame()), g: () => props.onGallery(following() && !props.focus ? undefined : selectedShot()),
    l: () => setSelectedID(following() ? selected()?.key : undefined),
    r: () => props.onRefresh(), escape: () => zoomed() ? setZoomed(false) : props.onBack(),
  }
  onCleanup(screenKeys(props, actions, viewer))
  // Zoomed, the picture takes the counts' line too.
  const bodyHeight = () => Math.max(6, dimensions().height - 4 - (props.waiting?.() ? 1 : 0) - (props.note() ? 1 : 0) + (zoomed() ? 1 : 0))
  const listWidth = () => Math.max(30, Math.min(56, Math.floor(width() * 0.36)))
  const viewWidth = () => Math.max(20, width() - listWidth() - 3)
  // Keep mounted rows by key as the window moves. A single scroll then adds just the
  // incoming row, even when group headings move through the window.
  const visible = createMemo(() => {
    const span = windowOf(rows().length, positions().get(selected()?.key) ?? 0, bodyHeight() - 2)
    return rows().slice(span.start, span.end).map((row) => row.key)
  })
  const counts = () => {
    if (props.shots().error) return [`Could not read the screenshots: ${props.shots().error}`, "error"]
    if (!props.shots().read) return ["Reading the screenshots…", "textMuted"]
    const tasks = groups().filter((group) => group.task).length
    return [`${props.shots().list.length} screenshot${props.shots().list.length === 1 ? "" : "s"}${tasks ? ` · ${tasks} task${tasks === 1 ? "" : "s"}` : ""} · ${following() ? "Live" : "Pinned"} · ${props.truecolor ? "24-bit color" : "256 colors"}${props.protocol ? ` · pictures drawn by the terminal (${props.protocol.protocol})` : ""}`, "textMuted"]
  }
  const shotLine = (row) => {
    const shot = row.shot
    const problems = (shot.consoleErrors?.length ?? 0) + (shot.pageErrors?.length ?? 0) + (shot.failedRequests?.length ?? 0)
    // A reviewer's shot names the candidate it shows.
    return [[`${ago(shot.at)}`, theme().text], [["render", "image", "video"].includes(shot.kind) ? ` · ${shot.kind}` : "", theme().accent], [shot.agent ? ` · ${shot.agent}` : "", theme().textMuted], [shot.candidate ? ` · ${String(shot.candidate.commit ?? "").slice(0, 7)}` : "", theme().textMuted],
      [problems ? ` · ${problems} error${problems === 1 ? "" : "s"}` : shot.pending ? " · capturing" : shot.recorded ? " · no errors" : " · no record", problems ? theme().error : theme().textMuted],
      [shot.frames.length > 1 ? ` · ${shot.frames.length} frames` : "", theme().textMuted]]
  }
  const hints = () => [["g", "gallery page", actions.g], ...selectedShot() ? [[plain(glyphs(), "↑↓"), "shot"], ["l", following() ? "pin" : "live", actions.l], ...viewer.hints(), [plain(glyphs(), "⏎"), "in Files", actions.return]] : [], ["r", "refresh", actions.r],
    ["?", "keys", actions["?"]], ["esc", zoomed() ? "unzoom" : "back", actions.escape]]
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <Show when={props.waiting?.()}>
      <box paddingLeft={1} flexShrink={0} backgroundColor={theme().warning}>
        <text selectable={false} wrapMode="none" fg={theme().background}>{fit(`${props.waiting().agent} is waiting for you: ${props.waiting().what} · Esc returns to the chat`, dimensions().width - 2)}</text>
      </box>
    </Show>
    <DesignBox design={props.design()} theme={theme()} grow={1} color={theme().borderActive ?? theme().primary} title={fit(` SCREENS · ${props.root()} `, Math.max(10, dimensions().width - 6))}>
      <Show when={!zoomed()}><text selectable={false} wrapMode="none" height={1} fg={colorOf(theme(), counts()[1])}>{fit(counts()[0], width())}</text></Show>
      <Show when={props.note()}><text selectable={false} wrapMode="none" height={1} fg={colorOf(theme(), props.note().variant)}>{fit(props.note().text, width())}</text></Show>
      <box flexDirection="row" gap={1} height={bodyHeight()} flexShrink={0}>
        <Show when={!zoomed()}><box flexDirection="column" width={listWidth()} height={bodyHeight()} flexShrink={0} border={["right"]} borderColor={theme().border} onMouseScroll={(event) => {
          const step = { up: -1, down: 1 }[event.scroll?.direction]
          if (step) select(step)
        }}>
          <Show when={rows().length} fallback={<text selectable={false} wrapMode="word" fg={theme().textMuted}>{props.shots().read
            ? "No screenshots yet. Press g to open the gallery. App checks, reviews and generated media appear here as agents work." : ""}</text>}>
            <For each={visible()}>{(key) => {
              const row = createMemo((previous) => rows()[positions().get(key)] ?? previous)
              const chosen = createMemo(() => key === selected()?.key)
              return <box height={1} backgroundColor={chosen() ? theme().backgroundElement : undefined}
                onMouseUp={row().kind === "shot" ? props.rt.input.click(() => setSelectedID(key)) : undefined}>
                <Show when={row().kind === "shot"} fallback={<text selectable={false} wrapMode="none">
                  <span style={{ fg: row().kind === "task" ? theme().primary : theme().secondary }}>{row().kind === "task" ? <b>{fit(row().text, listWidth() - 8 - row().note.length)}</b> : fit(`  ${row().text}`, listWidth() - 6 - row().note.length)}</span>
                  <span style={{ fg: theme().textMuted }}>{` ${row().note}`}</span>
                </text>}>
                  <text selectable={false} wrapMode="none">
                    <span style={{ fg: chosen() ? theme().primary : theme().textMuted }}>{padCells(chosen() ? plain(glyphs(), "  ▸ ") : "    ", 4)}</span>
                    <Index each={shotLine(row())}>{(part) => <span style={{ fg: part()[1] }}>{part()[0]}</span>}</Index>
                  </text>
                </Show>
              </box>
            }}</For>
          </Show>
        </box></Show>
        <ImageView write={props.rt.terminal.write} theme={theme} glyphs={glyphs} image={image} record={selectedShot} findings={findings} entry={entry} width={() => zoomed() ? width() : viewWidth()} height={bodyHeight} zoom={zoomed}
          truecolor={props.truecolor} blocks={props.blocks} protocol={props.protocol} covered={() => props.rt.dialog.depth() > 0} label={() => selectedShot() ? `${selectedShot().id}${selectedShot().frames.length > 1 ? ` · frame ${frame() + 1}/${selectedShot().frames.length}` : ""}${selectedShot().scene?.includes(selectedShot().frames[frame()]?.name) ? " · scene only" : ""}` : ""} />
      </box>
      <box height={1} flexShrink={0}>
        <KeyHints theme={theme()} click={props.rt.input.click} width={width()} keep={2} keys={hints()} />
      </box>
    </DesignBox>
  </box>
}
