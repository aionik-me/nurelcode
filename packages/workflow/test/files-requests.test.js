import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { FILE_REQUESTS, serveFileRequest, textHash } from "../src/files.js"
import { remoteFiles } from "../src/ui/files-remote.js"
import { addImage, readLibrary } from "../src/image-library.js"
import inlineCommandsPlugin from "../src/inline-commands-plugin.js"
import { solidPNG as png } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

const ID = "0123456789abcdef"
const line = (fields) => `${FILE_REQUESTS.command} ${JSON.stringify({ id: ID, ...fields })}`
const base64 = (text) => Buffer.from(text).toString("base64")
const save = (fields) => line({ op: "save", allowHarness: false, overwrite: false, ...fields })

async function project(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-file-requests-")))
  removeLast(t, base)
  const root = path.join(base, "project")
  await mkdir(path.join(root, "src"), { recursive: true })
  await mkdir(path.join(root, ".git"))
  await mkdir(path.join(root, ".nurel", "notes"), { recursive: true })
  await writeFile(path.join(root, "src", "main.js"), "console.log(1)\n")
  await writeFile(path.join(root, ".git", "config"), "[core]\n")
  await writeFile(path.join(base, "outside.txt"), "secret\n")
  return { base, root }
}

// The plugin as the runtime loads it, with a client that answers what the runtime would: the
// files session's title, and the TUI events and toasts it is sent.
async function plugin(t, root, titles = { ses_files: FILE_REQUESTS.session }) {
  const calls = { publish: [], lookups: 0 }
  const client = {
    tui: { publish: async (request) => { calls.publish.push(request.body.properties.command) }, showToast: async () => {} },
    session: { get: async (request) => { calls.lookups++; return titles[request.path.id] ? { data: { id: request.path.id, title: titles[request.path.id] } } : { error: { name: "NotFoundError" } } } },
  }
  const hooks = await inlineCommandsPlugin({ directory: root, client }, { workspace: root, coordinator: "nurel", chatAgents: [] })
  // As the runtime runs a prompt's chat.message hooks: the message is saved only if every hook
  // passes. No agent is named, as the panel sends it.
  const message = async (text, sessionID = "ses_files", extra = {}) => {
    const output = { message: { id: "msg_files", sessionID, role: "user" }, parts: [{ type: "text", text, ...extra }] }
    return hooks["chat.message"]({ sessionID, messageID: "msg_files" }, output).then(() => "stored", (reason) => reason === undefined ? "refused" : Promise.reject(reason))
  }
  const result = async (id = ID) => JSON.parse(await readFile(path.join(root, FILE_REQUESTS.results, `${id}.json`), "utf8"))
  return { calls, message, result }
}

test("a save goes through the local save's guard: inside the project, out of .git, not through a symlink that leads out", async (t) => {
  const { base, root } = await project(t)
  await symlink(path.join(base, "outside.txt"), path.join(root, "escape.txt"))
  for (const [where, message] of [["../outside.txt", /is outside the project folder/], [path.join(base, "outside.txt"), /is not a path inside the project/],
    [".git/config", /is inside \.git/], ["escape.txt", /leads outside the project folder/], ["missing/new.txt", /The folder missing does not exist/]]) {
    const result = await serveFileRequest(root, save({ path: where, expected: null, text: base64("x\n"), overwrite: true }))
    assert.equal(result.status, "error", where)
    assert.match(result.message, message, where)
  }
  assert.equal(await readFile(path.join(base, "outside.txt"), "utf8"), "secret\n")
  assert.equal(await readFile(path.join(root, ".git", "config"), "utf8"), "[core]\n")
})

test("a save is atomic, keeps the file's mode and leaves no temporary file, and its result names what is on disk now", async (t) => {
  const { root } = await project(t)
  const file = path.join(root, "src", "main.js")
  await chmod(file, 0o750)
  const text = "console.log(2)\r\nconst é = 1\n"
  assert.deepEqual(await serveFileRequest(root, save({ path: "src/main.js", expected: textHash("console.log(1)\n"), text: base64(text) })), { id: ID, status: "ok", sha256: textHash(text) })
  assert.equal(await readFile(file, "utf8"), text, "the bytes arrive as sent, line endings included")
  assert.equal((await stat(file)).mode & 0o7777, 0o750)
  assert.deepEqual(await readdir(path.join(root, "src")), ["main.js"])
})

