/** @jsxImportSource @opentui/solid */
import { Index, Show, Switch, Match, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from "solid-js"
import path from "node:path"
import { EVENT_TYPES } from "../engine/index.js"
import { truncateCells, padCells, stripControl, cellWidth } from "./cells.js"
import { windowOf } from "./layout.js"
import { treeRows, searchRows, statusIndex, readInTurn, upFrom, previewOf, editProblem, fileKind, formatSize, lineEndings, settleUndo, PREVIEW_LIMIT, EDIT_LIMIT } from "./files-model.js"
import { localAccess, localSizes, openLocal, checkNewFile, saveFile, diskText, FILE_REQUESTS } from "../files.js"
import { fileOp } from "../file-ops.js"
import { readChanges } from "../files-git.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"
import { Editor, Header, Waiting, Note } from "./editor.jsx"
import { DockButtons, dockChord, splitHints } from "./dock.jsx"
import { ImageView, imageActions } from "./image-view.jsx"
import { imageEntry, imageHash } from "../image-library.js"
import { SHOT_PATH, isImagePath } from "./image-model.js"
import { chordHint } from "./key-bindings.js"
import { unsavedEdits } from "./unsaved-edits.js"

// The Files panel: tabs for the project's files and its git changes. Files has a quick search
// over the tree, a preview when wide, and an editor (./editor.jsx). Listings and previews come from
// the runtime, so browsing works attached to a remote runtime too; git status does when this machine
// does not hold the runtime's folder (../files-git.js). Saving writes this
// machine's files when they are the runtime's, and otherwise the server's through `remote`
// (./files-remote.js); a server that takes no file requests leaves files read-only. File sizes come
// from the same place, so neither the preview nor the editor reads a file whole that is over its
// limit, wherever the files are. The panel
// docks as the terminal does (./dock.jsx): left, right or below the chat, or zoomed over it, sized
// with the keys, its buttons or its edge, and takes keys only while `focused`. An image opens in the
// image viewer (./image-view.jsx) instead of the editor, with its keys; a screenshot in
// .nurel/screenshots shows its record beside it (src/screenshots.js), and an image the image
// library keeps shows its id and tags, from the library where the files are. Whether this machine
// holds the files at all is one answer, localAccess's `local`: without it a path here is never
// taken for the runtime's file (full size opens a copy of the server's bytes). ^d makes a download link for
// the selected file or folder and ^u a manager page for its folder, for a browser on any machine
// (src/file-links.js); onLink shows them, or says why this machine cannot serve them. The tree
// organises files too: ^f a new folder, ^e rename or move, ^y duplicate, ^k delete to the trash, ^a
// marks several for those, ^z undoes the last change or restores what is selected in the trash, all
// through ../file-ops.js here or on the server.
const MARK_COLOR = { M: "warning", A: "success", D: "error", R: "info", U: "success", C: "error", "•": "warning" }

export function FilesScreen(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const root = props.root
  const [tab, setTab] = createSignal("files")
  const [listings, setListings] = createSignal(new Map())
  const [expanded, setExpanded] = createSignal(new Set(props.memory.expanded))
  const [selectedPath, setSelectedPath] = createSignal(props.memory.selected)
  const [query, setQuery] = createSignal("")
  const [found, setFound] = createSignal([])
  const [status, setStatus] = createSignal()
  // Rows marked with ^a, which rename/move, duplicate and delete act on together; and the one-line
  // question the tree asks before a delete or over a taken name, answered by the next key.
  const [marked, setMarked] = createSignal(new Set())
  const [asking, setAsking] = createSignal()
  const [sizes, setSizes] = createSignal(new Map())
  const [access, setAccess] = createSignal()
  const [preview, setPreview] = createSignal()
  const [previewTop, setPreviewTop] = createSignal(0)
  // The open file lives in the panel's memory with its editor (./editor.jsx keeps its text, undo and
  // view there), so it outlasts the panel being drawn again: hidden and shown, or redrawn by the runtime.
  const [file, setOpenFile] = createSignal(props.memory.file)
  const showFile = (next) => {
    props.memory.file = next
    props.memory.editor = undefined
    setOpenFile(next)
  }
  // Every way of opening another file in the open one's place (the tree, Changes, a review's link,
  // /screens) comes here: unsaved edits are asked about first, and Cancel keeps them open. Closing
  // the editor asks in the editor (./editor.jsx), then shows the tree with showFile.
  const setFile = (next) => {
    const unsaved = unsavedEdits(props.memory.editor)
    if (!unsaved) return showFile(next)
    if (unsaved === next.path && !next.image) return notify(`${unsaved} is open with unsaved edits; it stays as you left it`, "warning")
    props.ask({ title: `Discard changes to ${unsaved}?`, message: `Opening ${next.path} closes ${unsaved}, and your edits since the last save are lost. Cancel keeps editing ${unsaved}; Ctrl+S saves it.`,
      onConfirm: () => showFile(next) })
  }
  // Counts listings read again after a refresh or the agents' edits, so the preview reads too.
  const [revision, setRevision] = createSignal(0)
  const view = { alive: true, checking: undefined, leader: false, undo: [], images: new Set() }
  createEffect(() => {
    if (!props.focused() || props.rt.dialog.depth() > 0) { props.toggleKey.reset(); view.leader = false }
  })
  onCleanup(() => {
    view.alive = false
    props.toggleKey.reset()
    props.memory.expanded = [...expanded()]
    props.memory.selected = selectedPath()
  })
  const notify = (message, variant = "info") => props.notify("Files", message, variant)
  // Where files open, save and are measured: this machine's copy, or the server's.
  const local = { open: (relative, served) => openLocal(root, relative, served, EDIT_LIMIT), check: (relative) => checkNewFile(root, relative),
    save: (relative, text, options) => saveFile(root, relative, text, options), read: (relative) => diskText(root, relative), op: (request) => fileOp(root, request),
    sizes: (paths) => localSizes(root, paths) }
  const store = () => access()?.remote ? props.remote : local
  // A folder keeps its old entries on screen while it is listed again.
  const list = (dir) => {
    setListings((map) => new Map(map).set(dir, { ...map.get(dir), loading: true }))
    return props.rt.files.list(dir).then((nodes) => {
      if (!view.alive) return nodes
      setListings((map) => new Map(map).set(dir, { nodes }))
      if (access()?.writable) void measure(filesOf(nodes))
      return nodes
    }, (error) => {
      if (view.alive) setListings((map) => new Map(map).set(dir, { error: error.message }))
      return []
    })
  }
  const filesOf = (nodes) => nodes.filter((node) => node.type === "file").map((node) => node.path)
  // Sizes come from where the files are (store().sizes), once the access check says where that is.
  const measure = (paths) => store().sizes(paths).then((measured) => {
    if (view.alive) setSizes((map) => new Map([...map, ...measured]))
    return measured
  })
  // A file's size before it is read whole: the tree's, else measured now; undefined where nothing
  // can measure it (a server that takes no file requests).
  const sizeOf = (relative) => untrack(sizes).has(relative) ? Promise.resolve(untrack(sizes).get(relative))
    : Promise.resolve(view.checking).then((shared) => shared?.writable ? measure([relative]).then((measured) => measured.get(relative)) : undefined)
  // Git marks come from local git when this machine holds the runtime's folder (readChanges asks as
  // checkAccess does), else from the runtime, whose status counts every untracked file's lines one
  // by one; either way one read at a time, however often edits and refreshes ask.
  const statusReads = readInTurn(() => readChanges({ root, client: props.api.client }), (changes) => setStatus(changes.files))
  onCleanup(statusReads.stop)
  const loadStatus = statusReads.run
  // Files save on this machine when it holds the runtime's folder, else on the server when it takes
  // file requests; otherwise they open read-only, saying why.
  const checkAccess = () => {
    view.checking = list("").then((nodes) => localAccess(root, nodes.map((node) => node.name)))
      .then((result) => result.writable ? result : props.remote.probe().then((served) => served ? { writable: true, remote: true } : result))
      .then((result) => {
        if (!view.alive) return result
        setAccess(result)
        if (result.writable) void measure(filesOf([...listings().values()].flatMap((listing) => listing.nodes ?? [])))
        return result
      })
    return view.checking
  }
  const refresh = () => {
    setRevision((value) => value + 1)
    void checkAccess()
    listings().forEach((_, dir) => { if (dir && expanded().has(dir)) void list(dir) })
    void loadStatus()
  }
  onMount(() => {
    void checkAccess()
    expanded().forEach((dir) => { if (dir) void list(dir) })
    void loadStatus()
  })
  // An image's record in the image library (../image-library.js), from where the files are: this
  // machine's library, which the app reads every few seconds (props.library), or the server's,
  // asked once an image through file requests (`served`, by its sha256) and again after a refresh
  // or the agents' edits. Where neither is to be had, the viewer says so instead of showing none.
  const [served, setServed] = createSignal(new Map())
  createEffect(on(revision, () => setServed(new Map()), { defer: true }))
  const entryOf = (bytes) => {
    if (!bytes?.length || !access()) return undefined
    if (access().local) return imageEntry(props.library?.(), bytes)
    if (!access().remote) return { unavailable: "Image library ids and tags are unavailable for files on another machine" }
    const hash = imageHash(bytes)
    if (!served().has(hash) && !view.images.has(hash)) {
      view.images.add(hash)
      void props.remote.images([hash]).catch(() => undefined).then((entries) => {
        view.images.delete(hash)
        if (view.alive) setServed((map) => new Map(map).set(hash, entries ? entries.get(hash) : { unavailable: "Image library ids and tags are unavailable: the server did not send them" }))
      })
    }
    return served().get(hash)
  }
  // e on a library image keeps its tags where its record came from.
  const tagImage = (record) => props.onTags(record, access()?.local ? undefined : (tags) => props.remote.tags(record.hash, tags).then((entry) => {
    if (view.alive) setServed((map) => new Map(map).set(record.hash, entry ?? null))
    return entry?.record
  }))
  // The viewer's o and c, told whether this machine holds the project's files: only then is the
  // image's path here its file.
  const placed = (action) => (image) => void Promise.resolve(view.checking).then((shared) => action?.({ ...image, local: shared?.local === true }))
  // Agents edit files while the view is open: their folders are listed again, together. The results
  // the server writes for this panel's own file requests are not edits: listing their folder again
  // would measure it, which would write another.
  {
    const touched = { dirs: new Set(), timer: undefined }
    const touch = (event) => {
      const relative = path.isAbsolute(event.properties.file) ? path.relative(root, event.properties.file) : event.properties.file
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || relative.startsWith(`${FILE_REQUESTS.results}/`)) return
      touched.dirs.add(relative.split(path.sep).slice(0, -1).join("/"))
      clearTimeout(touched.timer)
      touched.timer = setTimeout(() => {
        touched.dirs.forEach((dir) => { if (listings().has(dir)) void list(dir) })
        touched.dirs.clear()
        setRevision((value) => value + 1)
        void loadStatus()
      }, 500)
    }
    const stops = [props.api.event.on(EVENT_TYPES.fileEdited, touch), props.api.event.on(EVENT_TYPES.fileUpdated, touch)]
    onCleanup(() => { stops.forEach((stop) => stop()); clearTimeout(touched.timer) })
  }
  const indexed = createMemo(() => status() && statusIndex(status()))
  const rows = createMemo(() => query().trim()
    ? searchRows({ query: query(), listings: listings(), found: found(), status: indexed(), sizes: sizes() })
    : treeRows({ listings: listings(), expanded: expanded(), status: indexed(), sizes: sizes() }))
  const selectedIndex = () => Math.max(0, rows().findIndex((row) => row.path === selectedPath()))
  const selected = () => rows()[selectedIndex()]
  const select = (index) => {
    const row = rows()[Math.max(0, Math.min(rows().length - 1, index))]
    if (row) setSelectedPath(row.path)
  }
  // Project-wide matches from the runtime (at most 200), once typing pauses, and again after a change.
  const research = () => {
    const wanted = query().trim()
    if (wanted) void props.rt.files.search(wanted).then((paths) => { if (view.alive && query().trim() === wanted) setFound(paths) }, () => {})
  }
  createEffect(() => {
    const wanted = query().trim()
    setFound([])
    if (!wanted) return
    const timer = setTimeout(() => void props.rt.files.search(wanted)
      .then((paths) => { if (view.alive && query().trim() === wanted) setFound(paths) }, () => {}), 150)
    onCleanup(() => clearTimeout(timer))
  })
  // The preview follows the selected path, not each refresh of the rows; it reads after the
  // selection rests, and a file known (or measured then, sizeOf) to be over the limit is not read at all.
  const previewKey = createMemo(() => selected() && `${selected().type}:${selected().path}`)
  createEffect(() => {
    previewKey()
    revision()
    if (file()) return
    const row = untrack(selected)
    setPreviewTop(0)
    if (!row) return setPreview(undefined)
    if (row.type === "directory") return setPreview({ path: row.path, kind: "folder" })
    if (row.size > PREVIEW_LIMIT) return setPreview({ path: row.path, ...previewOf(undefined, row.size) })
    setPreview({ path: row.path, kind: "loading", message: "Reading…" })
    const timer = setTimeout(() => void sizeOf(row.path).then((size) => size > PREVIEW_LIMIT ? { path: row.path, ...previewOf(undefined, size) } : props.rt.files.read(row.path).then((content) => ({ path: row.path,
      ...isImagePath(row.path) && content.bytes ? { kind: "image", image: { key: `${row.path}:${content.byteLength}:${revision()}`, name: row.name, bytes: content.bytes } } : previewOf(content) })))
      .catch((error) => ({ path: row.path, kind: "error", message: error.message }))
      .then((next) => { if (view.alive && untrack(selected)?.path === next.path) setPreview(next) }), 120)
    onCleanup(() => clearTimeout(timer))
  })
  const expand = (dir) => {
    setExpanded((set) => new Set(set).add(dir))
    void list(dir)
  }
  const collapse = (dir) => setExpanded((set) => new Set([...set].filter((item) => item !== dir)))
  // Opens every folder above `target` (and `target` itself when asked), then selects it.
  const reveal = (target, open = false) => {
    const parts = target.split("/")
    const chain = parts.slice(0, open ? parts.length : -1).map((_, index) => parts.slice(0, index + 1).join("/"))
    setExpanded((set) => new Set([...set, ...chain]))
    chain.filter((dir) => !listings().get(dir)?.nodes).forEach((dir) => void list(dir))
    setSelectedPath(target)
  }
  const clearFilter = () => {
    const row = selected()
    setQuery("")
    if (row) reveal(row.path)
  }
  const forward = (row) => {
    if (row?.type !== "directory") return
    if (!expanded().has(row.path)) return expand(row.path)
    if (rows()[selectedIndex() + 1]?.depth > row.depth) select(selectedIndex() + 1)
  }
  const back = (row) => {
    const step = upFrom(row, expanded())
    if (step.collapse) collapse(step.collapse)
    if (step.select) setSelectedPath(step.select)
  }
  // Enter before the runtime's project-wide matches arrive asks for them at once and opens the
  // best one, so a file or folder not listed yet still opens.
  const openSelected = () => {
    const wanted = query().trim()
    if (!wanted || selected()) return openRow(selected())
    void props.rt.files.search(wanted).then((paths) => {
      if (!view.alive || query().trim() !== wanted) return
      setFound(paths)
      if (!rows().length) return notify(`Nothing matches ${wanted}`, "warning")
      openRow(rows()[0])
    }, (error) => notify(`Search: ${error.message}`, "error"))
  }
  const openRow = (row) => {
    if (!row) return
    if (row.type === "directory" && query().trim()) {
      setQuery("")
      return reveal(row.path, true)
    }
    if (row.type === "directory") return expanded().has(row.path) ? collapse(row.path) : expand(row.path)
    void openFile(row.path)
  }
  // Text opens for editing from this machine's copy when it is the runtime's file, or the server's
  // exact copy when files save there; otherwise the runtime's text opens read-only, saying why. A file
  // over the editor's limit is not read at all; an image opens in the viewer whatever its size.
  const openFile = (relative, line) => (isImagePath(relative) ? Promise.resolve(undefined) : sizeOf(relative)).then(async (size) => {
    if (size > EDIT_LIMIT) return notify(editProblem(undefined, relative, size), "warning")
    const content = await props.rt.files.read(relative)
    if (isImagePath(relative) && content.bytes) return openImage(relative, content)
    const problem = editProblem(content, relative)
    if (problem) return notify(problem, "warning")
    const shared = await view.checking
    const opened = shared?.writable ? await store().open(relative, content.text).catch((error) => ({ reason: error.message }))
      : { reason: shared?.reason ?? "The project folder is unknown" }
    if (!view.alive) return
    setFile(opened.text === undefined ? { path: relative, text: content.text, readOnly: true, reason: opened.reason, line, ...lineEndings(content.text) }
      : { path: relative, text: opened.text, expected: opened.text, harness: opened.harness, line, ...lineEndings(opened.text) })
  }).catch((error) => notify(`${relative}: ${error.message}`, "error"))
  // An image opens in the viewer, read through the runtime as the editor reads text; a screenshot
  // with its record (the runtime reads that too), showing the frame that was opened.
  const openImage = async (relative, content) => {
    const shot = SHOT_PATH.exec(relative)?.[1]
    const record = shot ? await props.rt.files.readText(`.nurel/screenshots/${shot}.json`).then(JSON.parse).catch(() => undefined) : undefined
    const frames = Array.isArray(record?.frames) ? record.frames : [relative.split("/").at(-1)]
    if (!view.alive) return
    setFile({ path: relative, image: { key: `${relative}:${content.byteLength}`, name: relative.split("/").at(-1), bytes: content.bytes },
      record: record && { ...record, recorded: true, frames: frames.map((name) => ({ name })) }, frame: Math.max(0, frames.indexOf(relative.split("/").at(-1))) })
  }
  // Other views open a file here (a file a review names, at its line): at once when this panel is
  // drawn, else when it is next drawn. The panel is drawn again as it docks, so a request stays
  // until the panel that opens it is still drawn.
  onMount(() => {
    props.memory.open = (ref) => void openFile(ref.path, ref.line)
    // What a manager page changed shows at once, in its folder and the folders above it.
    props.memory.listed = (dir) => {
      dir.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/")).concat("").forEach((folder) => { if (listings().has(folder)) void list(folder) })
      void loadStatus()
    }
    const pending = props.memory.pending
    if (pending) void openFile(pending.path, pending.line).then(() => { if (view.alive && props.memory.pending === pending) props.memory.pending = undefined })
  })
  onCleanup(() => { props.memory.open = undefined; props.memory.listed = undefined })
  const newFile = async () => {
    const shared = await view.checking
    if (!shared?.writable) return notify(`New files need this machine to hold the project. ${shared?.reason ?? ""}`, "warning")
    const row = selected()
    const folder = !row ? "" : row.type === "directory" ? row.path : row.path.split("/").slice(0, -1).join("/")
    props.prompt({ title: `New file in ${folder || "the project folder"}`, placeholder: "name.txt, sub/name.txt in a folder that exists, or name/ for a folder" }, (typed) => {
      props.rt.dialog.close()
      const relative = path.posix.join(folder, typed.trim())
      if (!typed.trim()) return notify("Type a name for the new file", "warning")
      if (typed.trim().endsWith("/")) return makeFolder(relative)
      void store().check(relative).then((target) => {
        if (view.alive) setFile({ path: relative, text: "", isNew: true, harness: target.harness, eol: "\n" })
      }, (error) => notify(error.message, "error"))
    })
  }
  // Every change to the tree goes through ../file-ops.js, on this machine or the server (store().op),
  // one request after another. The folders they touched are listed again; a target already taken
  // asks to keep both under free names. after(results) gets what was done.
  const change = async (requests, after) => {
    const shared = await view.checking
    if (!view.alive) return
    if (!shared?.writable) return notify(`Files cannot change the project from here. ${shared?.reason ?? ""}`, "warning")
    const results = await requests.reduce((before, request) => before.then(async (done) => [...done, { request, result: await store().op(request).catch((error) => error) }]), Promise.resolve([]))
    if (!view.alive) return
    const done = results.filter((item) => !(item.result instanceof Error)).map((item) => item.result)
    const taken = results.filter((item) => item.result instanceof Error && item.result.code === "EEXIST" && !item.request.free)
    const failed = results.filter((item) => item.result instanceof Error && !taken.includes(item))
    const touched = done.flatMap((item) => [item.from, item.path, ...item.paths ?? []]).filter(Boolean)
    new Set(touched.map((item) => item.split("/").slice(0, -1).join("/"))).forEach((dir) => { if (!dir || listings().has(dir)) void list(dir) })
    if (touched.length) {
      void loadStatus()
      setRevision((value) => value + 1)
      research()
    }
    if (done.length) after(done, [...failed, ...taken].map((item) => item.request))
    if (failed.length) notify(failed.map((item) => item.result.message).join("; "), "error")
    if (taken.length) setAsking({ text: `${taken.length === 1 ? taken[0].result.path : `${taken.length} targets`} exist${taken.length === 1 ? "s" : ""}: ⏎ keeps both (a free name) · esc cancels`,
      yes: () => change(taken.map((item) => ({ ...item.request, free: true })), after) })
  }
  // The rows a change acts on: the marked ones, else the selected one.
  const targets = () => marked().size ? [...marked()] : selected() ? [selected().path] : []
  const folderOf = (row) => !row ? "" : row.type === "directory" ? row.path : row.path.split("/").slice(0, -1).join("/")
  const remember = (label, requests) => { view.undo = [...view.undo.slice(-19), { label, requests }] }
  const makeFolder = (relative) => change([{ op: "mkdir", path: relative }], (done) => {
    remember(`making ${done[0].path}/`, [{ op: "delete", paths: [done[0].path] }])
    reveal(done[0].path)
    notify(`Made ${done[0].path}/ · ^z undoes it`, "success")
  })
  const newFolder = () => {
    const folder = folderOf(selected())
    props.prompt({ title: `New folder in ${folder || "the project folder"}`, placeholder: "name, or a/b/c to make the folders on the way" }, (typed) => {
      props.rt.dialog.close()
      if (!typed.trim().replace(/^\/+|\/+$/g, "")) return notify("Type a name for the new folder", "warning")
      void makeFolder(path.posix.join(folder, typed.trim()))
    })
  }
  // One item is renamed or moved to the path typed over its own; marked items move into the folder typed.
  const renameOrMove = () => {
    const paths = targets()
    if (!paths.length) return notify("Select a file or folder to rename or move", "warning")
    const many = paths.length > 1
    // Marking advances the cursor, sometimes to an unrelated folder.
    const parents = new Set(paths.map((name) => name.split("/").slice(0, -1).join("/")))
    const destination = parents.size === 1 ? [...parents][0] : ""
    props.prompt({ title: many ? `Move ${paths.length} marked into the folder` : `Rename or move ${paths[0]}`, value: many ? destination : paths[0],
      placeholder: many ? "a folder's path, made if missing; empty for the project folder" : "a new name, or a path in another folder (missing folders are made)" }, (typed) => {
      props.rt.dialog.close()
      const to = typed.trim().replace(/^\/+|\/+$/g, "")
      if (!many && (!to || to === paths[0])) return
      void change(paths.map((from) => ({ op: "move", path: from, to: many ? path.posix.join(to || ".", from.split("/").at(-1)) : to })), (done) => {
        remember(`moving ${done.length === 1 ? done[0].from : `${done.length} items`}`, done.map((item) => ({ op: "move", path: item.path, to: item.from })).reverse())
        setMarked(new Set())
        reveal(done.at(-1).path)
        notify(done.length === 1 ? `Moved ${done[0].from} to ${done[0].path} · ^z moves it back` : `Moved ${done.length} items into ${to || "the project folder"}/ · ^z moves them back`, "success")
      })
    })
  }
  const duplicate = () => {
    const paths = targets()
    if (!paths.length) return notify("Select a file or folder to duplicate", "warning")
    void change(paths.map((from) => ({ op: "copy", path: from, to: from, free: true })), (done) => {
      remember(`duplicating ${done.length === 1 ? done[0].from : `${done.length} items`}`, [{ op: "delete", paths: done.map((item) => item.path) }])
      setMarked(new Set())
      reveal(done.at(-1).path)
      notify(done.length === 1 ? `Duplicated ${done[0].from} as ${done[0].path}` : `Duplicated ${done.length} items`, "success")
    })
  }
  const remove = () => {
    const paths = targets()
    if (!paths.length) return notify("Select a file or folder to delete", "warning")
    const label = paths.length === 1 ? paths[0] : `${paths.length} marked items`
    const after = rows()[selectedIndex() + 1]?.path ?? rows()[selectedIndex() - 1]?.path
    setAsking({ text: `Delete ${label}? ⏎ or y moves it to the trash (^z restores) · esc keeps it`,
      yes: () => change([{ op: "delete", paths }], (done) => {
        remember(`deleting ${label}`, [{ op: "restore", entry: done[0].batch }])
        setMarked(new Set())
        if (after) setSelectedPath(after)
        notify(`Moved ${label} to the trash · ^z restores it`, "success")
      }) })
  }
  // ^z: the selected item in the trash goes back where it was; elsewhere the panel's last change is undone.
  const undo = () => {
    const trashed = /^\.nurel\/trash\/(\d{4}-[^/]+(?:\/.+)?)$/.exec(selected()?.path ?? "")?.[1]
    if (trashed) return change([{ op: "restore", entry: trashed }], (done) => {
      reveal(done[0].paths[0])
      notify(`Restored ${done[0].paths.join(", ")}`, "success")
    })
    // The step stays on the list until it is done (a change that fails can be undone again), so a
    // second ^z waits for the first.
    const last = view.undo.at(-1)
    if (!last) return notify("Nothing to undo. Deleted items stay in .nurel/trash for 7 days: select one there and press ^z to restore it.", "info")
    if (view.undoing) return notify(`Still undoing ${last.label}`, "info")
    view.undoing = true
    return change(last.requests, (done, failed) => {
      view.undo = settleUndo(view.undo, last, failed)
      const back = done.flatMap((item) => item.paths ?? [item.path]).filter(Boolean)
      if (back.length && last.requests[0].op !== "delete") reveal(back[0])
      notify(failed.length ? `Undid part of ${last.label}; ^z tries the rest again` : `Undid ${last.label}`, failed.length ? "warning" : "success")
    }).finally(() => { view.undoing = false })
  }
  const toggleMark = () => {
    const row = selected()
    if (!row) return
    setMarked((set) => set.has(row.path) ? new Set([...set].filter((item) => item !== row.path)) : new Set(set).add(row.path))
    select(selectedIndex() + 1)
  }
  // A link is served by this machine, so only when it holds the runtime's folder; otherwise onLink
  // says why and offers scp. A manager opens the selected folder, or the selected file's.
  const toChat = () => props.onReference(targets())
  const projectRoot = () => {
    setQuery("")
    setExpanded(new Set([""]))
    select(0)
  }
  const makeLink = (kind, project) => openLink(kind, project).catch((error) => notify(error.message, "warning"))
  const openLink = async (kind, project = false) => {
    const row = selected()
    const paths = kind === "download" && marked().size ? [...marked()] : undefined
    if (kind === "download" && !row && !paths) return notify("Select a file or folder to download", "warning")
    const relative = paths || project ? "" : kind === "download" ? row.path : folderOf(row)
    const shared = await view.checking
    if (!view.alive) return
    if (paths && !shared?.local) return notify("For a marked ZIP, open Files on the machine holding the project. Esc clears marks for single-item transfers.", "warning")
    props.onLink({ kind, root, path: relative, paths, format: "zip", start: project ? folderOf(row) : undefined, folder: kind === "manage" || row?.type === "directory",
      elsewhere: shared?.local ? undefined : shared?.remote ? "The project's files are on the server this NurelCode is attached to, not on this machine." : shared?.reason ?? "The project folder is unknown." })
  }
  const closeFile = (exists) => {
    const closed = file()
    showFile(undefined)
    if (!exists) return
    reveal(closed.path)
    void list(closed.path.split("/").slice(0, -1).join("/"))
  }
  // Rows below the tabs (and the header, when enlarged) and above the key hints, less the banner lines that show.
  const area = () => props.height() - 1
  const body = () => area() - (props.full() ? 3 : 0) - 1 - (props.waiting() ? 1 : 0) - (props.note() ? 1 : 0) - (access() && (!access().writable || access().remote) ? 1 : 0)
  const wide = () => (props.full() || props.width() >= 120) && props.width() >= 70
  const treeWidth = () => !wide() ? props.width() : props.width() >= 100 ? Math.max(36, Math.floor(props.width() * 0.38)) : Math.floor(props.width() / 2)
  const treeRowsShown = () => Math.max(1, body() - 3)
  const previewRows = () => Math.max(1, body() - 2)
  const scrollPreview = (delta) => {
    const lines = preview()?.lines?.length ?? 0
    setPreviewTop((top) => Math.max(0, Math.min(Math.max(0, lines - previewRows()), top + delta)))
  }
  const later = (action) => setTimeout(action, 0)
  const switchTab = () => setTab((value) => value === "files" ? "changes" : "files")
  // The tree, editor and Changes view share the configured toggle. The panel owns its sequence
  // while focused, and handles the dock's other leader chords before local editing actions.
  // Every key that gives the chat the keys (the toggle, Esc, the dock's chords such as Ctrl+X Q)
  // does so at once, while its key is handled: the keys after it in the same read, as a terminal
  // with the kitty keyboard protocol sends Esc and the next key, go to the chat, not the panel.
  const panelKey = (event) => {
    const armed = view.leader
    view.leader = !armed && props.rt.input.leader(event)
    const toggle = props.toggleKey(event)
    if (toggle === "match") { view.leader = false; props.onLeave(); return true }
    if (toggle === "prefix" || view.leader) return true
    if (armed) {
      props.toggleKey.reset()
      if (event.name === "escape" && !event.ctrl) props.onLeave()
      const action = event.ctrl || event.meta || event.super ? undefined : dockChord(event.name, props)
      action?.()
      if (!action && !event.ctrl && !event.meta && !event.super && event.name !== "escape") props.onChord?.(event.name)
      return true
    }
    if (toggle) return true
    if (!event.ctrl || event.name !== "o") return false
    later(props.onEnlarge)
    return true
  }
  // Keep a clickable action when a configured shortcut reserves its old key, without advertising
  // that key for both actions. Modifier combinations are compared by the runtime adapter.
  const localKey = (key, name = key.replace(/^(?:\^|M-|⇧)/, "")) => {
    const event = { name, ctrl: key.startsWith("^"), meta: key.startsWith("M-"), shift: key.startsWith("⇧"), super: false }
    return props.rt.input.leader(event) || props.toggleKey.starts(event) ? "" : key
  }
  // The runtime's own key commands run before a plugin's keyboard handlers, and some take the
  // key: Tab switches the chat's agent, Home, End and the page keys scroll the chat, Ctrl+Z
  // suspends the terminal. While focused, the panel takes every key first instead, unless a
  // dialog is open above it, so no key reaches the chat or its commands; the open editor takes
  // its own keys.
  const keys = (event) => {
    if (props.rt.dialog.depth() > 0 || !props.focused() || (file() && tab() === "files")) return
    // A key something took already is not the panel's: the Changes view takes its own keys first,
    // and a keymap runtime acts on its leader's chord (Ctrl+X F, which moves the keys here) first.
    if (event.defaultPrevented) return
    event.preventDefault()
    event.stopPropagation()
    // The tree's question takes the next key: Enter or y answers yes, any other key no.
    if (asking() && tab() === "files") {
      const asked = asking()
      setAsking(undefined)
      if (event.name === "return" || (event.name === "y" && !event.ctrl && !event.meta && !event.super)) later(() => { void asked.yes() })
      return
    }
    if (panelKey(event)) return
    if (event.name === "tab" && !event.ctrl && !event.meta) return switchTab()
    if (event.ctrl && event.name === "w") return closeAll()
    if (tab() === "changes") return event.name === "escape" ? props.onEscape() : undefined
    const page = Math.max(1, treeRowsShown() - 1)
    if (event.ctrl && event.name === "n") return later(() => { void newFile() })
    if (event.ctrl && event.name === "r") return refresh()
    if (event.ctrl && event.name === "t") return toChat()
    if (event.ctrl && event.name === "home") return projectRoot()
    if (event.ctrl && event.name === "g") return later(() => { void makeLink("manage", true) })
    if (event.ctrl && (event.name === "d" || event.name === "u")) return later(() => { void makeLink(event.name === "d" ? "download" : "manage") })
    const organise = { f: newFolder, e: renameOrMove, y: duplicate, k: remove, a: toggleMark, z: () => { void undo() } }
    if (event.ctrl && !event.meta && Object.hasOwn(organise, event.name)) return later(organise[event.name])
    if (event.name === "delete" && !event.ctrl && !event.meta) return later(remove)
    if (event.ctrl || event.meta || event.super) return
    const moves = { up: -1, down: 1, pageup: -page, pagedown: page }
    if (Object.hasOwn(moves, event.name)) return event.shift ? scrollPreview(moves[event.name]) : select(selectedIndex() + moves[event.name])
    if (event.name === "home") return select(0)
    if (event.name === "end") return select(rows().length - 1)
    if (event.name === "return") return later(openSelected)
    if (event.name === "escape") return query() ? clearFilter() : marked().size ? setMarked(new Set()) : props.onEscape()
    if (event.name === "right") return query().trim() ? undefined : forward(selected())
    if (event.name === "left") return query().trim() ? undefined : back(selected())
    if (event.name === "backspace") return query() ? setQuery((value) => value.slice(0, -1)) : back(selected())
    if (event.name === "space") return setQuery((value) => value + " ")
    if (event.sequence && event.sequence.charCodeAt(0) >= 32 && event.sequence.charCodeAt(0) !== 127) setQuery((value) => value + event.sequence)
  }
  // Pasted text joins the search while browsing; the open editor takes its own.
  const paste = (event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() > 0 || !props.focused() || (tab() === "files" && file())) return
    event.preventDefault()
    event.stopPropagation()
    if (tab() === "files" && !file()) setQuery((value) => value + stripControl(new TextDecoder().decode(event.bytes).replace(/\s+/g, " ")))
  }
  onCleanup(props.rt.input.prepend({ key: keys, paste }))
  const fit = (text, width) => truncateCells(plain(glyphs(), text), Math.max(0, width), glyphs().ellipsis)
  const span = () => windowOf(rows().length, selectedIndex(), treeRowsShown())
  const rootListing = () => listings().get("")
  const escapeLabel = () => props.full() ? "dock" : "chat"
  // The dock's chords, as the terminal shows them: snap to the next side, size, split, hide.
  const dockHints = () => {
    const chord = (suffix) => chordHint(props.rt.input.leaderKey(), props.toggleKey, suffix)
    return [[plain(glyphs(), chord("←→↓")), "snap", () => props.onSnap({ right: "bottom", bottom: "left", left: "right" }[props.shape().side] ?? "right")],
      [chord("["), "smaller", () => props.onSize(-1)], [chord("]"), "bigger", () => props.onSize(1)], ...splitHints(props, chord), [chord("q"), "hide", () => props.onHide()]]
  }
  // Closing acts on an open file first (which asks before dropping edits, once the key that asked
  // is handled), then on the panel, at once: it gives the chat the keys.
  const closeAll = () => {
    if (!file()) return props.onClose()
    later(() => {
      setTab("files")
      view.closeEditor?.()
    })
  }
  return <box width={props.width()} height={props.height()} flexDirection="column" backgroundColor={theme().background}>
    <Tabs theme={theme} glyphs={glyphs} click={props.rt.input.click} tab={tab} onTab={setTab} width={props.width} focused={props.focused} shape={props.shape} toggleLabel={props.toggleLabel}
      onSnap={props.onSnap} onZoom={props.onZoom} onHide={props.onHide} />
    <box visible={tab() === "files"} flexDirection="column" flexGrow={1}>
      <Show when={file()} keyed fallback={<>
        <Show when={props.full()}>
          <Header {...props} theme={theme} glyphs={glyphs} label="files" title={root || "project"} width={props.width} back="esc dock" onBack={props.onEscape} />
        </Show>
        <Show when={access() && !access().writable}>
          <box paddingLeft={1} flexShrink={0}><text selectable={false} wrapMode="none" fg={theme().warning}>{fit(`Read-only: ${access().reason}`, props.width() - 2)}</text></box>
        </Show>
        <Show when={access()?.remote}>
          <box paddingLeft={1} flexShrink={0}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit("Saving on the server: the project folder is not on this machine", props.width() - 2)}</text></box>
        </Show>
        <Waiting {...props} theme={theme} glyphs={glyphs} width={props.width} />
        <box flexGrow={1} flexDirection="row" gap={1} height={body()}>
          <DesignBox design={props.design()} theme={theme()} width={treeWidth()} height={body()} shrink={0} color={props.focused() ? theme().borderActive ?? theme().primary : theme().border}
            title={plain(glyphs(), query().trim() ? ` FILES · ${rows().length} match${rows().length === 1 ? "" : "es"} ` : " FILES ")}>
            <Switch>
              <Match when={asking()}><text selectable={false} wrapMode="none" fg={theme().warning}>{fit(asking().text, treeWidth() - 4)}</text></Match>
              <Match when={marked().size}><text selectable={false} wrapMode="none" fg={theme().accent ?? theme().primary}>{fit(`${marked().size} marked · ^t chat · ^d ZIP · ^e move · ^y duplicate · ^k delete · ^a mark · esc unmark`, treeWidth() - 4)}</text></Match>
              <Match when={true}><text selectable={false} wrapMode="none" fg={query() ? theme().text : theme().textMuted}>{query()
                ? fit(`search ${query()}▏`, treeWidth() - 4) : fit("type to search · ^a mark · ^f folder · ^k delete · ^z undo · drag to chat · ^g project browser", treeWidth() - 4)}</text></Match>
            </Switch>
            <Switch>
              <Match when={rows().length}>
                <Index each={rows().slice(span().start, span().end)}>{(row, index) => <Row row={row} selected={() => span().start + index === selectedIndex()} marked={() => marked().has(row().path)}
                  theme={theme} glyphs={glyphs} width={() => treeWidth() - 4} click={props.rt.input.click}
                  pressed={props.pressed} onRelease={props.onFileRelease}
                  onPress={(event, name, click) => props.onFilePress(event, marked().has(name) ? [...marked()] : [name], click)}
                  onClick={(name) => name === selected()?.path ? openRow(selected()) : setSelectedPath(name)} />}</Index>
              </Match>
              <Match when={query().trim()}><text selectable={false} wrapMode="none" fg={theme().textMuted}>No matches yet</text></Match>
              <Match when={rootListing()?.error}><text fg={theme().error}>{`The runtime could not list the project: ${rootListing().error}`}</text></Match>
              <Match when={rootListing()?.nodes}><text selectable={false} wrapMode="none" fg={theme().textMuted}>The project folder is empty. Ctrl+N creates a file, Ctrl+F a folder.</text></Match>
              <Match when={true}><text selectable={false} wrapMode="none" fg={theme().textMuted}>Reading the project…</text></Match>
            </Switch>
          </DesignBox>
          <Show when={wide()}>
            <Preview write={props.rt.terminal.write} truecolor={props.truecolor} theme={theme} glyphs={glyphs} design={props.design} preview={preview} row={selected} listings={listings} status={status} indexed={indexed} entryOf={entryOf}
              top={previewTop} rows={previewRows} width={() => props.width() - treeWidth() - 1} height={body} fit={fit} />
          </Show>
        </box>
        <Note {...props} theme={theme} glyphs={glyphs} width={props.width} />
        <box paddingLeft={1} flexShrink={0}>
          <KeyHints theme={theme()} click={props.rt.input.click} width={props.width() - 2} keep={1} keys={[[localKey("^t"), "to chat", toChat], [plain(glyphs(), `${localKey("↑", "up")}${localKey("↓", "down")}`), "move"],
            [plain(glyphs(), localKey("⏎", "return")), "open", openSelected], [localKey("esc", "escape"), query() ? "clear search" : marked().size ? "unmark" : escapeLabel(), () => (query() ? clearFilter() : marked().size ? setMarked(new Set()) : props.onEscape())],
            [localKey("^u"), "browser", () => { void makeLink("manage") }], [localKey("^d"), marked().size || selected()?.type === "directory" ? "ZIP" : "download", () => { void makeLink("download") }],
            [localKey("^g"), "project browser", () => { void makeLink("manage", true) }], [localKey("^home", "home"), "root", projectRoot],
            [localKey("^n"), "new file", () => { void newFile() }], [localKey("^f"), "new folder", newFolder], [localKey("^e"), "rename/move", renameOrMove], [localKey("^k"), "delete", remove],
            [localKey("^y"), "duplicate", duplicate], [localKey("^a"), "mark", toggleMark], [localKey("^z"), "undo", () => { void undo() }],
            [localKey("^o"), props.full() ? "dock" : "full view", props.onEnlarge], [localKey("tab"), "changes", switchTab], [plain(glyphs(), `${localKey("→", "right")}${localKey("←", "left")}`), "expand/up"],
            [localKey("^r"), "refresh", refresh], ...(wide() ? [[plain(glyphs(), "⇧↑↓"), "scroll preview"]] : []), ...dockHints(), [localKey("^w"), "close", closeAll]]} />
        </box>
      </>}>
        {(open) => open.image
          ? <ImagePane {...props} theme={theme} glyphs={glyphs} file={open} fit={fit} height={area} active={() => props.focused() && tab() === "files"} panelKey={panelKey}
            read={props.rt.files.read} onClose={() => closeFile(true)} onOpenFile={(ref) => void openFile(ref.path, ref.line)} entryOf={entryOf} onTags={tagImage}
            elsewhere={() => Boolean(access()) && !access().local} onOpenImage={placed(props.onOpenImage)} onCopyImage={placed(props.onCopyImage)} />
          : <Editor {...props} theme={theme} glyphs={glyphs} file={open} fit={fit} height={area} active={() => props.focused() && tab() === "files"} panelKey={panelKey} localKey={localKey} panel={view} store={store()} memory={props.memory}
          read={props.rt.files.readText} onClose={closeFile} onSaved={() => void loadStatus()} />}
      </Show>
    </box>
    <Show when={tab() === "changes"}>
      <Changes {...props} theme={theme} height={area} focused={() => props.focused() && tab() === "changes"} panelKey={panelKey} localKey={localKey}
        onOpenFile={(relative) => { setTab("files"); void openFile(relative) }} />
    </Show>
  </box>
}

