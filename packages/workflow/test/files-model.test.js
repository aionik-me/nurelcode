import { test } from "node:test"
import assert from "node:assert/strict"
import { chatReferences, treeRows, searchRows, matchPath, panelView, revertOf, settleUndo, DOCK_MIN, statusIndex, readInTurn, upFrom, previewOf, editProblem, fileKind, formatSize, indentUnit, lineEndings, withLineEnding, PREVIEW_LIMIT, EDIT_LIMIT } from "../src/ui/files-model.js"
import { windowOf } from "../src/ui/layout.js"
import { EventEmitter } from "node:events"
import { tuiRuntime } from "../src/engine/ui.js"

test("chat references preserve spaces, distinguish same-name files and never insert literal control keys", () => {
  assert.equal(chatReferences(["a/Scene 1.blend", "b/Scene 1.blend", "a/Scene 1.blend"]), "`./a/Scene 1.blend` `./b/Scene 1.blend`")
  assert.equal(chatReferences(["folder/line\nbreak"]), '"./folder/line\\nbreak"')
})

const node = (filePath, type = "file", extra = {}) => ({ name: filePath.split("/").at(-1), path: filePath, absolute: `/p/${filePath}`, type, ignored: false, ...extra })
const listings = (entries) => new Map(Object.entries(entries).map(([dir, value]) => [dir, Array.isArray(value) ? { nodes: value } : value]))

test("the tree shows each listed folder's entries under it, only for open folders", () => {
  const tree = listings({
    "": [node("src", "directory"), node("dist", "directory", { ignored: true }), node("README.md")],
    src: [node("src/ui", "directory"), node("src/main.js")],
    "src/ui": [node("src/ui/view.jsx")],
  })
  const rows = treeRows({ listings: tree, expanded: new Set(["src"]) })
  assert.deepEqual(rows.map((row) => [row.path, row.depth, row.open]), [["src", 0, true], ["src/ui", 1, false], ["src/main.js", 1, false], ["dist", 0, false], ["README.md", 0, false]],
    "src/ui is listed but closed, so its file stays hidden")
  assert.equal(rows.find((row) => row.path === "dist").ignored, true)
  const deeper = treeRows({ listings: tree, expanded: new Set(["src", "src/ui"]) })
  assert.deepEqual(deeper.map((row) => row.path), ["src", "src/ui", "src/ui/view.jsx", "src/main.js", "dist", "README.md"])
  assert.equal(treeRows({ listings: tree, expanded: new Set(["src/ui"]) }).length, 3, "a folder under a closed one stays hidden even when it was opened before")
})

test("a project holding the runtime's own folder shows no row of it in the tree or the quick search", async () => {
  const native = { "": [{ name: ".opencode", path: ".opencode/", type: "directory" }, { name: "src", path: "src/", type: "directory" }, { name: "readme.txt", path: "readme.txt", type: "file" }],
    src: [{ name: "main.js", path: "src/main.js", type: "file" }] }
  const files = tuiRuntime({ app: { version: "1.19.4" }, keymap: {}, renderer: new EventEmitter(), client: {
    file: { list: async ({ path }) => ({ data: native[path === "." ? "" : path] }) },
    find: { files: async ({ query }) => ({ data: [".opencode/", ".opencode/plans/", ".opencode/package.json", "src/main.js"].filter((found) => found.includes(query)) }) },
  } }).files
  const tree = listings({ "": await files.list(""), src: await files.list("src") })
  const expanded = new Set(["src", ".opencode"])
  const statuses = statusIndex([{ path: "src/main.js", status: "modified" }])
  assert.deepEqual(treeRows({ listings: tree, expanded, status: statuses }).map((row) => row.path), ["src", "src/main.js", "readme.txt"])
  assert.deepEqual(searchRows({ query: "opencode", listings: tree, found: await files.search("opencode"), status: statuses }), [])
  assert.deepEqual(searchRows({ query: "package", listings: tree, found: await files.search("package") }), [])
  assert.deepEqual(searchRows({ query: "main", listings: tree, found: await files.search("main") }).map((row) => row.path), ["src/main.js"])
})