test("a file that changed since it was opened is a conflict and stays as it is, unless the user chose to overwrite it", async (t) => {
  const { root } = await project(t)
  const file = path.join(root, "src", "main.js")
  await writeFile(file, "someone else\n")
  const conflict = await serveFileRequest(root, save({ path: "src/main.js", expected: textHash("console.log(1)\n"), text: base64("mine\n") }))
  assert.equal(conflict.status, "conflict")
  assert.match(conflict.message, /changed on disk since you opened it; not saved/)
  assert.equal(await readFile(file, "utf8"), "someone else\n")
  await rm(file)
  assert.match((await serveFileRequest(root, save({ path: "src/main.js", expected: textHash("someone else\n"), text: base64("mine\n") }))).message, /was deleted on disk/)
  assert.equal((await serveFileRequest(root, save({ path: "src/main.js", expected: textHash("someone else\n"), text: base64("mine\n"), overwrite: true }))).status, "ok")
  assert.equal(await readFile(file, "utf8"), "mine\n")
  assert.deepEqual(await readdir(path.join(root, "src")), ["main.js"], "no temporary file is left behind")
})

test("a new file is created only where nothing exists yet; check says so first", async (t) => {
  const { root } = await project(t)
  assert.deepEqual(await serveFileRequest(root, line({ op: "check", path: "src/notes.md" })), { id: ID, status: "ok", harness: false })
  assert.equal((await serveFileRequest(root, save({ path: "src/notes.md", expected: null, text: base64("# Notes\n") }))).status, "ok")
  assert.equal(await readFile(path.join(root, "src", "notes.md"), "utf8"), "# Notes\n")
  assert.match((await serveFileRequest(root, line({ op: "check", path: "src/notes.md" }))).message, /already exists/)
  const again = await serveFileRequest(root, save({ path: "src/notes.md", expected: null, text: base64("again\n") }))
  assert.deepEqual([again.status, again.message], ["conflict", "src/notes.md now exists on disk; not saved, so it is not overwritten"])
  assert.equal(await readFile(path.join(root, "src", "notes.md"), "utf8"), "# Notes\n")
})

test("a .nurel folder needs the user's confirmation, which open and check tell the panel to ask for", async (t) => {
  const { root } = await project(t)
  assert.deepEqual(await serveFileRequest(root, line({ op: "check", path: ".nurel/notes/a.md" })), { id: ID, status: "ok", harness: true })
  const refused = await serveFileRequest(root, save({ path: ".nurel/notes/a.md", expected: null, text: base64("x\n") }))
  assert.deepEqual([refused.status, refused.message], ["harness", ".nurel/notes/a.md is in a NurelCode harness folder (.nurel); confirm before saving there"])
  await assert.rejects(stat(path.join(root, ".nurel", "notes", "a.md")), { code: "ENOENT" })
  assert.equal((await serveFileRequest(root, save({ path: ".nurel/notes/a.md", expected: null, text: base64("x\n"), allowHarness: true }))).status, "ok")
  assert.deepEqual(await serveFileRequest(root, line({ op: "open", path: ".nurel/notes/a.md" })), { id: ID, status: "ok", text: base64("x\n"), harness: true })
})