// The tabs above the panel, and the dock's buttons: snap to a side, zoom, hide. Dimmed while the
// chat has the keys.
function Tabs(props) {
  const theme = props.theme
  const focusHint = () => {
    const hint = `${props.toggleLabel ? `${props.toggleLabel} or ` : ""}click to use · `
    return cellWidth(hint) + 30 <= props.width() ? hint : "click to use · "
  }
  const tab = (name, label) => <box flexShrink={0} paddingLeft={1} paddingRight={1} backgroundColor={props.tab() === name ? theme().backgroundElement : undefined}
    onMouseUp={props.click(() => props.onTab(name))}>
    <text selectable={false} wrapMode="none" fg={props.tab() !== name ? theme().textMuted : props.focused() ? theme().primary : theme().text}>{props.tab() === name ? <b>{label}</b> : label}</text>
  </box>
  return <box flexDirection="row" flexShrink={0} height={1}>
    {tab("files", "Files")}
    {tab("changes", "Changes")}
    <box flexGrow={1} />
    <Show when={!props.focused()}><text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{focusHint()}</text></Show>
    <DockButtons theme={theme} glyphs={props.glyphs} click={props.click} shape={props.shape} onSnap={props.onSnap} onZoom={props.onZoom} onHide={props.onHide} />
  </box>
}