test("an open folder says when it is loading, empty or unreadable", () => {
  const tree = listings({ "": [node("a", "directory"), node("b", "directory"), node("c", "directory"), node("d", "directory")], b: [], c: { error: "denied" }, d: { nodes: [node("d/x")], loading: true } })
  const states = Object.fromEntries(treeRows({ listings: tree, expanded: new Set(["a", "b", "c", "d"]) }).filter((row) => row.depth === 0).map((row) => [row.path, row.state]))
  assert.deepEqual(states, { a: "loading", b: "empty", c: "unreadable", d: "" }, "a refresh keeps the old entries showing")
})

test("git markers: changed files by kind, and every folder above a change", () => {
  const status = statusIndex([{ path: "src/ui/view.jsx", status: "modified", added: 3, removed: 1 }, { path: "new.txt", status: "added", added: 1, removed: 0 },
    { path: "src/gone.js", status: "deleted", added: 0, removed: 9 }])
  const tree = listings({ "": [node("src", "directory"), node("docs", "directory"), node("new.txt")], src: [node("src/ui", "directory"), node("src/main.js")], "src/ui": [node("src/ui/view.jsx")] })
  const markers = Object.fromEntries(treeRows({ listings: tree, expanded: new Set(["src", "src/ui"]), status }).map((row) => [row.path, row.marker]))
  assert.deepEqual(markers, { src: "•", "src/ui": "•", "src/ui/view.jsx": "M", "src/main.js": "", docs: "", "new.txt": "A" })
  assert.equal(status.files.get("src/gone.js").status, "deleted", "a deleted file is not listed, but its folder is marked")
  assert.equal(treeRows({ listings: tree, expanded: new Set() })[0].marker, "", "no status, no markers")
})

test("git markers for every kind local git reports; a path listed twice shows its last listing", () => {
  const status = statusIndex([{ path: "moved.txt", status: "renamed" }, { path: "loose.txt", status: "untracked" }, { path: "both.txt", status: "conflicted" },
    { path: "f.txt", status: "deleted" }, { path: "f.txt", status: "untracked" }])
  const tree = listings({ "": ["moved.txt", "loose.txt", "both.txt", "f.txt"].map((name) => node(name)) })
  assert.deepEqual(treeRows({ listings: tree, expanded: new Set(), status }).map((row) => row.marker), ["R", "U", "C", "U"], "removed from the index, still on disk: untracked")
})

test("git status reads one at a time: requests meanwhile ask for one read after it, and a stopped panel takes no result", async () => {
  const reads = []
  const applied = []
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const turn = readInTurn(() => new Promise((resolve, reject) => reads.push({ resolve, reject })), (result) => applied.push(result))
  turn.run()
  turn.run()
  turn.run()
  turn.run()
  assert.equal(reads.length, 1, "one read under way")
  reads[0].resolve("first")
  await settle()
  assert.deepEqual([applied, reads.length], [["first"], 2], "the result lands, then a single read follows for the three requests")
  reads[1].resolve("second")
  await settle()
  assert.deepEqual([applied, reads.length], [["first", "second"], 2], "nothing asked meanwhile, nothing more read")
  turn.run()
  reads[2].reject(new Error("the runtime did not answer"))
  await settle()
  assert.deepEqual(applied, ["first", "second"], "a failed read keeps the marks it had")
  turn.run()
  turn.run()
  turn.stop()
  reads[3].resolve("late")
  await settle()
  turn.run()
  assert.deepEqual([applied, reads.length], [["first", "second"], 4], "after stop: no result applied, no read after it, none started")
})

test("sizes known on this machine reach the rows", () => {
  const rows = treeRows({ listings: listings({ "": [node("a.txt"), node("src", "directory")] }), expanded: new Set(), sizes: new Map([["a.txt", 2048]]) })
  assert.equal(rows[0].size, 2048)
  assert.equal(rows[1].size, undefined)
})