test("open sends the server's exact text, which the runtime's own read trims; a missing, binary or oversized file says why", async (t) => {
  const { root } = await project(t)
  await writeFile(path.join(root, "spaced.txt"), "\n  indented\n\n")
  assert.deepEqual(await serveFileRequest(root, line({ op: "open", path: "spaced.txt" })), { id: ID, status: "ok", text: base64("\n  indented\n\n"), harness: false })
  assert.deepEqual(await serveFileRequest(root, line({ op: "open", path: "gone.txt" })), { id: ID, status: "missing", message: "gone.txt is not on the server" })
  await writeFile(path.join(root, "image.bin"), Buffer.from([1, 0, 2]))
  assert.match((await serveFileRequest(root, line({ op: "open", path: "image.bin" }))).message, /is binary/)
  await writeFile(path.join(root, "big.txt"), "x".repeat(2 * 1024 * 1024 + 1))
  assert.match((await serveFileRequest(root, line({ op: "open", path: "big.txt" }))).message, /the editor opens files up to 2\.0 MB/)
  assert.match((await serveFileRequest(root, line({ op: "open", path: ".git/config" }))).message, /inside \.git/)
  assert.deepEqual(await serveFileRequest(root, line({ op: "probe" })), { id: ID, status: "ok" })
})

test("sizes measures files through the guard, as the panel measures its own machine's; a folder, a missing file or a path leading out has none", async (t) => {
  const { base, root } = await project(t)
  await symlink(path.join(base, "outside.txt"), path.join(root, "escape.txt"))
  await writeFile(path.join(root, "big.bin"), Buffer.alloc(3000))
  const paths = ["src/main.js", "big.bin", "src", "gone.txt", "escape.txt", "../outside.txt", path.join(base, "outside.txt"), ".git/config", ""]
  assert.deepEqual(await serveFileRequest(root, line({ op: "sizes", paths })), { id: ID, status: "ok", sizes: { "src/main.js": 15, "big.bin": 3000, src: null, "gone.txt": null,
    "escape.txt": null, "../outside.txt": null, [path.join(base, "outside.txt")]: null, ".git/config": null, "": null } })
  for (const malformed of ["src/main.js", [1], Array(FILE_REQUESTS.measureLimit + 1).fill("src/main.js")])
    assert.deepEqual(await serveFileRequest(root, line({ op: "sizes", paths: malformed })), { id: ID, status: "error", message: `A size request names up to ${FILE_REQUESTS.measureLimit} paths` })
})

test("images sends the image library's records of images named by their sha256, and tags sets the user's tags there, as e does on this machine", async (t) => {
  const { root } = await project(t)
  const first = await addImage(root, png(12, 12, [6, 6, 6]), { source: "screenshot", subject: "view:/", at: 1 })
  const kept = await addImage(root, png(12, 12, [7, 7, 7]), { source: "read", path: "pic.png", subject: "view:/", at: 2 })
  const unknown = "f".repeat(64)
  assert.deepEqual(await serveFileRequest(root, line({ op: "images", hashes: [kept.hash, unknown] })),
    { id: ID, status: "ok", entries: { [kept.hash]: { record: kept, versions: `version 2 of 2 · first ${first.id}` }, [unknown]: null } })
  const tagged = await serveFileRequest(root, line({ op: "tags", hash: kept.hash, tags: ["Hero", "#login"] }))
  assert.equal(tagged.status, "ok")
  assert.deepEqual(tagged.entry.record.tags, ["hero", "login"], "kept as the library keeps a user's tags")
  assert.deepEqual((await readLibrary(root)).records.get(kept.hash).tags, ["hero", "login"])
  assert.deepEqual(await serveFileRequest(root, line({ op: "tags", hash: kept.hash, tags: ["no spaces"] })),
    { id: ID, status: "error", message: "A tag is one word of letters, digits, - _ or . (at most 32): no spaces" })
  assert.deepEqual(await serveFileRequest(root, line({ op: "tags", hash: unknown, tags: ["x"] })), { id: ID, status: "missing", message: "The image is no longer in the server's image library" })
  for (const hashes of ["abc", [kept.hash.toUpperCase()], [1], Array(FILE_REQUESTS.imageLimit + 1).fill(kept.hash)])
    assert.deepEqual(await serveFileRequest(root, line({ op: "images", hashes })), { id: ID, status: "error", message: `An image request names up to ${FILE_REQUESTS.imageLimit} images by their sha256` })
  for (const fields of [{ hash: "abc", tags: [] }, { hash: kept.hash, tags: "hero" }, { hash: kept.hash, tags: [1] }])
    assert.deepEqual(await serveFileRequest(root, line({ op: "tags", ...fields })), { id: ID, status: "error", message: "A tags request names an image by its sha256 and its tags as words" })
  // A server with no library sends no records, and a tag makes none.
  const { root: bare } = await project(t)
  assert.deepEqual(await serveFileRequest(bare, line({ op: "images", hashes: [kept.hash] })), { id: ID, status: "ok", entries: { [kept.hash]: null } })
  assert.equal((await serveFileRequest(bare, line({ op: "tags", hash: kept.hash, tags: ["x"] }))).status, "missing")
  await assert.rejects(stat(path.join(bare, ".nurel", "images")), { code: "ENOENT" })
})