// The git Changes view is built apart from this panel (./changes.jsx) and loads when its tab is
// first shown; until it exists the tab says so.
function Changes(props) {
  const [loaded, setLoaded] = createSignal({ state: "loading" })
  onMount(() => void import("./changes.jsx").then((module) => setLoaded({ state: "ready", view: module.ChangesView }), (error) => setLoaded({ state: "missing", error })))
  return <box flexGrow={1} flexDirection="column" paddingLeft={1} paddingRight={1}>
    <Switch>
      <Match when={loaded().state === "ready" && loaded().view} keyed>{(ChangesView) => <ChangesView api={props.api} rt={props.rt} design={props.design} root={props.root}
        width={() => props.width() - 2} height={props.height} focused={props.focused} panelKey={props.panelKey} localKey={props.localKey}
        onOpenFile={props.onOpenFile} onOpenDiff={props.onOpenFile} />}</Match>
      <Match when={loaded().state === "loading"}><text selectable={false} wrapMode="none" fg={props.theme().textMuted}>Loading…</text></Match>
      <Match when={true}><text fg={props.theme().textMuted}>Changes view coming: the project's git changes will show here. Tab returns to Files.</text></Match>
    </Switch>
  </box>
}

function Row(props) {
  const theme = props.theme
  const row = () => props.row()
  const icon = () => row().type !== "directory" ? " " : row().open ? "▾" : "▸"
  const suffix = () => ({ loading: " …", empty: " (empty)", unreadable: " (unreadable)" })[row().state] ?? ""
  const size = () => row().size === undefined ? "" : formatSize(row().size)
  const label = () => `${props.marked() ? "+ " : ""}${row().label ?? row().name}${row().type === "directory" ? "/" : ""}`
  const room = () => props.width() - 2 - row().depth * 2 - 2 - (size() ? size().length + 1 : 0)
  const click = (name) => props.click(() => props.onClick(name))
  return <box flexDirection="row" backgroundColor={props.selected() ? theme().backgroundElement : undefined}
    onMouseDown={(event) => props.onPress(event, row().path, click(row().path))}
    onMouseUp={(event) => props.pressed() ? props.onRelease(event) : click(row().path)(event)}>
    <text selectable={false} wrapMode="none" flexShrink={0}>
      <span style={{ fg: colorOf(theme(), MARK_COLOR[row().marker] ?? "textMuted") }}>{padCells(plain(props.glyphs(), row().marker), 1)}</span>
      {` ${"  ".repeat(row().depth)}`}
      <span style={{ fg: theme().primary }}>{plain(props.glyphs(), icon())}</span>
      {" "}
      <span style={{ fg: props.marked() ? theme().accent ?? theme().primary : row().ignored ? theme().textMuted : props.selected() ? theme().text : row().type === "directory" ? theme().primary : theme().text }}>{truncateCells(plain(props.glyphs(), label()), Math.max(4, room() - suffix().length), props.glyphs().ellipsis)}</span>
      <span style={{ fg: theme().textMuted }}>{suffix()}</span>
    </text>
    <box flexGrow={1} />
    <Show when={size()}><text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{size()}</text></Show>
  </box>
}