test("the quick search ranks whole names, then name starts, names, paths, then letters by path segment", () => {
  const paths = ["docs/notes.md", "docs/release-notes.md", "src/notes-view.jsx", "notes/index.md", "packages/workflow/src/ui/files-model.js", "src/nested/other.txt"]
  const ranked = (query) => paths.map((item) => [item, matchPath(query, item)]).filter((pair) => pair[1] !== undefined).sort((a, b) => b[1] - a[1]).map((pair) => pair[0])
  assert.deepEqual(ranked("notes"), ["docs/notes.md", "src/notes-view.jsx", "docs/release-notes.md", "notes/index.md"], "whole name, name start, inside a name, inside the path")
  assert.deepEqual(ranked("NOTES  md"), ["docs/notes.md", "docs/release-notes.md", "notes/index.md"], "case-insensitive; every word must match")
  assert.deepEqual(ranked("wf/ui/fm"), ["packages/workflow/src/ui/files-model.js"], "each part's letters in order within successive segments")
  assert.equal(ranked("ui/wf").length, 0, "segments must come in order")
  assert.ok(matchPath("fmodel", "packages/workflow/src/ui/files-model.js") > matchPath("fmodel", "f-model-dir/x/other.js"), "a fuzzy match in the file's name beats one in a folder")
  assert.ok(matchPath("notes", "a/notes.md") > matchPath("notes", "a/b/c/notes.md"), "shorter paths first within a tier")
  assert.equal(matchPath("   ", "notes.md"), undefined, "an empty query matches nothing")
  assert.equal(matchPath("zz", "notes.md"), undefined)
})

test("search rows merge listed paths with the runtime's matches, ranked, once each", () => {
  const tree = listings({ "": [node("src", "directory"), node("view.md")], src: [node("src/ui", "directory"), node("src/View.js")], "src/ui": [node("src/ui/view.jsx")] })
  const rows = searchRows({ query: "  VIEW ", listings: tree })
  assert.deepEqual(rows.map((row) => row.path), ["view.md", "src/View.js", "src/ui/view.jsx"], "listed folders count even when closed; shorter paths first")
  assert.ok(rows.every((row) => row.depth === 0 && row.label === row.path))
  const merged = searchRows({ query: "view", listings: tree, found: ["src/View.js", "lib/old/", "lib/old/view.ts", "lib/old/view.ts", "lib/vxixexw.txt"] })
  assert.deepEqual(merged.map((row) => [row.path, row.type]), [["view.md", "file"], ["src/View.js", "file"], ["lib/old/view.ts", "file"], ["src/ui/view.jsx", "file"], ["lib/vxixexw.txt", "file"], ["lib/old", "directory"]],
    "found paths are added once (a trailing slash is a folder); what the runtime found but the ranking does not match comes last")
  assert.equal(merged.find((row) => row.path === "lib/old/view.ts").name, "view.ts")
  assert.deepEqual(searchRows({ query: "   ", listings: tree, found: ["x"] }), [], "an empty query shows the tree instead")
  assert.equal(searchRows({ query: "v", listings: tree, found: Array.from({ length: 900 }, (_, i) => `f${i}/v.txt`) }).length, 200)
})

test("left or backspace closes an open folder, otherwise selects the folder above", () => {
  const expanded = new Set(["src"])
  assert.deepEqual(upFrom({ path: "src", type: "directory" }, expanded), { collapse: "src" })
  assert.deepEqual(upFrom({ path: "src/ui/view.jsx", type: "file" }, expanded), { select: "src/ui" })
  assert.deepEqual(upFrom({ path: "lib", type: "directory" }, expanded), {}, "a closed top-level folder stays")
  assert.deepEqual(upFrom(undefined, expanded), {})
})