test("text over the 2 MB limit is refused before anything is written, the oversized line still answered by its id", async (t) => {
  const { root } = await project(t)
  const refused = await serveFileRequest(root, save({ path: "src/big.txt", expected: null, text: base64("x".repeat(FILE_REQUESTS.textLimit + 1)) }))
  assert.deepEqual(refused, { id: ID, status: "error", message: "The text is 2.0 MB, over the 2.0 MB limit; nothing was saved" }, "a byte over fits the line, not the limit")
  const huge = await serveFileRequest(root, save({ path: "src/big.txt", expected: null, text: base64("x".repeat(FILE_REQUESTS.textLimit + 64 * 1024)) }))
  assert.deepEqual(huge, { id: ID, status: "error", message: "The request is over the 2.0 MB limit for a file's text; nothing was saved" }, "a longer line is refused unread")
  await assert.rejects(stat(path.join(root, "src", "big.txt")), { code: "ENOENT" })
  assert.equal((await serveFileRequest(root, save({ path: "src/big.txt", expected: null, text: base64("x".repeat(FILE_REQUESTS.textLimit)) }))).status, "ok", "the limit itself fits")
})

test("a malformed request is answered with what is wrong, and one without an id is not answered at all", async (t) => {
  const { root } = await project(t)
  const wrong = async (text) => {
    const result = await serveFileRequest(root, text)
    assert.equal(result.status, "error", text.slice(0, 80))
    return result.message
  }
  assert.match(await wrong(`${FILE_REQUESTS.command} {"id":"${ID}", oops`), /not a JSON object/)
  assert.match(await wrong(`${FILE_REQUESTS.command} {"id":"${ID}"}`), /Unknown file request undefined/)
  assert.match(await wrong(line({ op: "chmod", path: "src/main.js" })), /Unknown file request "chmod"/)
  assert.match(await wrong(line({ op: "delete", path: "src/main.js" })), /A delete names 1 to 1000 paths/)
  assert.match(await wrong(line({ op: "open" })), /names no file/)
  assert.match(await wrong(line({ op: "open", path: "src/\0main.js" })), /names no file/)
  assert.match(await wrong(save({ path: "src/main.js", text: base64("x") })), /which version of the file it replaces/)
  assert.match(await wrong(save({ path: "src/main.js", expected: "abc", text: base64("x") })), /which version of the file it replaces/)
  assert.match(await wrong(save({ path: "src/main.js", expected: null, text: "not base64!" })), /not base64/)
  assert.match(await wrong(save({ path: "src/main.js", expected: null, text: 7 })), /not base64/)
  assert.match(await wrong(save({ path: "src/main.js", expected: null, text: Buffer.from([0x63, 0xe9]).toString("base64") })), /not UTF-8/)
  assert.match(await wrong(save({ path: "src/main.js", expected: null, text: base64("x"), overwrite: "yes" })), /not true or false/)
  for (const text of [`${FILE_REQUESTS.command} []`, `${FILE_REQUESTS.command} {"op":"probe"}`, `${FILE_REQUESTS.command} {"id":"ABC","op":"probe"}`, `${FILE_REQUESTS.command} nonsense`])
    assert.equal(await serveFileRequest(root, text), undefined, text)
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "console.log(1)\n")
})