function Preview(props) {
  const theme = props.theme
  const row = () => props.row()
  const shown = () => props.preview()?.path === row()?.path ? props.preview() : undefined
  const change = () => row() && props.status()?.find((item) => item.path === row().path)
  const title = () => {
    if (!row()) return " PREVIEW "
    const size = row().size !== undefined ? formatSize(row().size) : shown()?.bytes !== undefined ? `about ${formatSize(shown().bytes)}` : ""
    const git = change() ? `${change().status === "added" ? "new" : change().status}${change().added || change().removed ? ` +${change().added} -${change().removed}` : ""}`
      : row().type === "directory" && props.indexed()?.dirs.has(row().path) ? "has changes" : ""
    return props.fit(` ${row().name} · ${[fileKind(row().name, row().type), size, git].filter(Boolean).join(" · ")} `, props.width() - 4)
  }
  const lines = () => shown()?.lines ?? []
  const gutter = () => String(lines().length).length
  const folder = () => {
    const listing = props.listings().get(row()?.path)
    if (!listing?.nodes) return listing?.error ? `Unreadable: ${listing.error}` : "Not listed yet: Enter or Right opens it."
    const dirs = listing.nodes.filter((node) => node.type === "directory").length
    const ignored = listing.nodes.filter((node) => node.ignored).length
    const changed = (props.status() ?? []).filter((item) => item.path.startsWith(`${row().path}/`)).length
    return [`${listing.nodes.length} entries: ${dirs} folder${dirs === 1 ? "" : "s"}, ${listing.nodes.length - dirs} file${listing.nodes.length - dirs === 1 ? "" : "s"}`,
      ignored ? `${ignored} ignored by git` : "", changed ? `${changed} changed file${changed === 1 ? "" : "s"} below it` : ""].filter(Boolean).join(" · ")
  }
  return <DesignBox design={props.design()} theme={theme()} grow={1} height={props.height()} title={title()}>
    <Switch>
      <Match when={!row()}><text selectable={false} wrapMode="none" fg={theme().textMuted}>Nothing selected</text></Match>
      <Match when={row().type === "directory"}><text fg={theme().textMuted}>{folder()}</text></Match>
      <Match when={shown()?.kind === "text"}>
        <Index each={lines().slice(props.top(), props.top() + props.rows())}>{(line, index) => <text selectable={false} wrapMode="none" fg={theme().text}>
          <span style={{ fg: theme().textMuted }}>{`${String(props.top() + index + 1).padStart(gutter())} `}</span>{truncateCells(line(), Math.max(1, props.width() - 4 - gutter() - 1), props.glyphs().ellipsis)}
        </text>}</Index>
      </Match>
      <Match when={shown()?.kind === "image"}>
        <ImageView write={props.write} theme={theme} glyphs={props.glyphs} image={() => shown().image} width={() => props.width() - 4} height={() => props.height() - 2}
          entry={() => props.entryOf(shown().image?.bytes)} truecolor={props.truecolor} blocks={props.blocks} protocol={undefined} />
      </Match>
      <Match when={true}><text fg={shown()?.kind === "error" ? theme().error : theme().textMuted}>{shown()?.message ?? "Reading…"}</text></Match>
    </Switch>
  </DesignBox>
}