test("the preview shows text lines, and says why when a file is binary, an image, too large or empty", () => {
  const text = previewOf({ kind: "text", text: "first\r\n\tsecond\nthird" })
  assert.equal(text.kind, "text")
  assert.deepEqual(text.lines, ["first", "    second", "third"], "tabs expand and CRLF splits like LF")
  assert.equal(previewOf({ kind: "binary", mediaType: "application/zip" }).message, "Binary file (application/zip): no preview")
  assert.match(previewOf({ kind: "binary", byteLength: 768, mediaType: "image/png", get bytes() { throw new Error("A binary preview must not decode the payload") } }).message, /^Image \(image\/png\), about 768 B/)
  assert.equal(previewOf({ kind: "text", text: "a\u0000b" }).kind, "binary")
  assert.equal(previewOf({ kind: "text", text: "" }).kind, "empty")
  assert.match(previewOf({ kind: "text", text: "x".repeat(PREVIEW_LIMIT + 1) }).message, /over the 256 KB preview limit/)
  assert.equal(previewOf({ kind: "text", text: "é".repeat(PREVIEW_LIMIT / 2 + 1) }).kind, "large", "the limit counts bytes, not characters")
  assert.match(previewOf(undefined, 3 * 1024 * 1024).message, /^3\.0 MB, over the 256 KB/, "a size known on this machine skips the read")
})

test("the editor opens text up to its limit, and says why it does not open anything else", () => {
  assert.equal(editProblem({ kind: "text", text: "hello" }, "a.txt"), undefined)
  assert.equal(editProblem({ kind: "text", text: "x".repeat(PREVIEW_LIMIT + 1) }, "a.txt"), undefined, "beyond the preview limit, still editable")
  assert.equal(editProblem({ kind: "binary" }, "a.zip"), "a.zip is binary; the editor opens text files")
  assert.match(editProblem({ kind: "binary", byteLength: 3, mediaType: "image/png" }, "a.png"), /is binary/)
  assert.match(editProblem({ kind: "text", text: "a\u0000" }, "a.dat"), /is binary/)
  assert.equal(editProblem({ kind: "text", text: "x".repeat(EDIT_LIMIT + 1) }, "big.log"), "big.log is 2.0 MB; the editor opens files up to 2.0 MB")
  assert.equal(editProblem(undefined, "movie.mp4", 3 * 1024 ** 3), "movie.mp4 is 3.0 GB; the editor opens files up to 2.0 MB", "a size known before the read refuses the file unread")
  assert.equal(editProblem({ kind: "text", text: "small" }, "a.txt", 5), undefined, "a size within the limit leaves the content to decide")
  assert.match(editProblem({ kind: "binary" }, "a.bin", 3), /is binary/)
})

test("file kinds and sizes read naturally", () => {
  assert.equal(fileKind("tui.jsx", "file"), "JavaScript (JSX)")
  assert.equal(fileKind("Dockerfile", "file"), "Dockerfile")
  assert.equal(fileKind(".gitignore", "file"), "git ignore list")
  assert.equal(fileKind("archive.weird", "file"), "weird file")
  assert.equal(fileKind("README", "file"), "file")
  assert.equal(fileKind("src", "directory"), "folder")
  assert.equal(formatSize(0), "0 B")
  assert.equal(formatSize(1023), "1023 B")
  assert.equal(formatSize(1024), "1.0 KB")
  assert.equal(formatSize(PREVIEW_LIMIT), "256 KB")
  assert.equal(formatSize(1.5 * 1024 * 1024), "1.5 MB")
})

test("Tab inserts the file's own indentation", () => {
  assert.equal(indentUnit("a\n\tb\n\t\tc\n"), "\t")
  assert.equal(indentUnit("a\n  b\n    c\n"), "  ")
  assert.equal(indentUnit("/**\n * doc\n */\nf() {\n    x\n        y\n}"), "    ", "a block comment's one-space lead is not the indentation")
  assert.equal(indentUnit("no indentation"), "  ")
})