test("the plugin refuses a file request in the files session, so it is never stored and starts no turn; its result is recorded and announced", async (t) => {
  const { root } = await project(t)
  const s = await plugin(t, root)
  assert.equal(await s.message(save({ path: "src/main.js", expected: textHash("console.log(1)\n"), text: base64("changed\n") })), "refused")
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "changed\n")
  assert.deepEqual(await s.result(), { id: ID, status: "ok", sha256: textHash("changed\n") })
  assert.deepEqual(s.calls.publish, [`nurel.file:${ID}:ok`])
  const other = "fedcba9876543210"
  assert.equal(await s.message(`${FILE_REQUESTS.command} ${JSON.stringify({ id: other, op: "save", path: "src/main.js", expected: textHash("console.log(1)\n"), text: base64("late\n") })}`), "refused")
  assert.equal((await s.result(other)).status, "conflict")
  assert.deepEqual(s.calls.publish, [`nurel.file:${ID}:ok`, `nurel.file:${other}:conflict`])
  assert.equal(s.calls.lookups, 1, "the files session is looked up once")
  assert.equal(await s.message(`${FILE_REQUESTS.command} {"op":"probe"}`), "refused", "a request it cannot answer is refused too")
  assert.equal(s.calls.publish.length, 2)
})

test("outside the files session a file request is an ordinary message, and a synthetic part is never one", async (t) => {
  const { root } = await project(t)
  const s = await plugin(t, root, { ses_files: FILE_REQUESTS.session, ses_main: "Main chat" })
  const request = save({ path: "src/main.js", expected: textHash("console.log(1)\n"), text: base64("from main\n") })
  assert.equal(await s.message(request, "ses_main"), "stored", "typed in main's chat it does not write")
  assert.equal(await s.message(request, "ses_gone"), "stored", "a session the runtime does not know is not the files session")
  assert.equal(await s.message(request, "ses_files", { synthetic: true }), "stored")
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "console.log(1)\n")
  await assert.rejects(readdir(path.join(root, FILE_REQUESTS.results)), { code: "ENOENT" })
  assert.deepEqual(s.calls.publish, [])
})

test("a result is for this user only and stays inside the project and out of git; a .nurel leading elsewhere gets none", async (t) => {
  const { base, root } = await project(t)
  const s = await plugin(t, root)
  assert.equal(await s.message(line({ op: "open", path: "src/main.js" })), "refused")
  assert.equal((await stat(path.join(root, FILE_REQUESTS.results, `${ID}.json`))).mode & 0o777, 0o600, "it can hold a file's text")
  assert.equal(await readFile(path.join(root, ".nurel", ".gitignore"), "utf8"), "*\n")
  const elsewhere = path.join(base, "elsewhere")
  await mkdir(elsewhere)
  const other = path.join(base, "other")
  await mkdir(path.join(other, "src"), { recursive: true })
  await writeFile(path.join(other, "src", "main.js"), "private\n")
  await symlink(elsewhere, path.join(other, ".nurel"))
  const leading = await plugin(t, other)
  assert.equal(await leading.message(line({ op: "open", path: "src/main.js" })), "refused")
  assert.deepEqual(await readdir(path.join(elsewhere, "files-results")), [], "no file's text is written outside the project")
  assert.deepEqual(leading.calls.publish, [])
})

test("a result left older than its life by a restart goes with the next request", async (t) => {
  const { root } = await project(t)
  const s = await plugin(t, root)
  const folder = path.join(root, FILE_REQUESTS.results)
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, "aaaaaaaaaaaaaaaa.json"), "{}")
  await utimes(path.join(folder, "aaaaaaaaaaaaaaaa.json"), new Date(Date.now() - 120000), new Date(Date.now() - 120000))
  await writeFile(path.join(folder, "bbbbbbbbbbbbbbbb.json"), "{}")
  assert.equal(await s.message(line({ op: "probe" })), "refused")
  assert.deepEqual((await readdir(folder)).sort(), [`${ID}.json`, "bbbbbbbbbbbbbbbb.json"])
})