// An open image in the viewer (./image-view.jsx), where the editor would be: its keys are the
// viewer's (o full size, c copy, z zoom, t the task, e an image library image's tags, ←→ a
// screenshot's frames, 1-9 a file its review names, which opens here in the editor), Esc goes back to the tree and the dock's chords
// work as there. Zoomed, the picture takes the whole panel (no path line, no record) until z or Esc.
// c copies the server's path, and says so, where this machine does not hold the files (elsewhere).
function ImagePane(props) {
  const theme = props.theme
  const [frame, setFrame] = createSignal(props.file.frame ?? 0)
  const [zoomed, setZoomed] = createSignal(false)
  const [image, setImage] = createSignal(props.file.image)
  const folder = props.file.path.split("/").slice(0, -1).join("/")
  const frames = () => props.file.record?.frames ?? [{ name: props.file.image.name }]
  const framePath = () => [folder, frames()[frame()]?.name].filter(Boolean).join("/")
  createEffect(on(frame, () => {
    const wanted = framePath()
    if (image().name === frames()[frame()]?.name) return
    void props.read(wanted).then((content) => {
      if (framePath() === wanted && content.bytes) setImage({ key: `${wanted}:${content.byteLength}`, name: wanted.split("/").at(-1), bytes: content.bytes })
    }, (error) => setImage({ name: wanted.split("/").at(-1), error: `${wanted}: ${error.message}` }))
  }, { defer: true }))
  const record = () => props.file.record
  const entry = createMemo(() => props.entryOf(image()?.bytes))
  const viewer = imageActions({ glyphs: props.glyphs, record, entry, onTags: props.onTags, findings: () => props.findingsOf?.(record()), frames: () => frames().length, frame, setFrame,
    onOpen: () => props.onOpenImage?.({ path: framePath(), bytes: image().bytes, shot: record() }), onCopy: () => props.onCopyImage?.({ path: framePath(), shot: record() }),
    get copyLabel() { return props.elsewhere() ? "copy server's path" : "copy path" }, onTask: props.onTask, onFile: props.onOpenFile, onZoom: () => setZoomed((value) => !value), zoomed })
  // Esc (unzoomed) and Ctrl+W go back to the tree at once, while their key is handled, so the keys
  // after them in the same read are the tree's (its search), not the closing viewer's.
  const keys = (event) => {
    if (props.rt.dialog.depth() > 0 || !props.active() || event.defaultPrevented) return
    event.preventDefault()
    event.stopPropagation()
    if (props.panelKey(event)) return
    if (event.name === "escape" && !event.ctrl) return zoomed() ? setZoomed(false) : props.onClose()
    if (event.ctrl && event.name === "w") return props.onClose()
    viewer.run(event)
  }
  onCleanup(props.rt.input.prepend({ key: keys }))
  const body = () => Math.max(3, props.height() - (zoomed() ? 1 : 2) - (props.note() ? 1 : 0))
  return <box flexDirection="column" flexGrow={1}>
    <Show when={!zoomed()}><box paddingLeft={1} flexShrink={0} height={1}>
      <text selectable={false} wrapMode="none" fg={theme().text}><b>{props.fit(framePath(), props.width() - 2)}</b></text>
    </box></Show>
    <box paddingLeft={1} paddingRight={1} flexGrow={1}>
      <ImageView write={props.rt.terminal.write} theme={theme} glyphs={props.glyphs} image={image} record={record} entry={entry} findings={() => props.findingsOf?.(record())} width={() => props.width() - 2} height={body} zoom={zoomed}
        truecolor={props.truecolor} blocks={props.blocks} protocol={props.protocol} covered={() => props.rt.dialog.depth() > 0 || !props.shape().shown}
        label={() => [zoomed() ? framePath() : "", frames().length > 1 ? `frame ${frame() + 1}/${frames().length}` : ""].filter(Boolean).join(" · ")} />
    </box>
    <Note {...props} theme={theme} glyphs={props.glyphs} width={props.width} />
    <box paddingLeft={1} flexShrink={0}>
      <KeyHints theme={theme()} click={props.rt.input.click} width={props.width() - 2} keep={1} keys={[...viewer.hints(), ...zoomed() ? [] : [["esc", "back to files", props.onClose]]]} />
    </box>
  </box>
}