test("saving keeps the file's line endings", () => {
  assert.deepEqual(lineEndings("a\r\nb\r\n"), { eol: "\r\n", mixed: false })
  assert.deepEqual(lineEndings("a\nb"), { eol: "\n", mixed: false })
  assert.deepEqual(lineEndings("one line"), { eol: "\n", mixed: false })
  assert.deepEqual(lineEndings("a\r\nb\nc\nd\n"), { eol: "\n", mixed: true }, "the ending most lines use wins")
  assert.deepEqual(lineEndings("a\r\nb\r\nc\n"), { eol: "\r\n", mixed: true })
  assert.equal(withLineEnding("a\nb\r\nc\n", "\r\n"), "a\r\nb\r\nc\r\n")
  assert.equal(withLineEnding("a\r\nb\n", "\n"), "a\nb\n")
})

test("a long list shows a window around the selection", () => {
  assert.deepEqual(windowOf(100, 50, 10), { start: 45, end: 55 })
  assert.deepEqual(windowOf(100, 2, 10), { start: 0, end: 10 })
  assert.deepEqual(windowOf(100, 99, 10), { start: 90, end: 100 })
  assert.deepEqual(windowOf(3, 1, 10), { start: 0, end: 3 })
})

test("the /btw panel docks on the right of the chat's room, and on a narrow terminal shows over it only while it has the keys", () => {
  assert.deepEqual(panelView({ open: true, focused: true, full: false }, 140), { shown: true, full: false, width: 70 })
  assert.deepEqual(panelView({ open: true, focused: false, full: false }, 140), { shown: true, full: false, width: 70 }, "it stays beside the chat without the keys")
  assert.equal(panelView({ open: true, focused: true, full: false }, DOCK_MIN).width, 56, "never narrower than its answers need")
  assert.deepEqual(panelView({ open: true, focused: true, full: false }, DOCK_MIN - 20), { shown: true, full: true, width: DOCK_MIN - 20 })
  assert.equal(panelView({ open: true, focused: false, full: false }, DOCK_MIN - 20).shown, false)
  assert.equal(panelView({ open: false, focused: false, full: false }, 140).shown, false)
})

test("revert takes the file's text on disk, and says when that changed since it was opened", () => {
  assert.deepEqual(revertOf({ dirty: false, disk: "a\n", expected: "a\n" }), { nothing: true })
  assert.deepEqual(revertOf({ dirty: true, disk: "a\n", expected: "a\n" }), { text: "a\n", expected: "a\n", changedOnDisk: false, gone: false })
  assert.deepEqual(revertOf({ dirty: false, disk: "b\n", expected: "a\n" }), { text: "b\n", expected: "b\n", changedOnDisk: true, gone: false }, "no edits, but disk moved on")
  assert.deepEqual(revertOf({ dirty: true, disk: undefined, expected: "a\n" }), { text: "", expected: undefined, changedOnDisk: true, gone: true }, "deleted on disk: empty, and saving creates it")
  assert.deepEqual(revertOf({ dirty: false, disk: undefined, expected: undefined }), { nothing: true }, "a new file not typed into yet")
  assert.deepEqual(revertOf({ dirty: true, disk: undefined, expected: undefined }), { text: "", expected: undefined, changedOnDisk: false, gone: true }, "a new file empties")
})

test("an undo step leaves the panel's list only once it is done; what failed stays to try again", () => {
  const first = { label: "making a/", requests: [{ op: "delete", paths: ["a"] }] }
  const last = { label: "moving 2 items", requests: [{ op: "move", path: "x", to: "y" }, { op: "move", path: "p", to: "q" }] }
  assert.deepEqual(settleUndo([first, last], last, []), [first], "done: it leaves the list")
  assert.deepEqual(settleUndo([first, last], last, [last.requests[1]]), [first, { label: "moving 2 items", requests: [last.requests[1]] }], "half done: the rest stays")
  assert.deepEqual(settleUndo([first, last], last, last.requests), [first, last], "failed: the step stays as it was")
  assert.deepEqual(settleUndo([first], last, []), [first], "a step no longer on the list changes nothing")
})