// The panel's calls, sent through the plugin as the runtime would deliver them, and read back as
// the owned file view does: display text, empty for a file that is not there.
async function panel(t, root, deliver) {
  const s = await plugin(t, root)
  const sent = []
  const send = async (title, text) => {
    sent.push({ title, text })
    return deliver ? deliver(text) : { [await s.message(text)]: true }
  }
  const read = async (relative) => ({ kind: "text", text: (await readFile(path.join(root, relative), "utf8").catch(() => "")).trim() })
  return { files: remoteFiles(send, read), sent, plugin: s }
}

test("the panel's remote calls behave as the local ones: open, save verified on reading back, conflict, revert and a new file", async (t) => {
  const { root } = await project(t)
  const p = await panel(t, root)
  assert.equal(await p.files.probe(), true)
  assert.equal(p.sent[0].title, FILE_REQUESTS.session)
  const opened = await p.files.open("src/main.js")
  assert.deepEqual(opened, { text: "console.log(1)\n", harness: false }, "the exact text, final line break included")
  await p.files.save("src/main.js", "console.log(2)\n", { expected: opened.text })
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "console.log(2)\n")
  await writeFile(path.join(root, "src", "main.js"), "someone else\n")
  await assert.rejects(p.files.save("src/main.js", "mine\n", { expected: "console.log(2)\n" }), { code: "ECHANGED", message: /changed on disk since you opened it/ })
  assert.equal(await p.files.read("src/main.js"), "someone else\n", "Revert reads the server's text")
  await p.files.save("src/main.js", "mine\n", { expected: "console.log(2)\n", overwrite: true })
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "mine\n")
  assert.equal(await p.files.read("src/gone.js"), undefined)
  assert.deepEqual(await p.files.check(".nurel/notes/new.md"), { harness: true })
  await assert.rejects(p.files.save(".nurel/notes/new.md", "x\n", {}), /confirm before saving there/)
  await p.files.save(".nurel/notes/new.md", "x\n", { allowHarness: true })
  await assert.rejects(p.files.check(".nurel/notes/new.md"), /already exists/)
  assert.deepEqual((await p.files.open("../outside.txt")).reason, "../outside.txt is outside the project folder")
})

// Attached from elsewhere, the panel learns a file's size from the server before it reads the file
// whole through the runtime, which sends all of it, however large.
test("the panel measures the server's files, at most measureLimit a request; a server that measures none leaves every size unknown", async (t) => {
  const { root } = await project(t)
  await writeFile(path.join(root, "huge.log"), Buffer.alloc(300 * 1024))
  const p = await panel(t, root)
  assert.deepEqual(await p.files.sizes(["src/main.js", "huge.log", "src", "gone.txt"]), new Map([["src/main.js", 15], ["huge.log", 300 * 1024], ["src", undefined], ["gone.txt", undefined]]))
  const many = Array.from({ length: FILE_REQUESTS.measureLimit + 5 }, (_, index) => `src/f${index}.txt`)
  assert.deepEqual([...(await p.files.sizes(many)).keys()], many.slice(0, FILE_REQUESTS.measureLimit), "the rest are measured when they are about to be read")
  const sent = p.sent.length
  assert.deepEqual(await p.files.sizes([]), new Map())
  assert.equal(p.sent.length, sent, "nothing to measure sends nothing")
  // A NurelCode from before size requests answers as it answers any request it does not know.
  const older = await panel(t, root, async (text) => {
    const id = JSON.parse(text.slice(FILE_REQUESTS.command.length + 1)).id
    await mkdir(path.join(root, FILE_REQUESTS.results), { recursive: true })
    await writeFile(path.join(root, FILE_REQUESTS.results, `${id}.json`), JSON.stringify({ id, status: "error", message: 'Unknown file request "sizes"' }))
    return { refused: true }
  })
  assert.deepEqual(await older.files.sizes(["src/main.js", "huge.log"]), new Map([["src/main.js", undefined], ["huge.log", undefined]]))
  const away = await panel(t, root, async () => ({ error: { data: { message: "connection refused" } } }))
  assert.deepEqual(await away.files.sizes(["huge.log"]), new Map([["huge.log", undefined]]))
})

