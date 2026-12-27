// The Files view's rules, apart from the screen: the rows the tree shows, what a filter finds,
// how a file previews, and the text conventions the editor keeps when it saves.
export const PREVIEW_LIMIT = 256 * 1024
// The editor keeps a file's lines itself and draws only those on screen; a save on the server takes
// at most 2 MiB (FILE_REQUESTS in ../files.js), so files open for editing up to that alike.
export const EDIT_LIMIT = 2 * 1024 * 1024

// A project path is enough for the model to read the file on demand. Quote
// unusual names so a newline or a backtick cannot break the draft's format.
export function chatReferences(paths) {
  return [...new Set(paths)].map((name) => /[`\x00-\x1f\x7f]/.test(name)
    ? JSON.stringify(`./${name}`) : "`./" + name + "`").join(" ")
}

// The tree as shown: each folder's listed entries under it, the folders in `expanded` open. A
// folder is listed only once it is opened, so an open folder can still be loading.
export function treeRows({ listings, expanded, status, sizes = new Map() }) {
  const walk = (dir, depth) => (listings.get(dir)?.nodes ?? []).flatMap((node) => {
    const open = node.type === "directory" && expanded.has(node.path)
    const row = { ...rowOf(node, status, sizes), depth, open, state: open ? listingState(listings.get(node.path)) : "" }
    return open ? [row, ...walk(node.path, depth + 1)] : [row]
  })
  return walk("", 0)
}

// The quick search: paths in the folders already listed and the runtime's project-wide matches
// (found folders end with a slash), ranked by matchPath. The runtime matches more loosely, so
// what it found that matchPath does not still shows, last.
export function searchRows({ query, listings, found = [], status, sizes = new Map(), limit = 200 }) {
  if (!query.trim()) return []
  const walk = (dir) => (listings.get(dir)?.nodes ?? []).flatMap((node) => node.type === "directory" ? [node, ...walk(node.path)] : [node])
  const extra = found.map((item) => ({ path: item.replace(/\/+$/, ""), name: item.replace(/\/+$/, "").split("/").at(-1), type: item.endsWith("/") ? "directory" : "file", ignored: false, found: true }))
  const nodes = new Map([...extra, ...walk("")].filter((node) => node.path).map((node) => [node.path, node]))
  return [...nodes.values()].map((node) => ({ node, score: matchPath(query, node.path) ?? (extra.some((item) => item.path === node.path) ? 0 : undefined) }))
    .filter((item) => item.score !== undefined)
    .sort((a, b) => b.score - a.score || a.node.path.localeCompare(b.node.path))
    .slice(0, limit)
    .map((item) => ({ ...rowOf(item.node, status, sizes), label: item.node.path, depth: 0, open: false, state: "" }))
}

// How well a path matches a query, or undefined: every word of the query must match. A word
// ranks highest as the file's whole name (or its name without the extension), then as the start
// of the name, inside the name, inside the path, and last fuzzily by path segments: its
// slash-separated parts' letters in order within successive segments, so `wf/ui/fm` finds
// packages/workflow/src/ui/files-model.js. Shorter paths rank first within a tier.
export function matchPath(query, candidate) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const lower = candidate.toLowerCase().replace(/\/+$/, "")
  const scores = words.map((word) => wordScore(word, lower))
  if (!words.length || scores.includes(undefined)) return undefined
  return scores.reduce((sum, score) => sum + score, 0)
}

function wordScore(word, lower) {
  const name = lower.slice(lower.lastIndexOf("/") + 1)
  const short = Math.min(lower.length, 999)
  if (name === word || name.slice(0, name.lastIndexOf(".")) === word) return 6000 - short
  if (name.startsWith(word)) return 5000 - short
  if (name.includes(word)) return 4000 - short
  if (lower.includes(word)) return 3000 - short
  const segments = lower.split("/")
  const at = segmentMatch(word.split("/").filter(Boolean), segments)
  if (at === undefined) return undefined
  return (at === segments.length - 1 ? 2000 : 1000) - short
}

// Where the last part matches, matched from the end so it lands in the file's name when it can
// and leaves the most segments for the parts before it.
function segmentMatch(parts, segments) {
  if (!parts.length) return undefined
  const at = segments.findLastIndex((segment) => [...parts.at(-1)].reduce((from, char) => from < 0 ? from : segment.indexOf(char, from) + 1 || -1, 0) >= 0)
  if (at < 0) return undefined
  if (parts.length > 1 && segmentMatch(parts.slice(0, -1), segments.slice(0, at)) === undefined) return undefined
  return at
}

// The project's git status, indexed for markers: each changed file, and every folder above one. A
// file listed twice (staged and unstaged, or deleted from the index and untracked) shows the last.
export function statusIndex(list = []) {
  return {
    files: new Map(list.map((item) => [item.path, item])),
    dirs: new Set(list.flatMap((item) => item.path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/")))),
  }
}

const MARKS = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U", conflicted: "C" }

// Reads one at a time: a request while one reads asks for a single read after it, however many
// arrive, so a status that takes seconds to read is never read twice at once and an older read
// never lands after a newer one. A failed read applies nothing, and after `stop` neither does a
// read still under way, nor is another started.
export function readInTurn(read, apply) {
  const state = { reading: false, again: false, stopped: false }
  const run = () => {
    if (state.stopped) return
    if (state.reading) {
      state.again = true
      return
    }
    state.reading = true
    read().then((result) => { if (!state.stopped) apply(result) }, () => {}).finally(() => {
      state.reading = false
      if (!state.again) return
      state.again = false
      run()
    })
  }
  return { run, stop: () => { state.stopped = true } }
}

function rowOf(node, status, sizes) {
  const marker = !status ? "" : node.type === "directory" ? (status.dirs.has(node.path) ? "•" : "") : MARKS[status.files.get(node.path)?.status] ?? ""
  return { path: node.path, name: node.name, type: node.type, ignored: node.ignored === true, marker, size: sizes.get(node.path) }
}

function listingState(listing) {
  if (listing?.nodes) return listing.nodes.length ? "" : "empty"
  return listing?.error ? "unreadable" : "loading"
}

// Where Left or Backspace goes from a row: an open folder closes, anything else selects the
// folder holding it. Nothing happens at the top level.
export function upFrom(row, expanded) {
  if (!row) return {}
  if (row.type === "directory" && expanded.has(row.path)) return { collapse: row.path }
  const parent = row.path.split("/").slice(0, -1).join("/")
  return parent ? { select: parent } : {}
}

// What the preview pane shows for an owned file view: display text, or why there is none.
// `size`, when this machine knows it, skips reading a file over the limit at all.
export function previewOf(content, size) {
  if (size > PREVIEW_LIMIT) return { kind: "large", message: `${formatSize(size)}, over the ${formatSize(PREVIEW_LIMIT)} preview limit` }
  if (content.kind === "binary" && content.byteLength !== undefined) return { kind: "binary", message: `${content.mediaType?.startsWith("image/") ? "Image" : "Binary file"}${content.mediaType ? ` (${content.mediaType})` : ""}, about ${formatSize(content.byteLength)}: no preview in a terminal` }
  if (content.kind === "binary") return { kind: "binary", message: `Binary file${content.mediaType ? ` (${content.mediaType})` : ""}: no preview` }
  const bytes = Buffer.byteLength(content.text)
  if (bytes > PREVIEW_LIMIT) return { kind: "large", message: `${formatSize(bytes)}, over the ${formatSize(PREVIEW_LIMIT)} preview limit` }
  if (content.text.includes("\u0000")) return { kind: "binary", message: "Binary file: no preview" }
  if (!content.text) return { kind: "empty", message: "Empty, or nothing the runtime could read" }
  return { kind: "text", bytes, lines: content.text.split(/\r?\n/).map((line) => line.replaceAll("\t", "    ")) }
}

// Why an owned file view does not open in the editor at all, if it does not. `size`, known before
// the file is read, refuses one over the limit without its content, which is then never read.
export function editProblem(content, name, size) {
  const bytes = size ?? (content.kind === "text" ? Buffer.byteLength(content.text) : 0)
  if (bytes > EDIT_LIMIT) return `${name} is ${formatSize(bytes)}; the editor opens files up to ${formatSize(EDIT_LIMIT)}`
  if (content.kind === "binary" || content.text.includes("\u0000")) return `${name} is binary; the editor opens text files`
  return undefined
}

const KINDS = { js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", jsx: "JavaScript (JSX)", ts: "TypeScript", mts: "TypeScript", cts: "TypeScript", tsx: "TypeScript (JSX)",
  json: "JSON", jsonc: "JSON", md: "Markdown", mdx: "Markdown", txt: "text", yml: "YAML", yaml: "YAML", toml: "TOML", ini: "INI", html: "HTML", htm: "HTML", css: "CSS", scss: "Sass",
  py: "Python", rb: "Ruby", go: "Go", rs: "Rust", java: "Java", kt: "Kotlin", swift: "Swift", c: "C", h: "C header", cc: "C++", cpp: "C++", hpp: "C++ header", cs: "C#",
  php: "PHP", sh: "shell script", bash: "shell script", zsh: "shell script", fish: "shell script", sql: "SQL", xml: "XML", svg: "SVG image", csv: "CSV", lock: "lock file", log: "log",
  png: "PNG image", jpg: "JPEG image", jpeg: "JPEG image", gif: "GIF image", webp: "WebP image", ico: "icon", pdf: "PDF", zip: "zip archive", gz: "gzip archive", tgz: "gzip archive",
  tar: "tar archive", wasm: "WebAssembly", env: "environment file" }
const NAMES = { dockerfile: "Dockerfile", makefile: "Makefile", license: "license", ".gitignore": "git ignore list", ".env": "environment file" }

// A short name for what a file holds, from its extension or its whole name.
export function fileKind(name, type) {
  if (type === "directory") return "folder"
  const lower = name.toLowerCase()
  const extension = lower.lastIndexOf(".") > 0 ? lower.slice(lower.lastIndexOf(".") + 1) : ""
  return NAMES[lower] ?? KINDS[extension] ?? (extension ? `${extension} file` : "file")
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  const exponent = Math.min(units.length, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** exponent
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[exponent - 1]}`
}

// The indentation Tab inserts: a tab when most indented lines start with one, otherwise two
// spaces when any line is indented by 2, 6, 10… (block comments' odd leads do not count), four
// when lines are indented by multiples of four, and two in a file with no indentation.
export function indentUnit(text) {
  const leads = text.split("\n").map((line) => /^[\t ]*/.exec(line)[0]).filter(Boolean)
  const tabs = leads.filter((lead) => lead.startsWith("\t")).length
  if (tabs && tabs * 2 >= leads.length) return "\t"
  const spaces = leads.filter((lead) => !lead.includes("\t")).map((lead) => lead.length)
  if (spaces.some((width) => width % 4 === 2)) return "  "
  return spaces.some((width) => width % 4 === 0) ? "    " : "  "
}

// The text area holds plain line breaks, so a file is saved with the ending most of its lines
// use; `mixed` says it also has the other, which saving would change.
export function lineEndings(text) {
  const crlf = text.match(/\r\n/g)?.length ?? 0
  const lf = (text.match(/\n/g)?.length ?? 0) - crlf
  return { eol: crlf > lf ? "\r\n" : "\n", mixed: crlf > 0 && lf > 0 }
}

export function withLineEnding(text, eol) {
  return text.replace(/\r?\n/g, eol)
}

// The /btw panel beside the chat: docked on the right of the room the docks leave it, or over the
// whole of that room. Narrower than DOCK_MIN it has no room beside the chat, so it shows only over
// it, and only while it holds the keys. (The Files panel docks as the terminal does: ./dock-model.js.)
export const DOCK_MIN = 100

export function panelView(panel, columns) {
  const full = panel.full || columns < DOCK_MIN
  return { shown: panel.open && (panel.focused || !full), full, width: full ? columns : Math.max(56, Math.floor(columns / 2)) }
}

// What Revert does to the editor: `disk` is the file's text now (the runtime's, for a read-only
// file), undefined when it is not on disk. The editor takes it and the next save expects it, so
// a file changed on disk since it was opened reverts to the new version; a file gone from disk
// reverts to empty and saving creates it again.
export function revertOf({ dirty, disk, expected }) {
  if (!dirty && disk === expected) return { nothing: true }
  return { text: disk ?? "", expected: disk, changedOnDisk: disk !== expected, gone: disk === undefined }
}

// The panel's undo list once `step` ran and `failed` (its requests that did not) came back: a step
// leaves the list only once done, so a change that fails never loses it.
export function settleUndo(list, step, failed) {
  if (!failed.length) return list.filter((entry) => entry !== step)
  return list.map((entry) => entry === step ? { ...step, requests: failed } : entry)
}