// Attached from elsewhere, the image viewer shows the server's library record of an image (its id,
// caption, tags and versions) and e keeps the user's tags there.
test("the panel reads and tags the server's image library; a server that shares none leaves every record unknown", async (t) => {
  const { root } = await project(t)
  const kept = await addImage(root, png(10, 10, [3, 3, 3]), { source: "read", path: "pic.png" })
  const unknown = "e".repeat(64)
  const p = await panel(t, root)
  assert.deepEqual(await p.files.images([kept.hash, unknown]), new Map([[kept.hash, { record: JSON.parse(JSON.stringify(kept)) }], [unknown, null]]), "an image without versions has none to say")
  const many = Array.from({ length: FILE_REQUESTS.imageLimit + 3 }, (_, index) => index.toString(16).padStart(64, "0"))
  assert.deepEqual([...(await p.files.images(many)).keys()], many.slice(0, FILE_REQUESTS.imageLimit))
  assert.deepEqual((await p.files.tags(kept.hash, ["hero"])).record.tags, ["hero"])
  assert.deepEqual((await readLibrary(root)).records.get(kept.hash).tags, ["hero"], "kept in the server's library")
  assert.equal(await p.files.tags(unknown, ["hero"]), undefined, "an image the library no longer has")
  await assert.rejects(p.files.tags(kept.hash, ["two words"]), /A tag is one word/)
  // A NurelCode from before image requests answers as it answers any request it does not know.
  const older = await panel(t, root, async (text) => {
    const id = JSON.parse(text.slice(FILE_REQUESTS.command.length + 1)).id
    await mkdir(path.join(root, FILE_REQUESTS.results), { recursive: true })
    await writeFile(path.join(root, FILE_REQUESTS.results, `${id}.json`), JSON.stringify({ id, status: "error", message: 'Unknown file request "images"' }))
    return { refused: true }
  })
  assert.equal(await older.files.images([kept.hash]), undefined)
  const away = await panel(t, root, async () => ({ error: { data: { message: "connection refused" } } }))
  assert.equal(await away.files.images([kept.hash]), undefined)
})

test("a save is reported only once the file reads back as written", async (t) => {
  const { root } = await project(t)
  const s = await plugin(t, root)
  // Someone writes the file between the server's save and the panel's read.
  const files = remoteFiles(async (_title, text) => {
    const answer = await s.message(text)
    if (text.includes('"op":"save"')) await writeFile(path.join(root, "src", "main.js"), "overwritten at once\n")
    return { [answer]: true }
  }, async (relative) => ({ kind: "text", text: (await readFile(path.join(root, relative), "utf8")).trim() }))
  await assert.rejects(files.save("src/main.js", "mine\n", { expected: "console.log(1)\n" }), /does not read back from the server as it was saved/)
})

test("a server that takes no file requests leaves the panel read-only: an older one is not asked again, an unreachable one is", async (t) => {
  const { root } = await project(t)
  const older = await panel(t, root, async () => ({ stored: true }))
  assert.equal(await older.files.probe(), false)
  assert.equal(await older.files.probe(), false)
  assert.equal(older.sent.length, 1, "an older NurelCode keeps each request as a message, so it is asked once")
  assert.match((await older.files.open("src/main.js")).reason, /does not take file requests/)
  const away = await panel(t, root, async () => ({ error: { data: { message: "connection refused" } } }))
  assert.equal(await away.files.probe(), false)
  assert.equal(await away.files.probe(), false)
  assert.equal(away.sent.length, 2, "a server that could not be reached is asked again")
  await assert.rejects(away.files.save("src/main.js", "x\n", { expected: "console.log(1)\n" }), /did not take the file request: connection refused/)
  await assert.rejects(away.files.save("src/main.js", "x".repeat(FILE_REQUESTS.textLimit + 1), { expected: "console.log(1)\n" }), /over the 2 MB a save on the server takes/)
  assert.equal(away.sent.length, 3, "an oversized save is refused before it is sent")
  assert.equal(await readFile(path.join(root, "src", "main.js"), "utf8"), "console.log(1)\n")
})
