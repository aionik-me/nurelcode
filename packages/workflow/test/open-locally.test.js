import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { chmod, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { openLocally, privateCopies } from "../src/open-locally.js"
import { linkOpenedHere } from "../src/ui/file-links-model.js"
import { removeLast } from "./fixtures/remove-last.js"

// A private stand-in named `open` first on PATH: no real opener, browser or viewer ever runs.
async function standIn(t, script) {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-opener-"))
  removeLast(t, folder)
  await writeFile(path.join(folder, "open"), `#!/bin/sh\n${script}\n`)
  await chmod(path.join(folder, "open"), 0o755)
  return { ...process.env, PATH: `${folder}${path.delimiter}${process.env.PATH}` }
}

const link = { token: "t", kind: "download", relative: "docs/notes.txt", folder: false, name: "notes.txt", expires: Date.now(), href: "/get/TOKEN/notes.txt" }

test("an opener that exits nonzero is not opened, and the link panel says why with its fallback", async (t) => {
  const env = await standIn(t, 'echo "first line" >&2\necho "no application knows how to open $1" >&2\nexit 7')
  const outcome = await openLocally("open", "http://localhost:41300/get/TOKEN/notes.txt", { env })
  assert.deepEqual(outcome, { state: "failed", reason: "open exited with code 7: first line · no application knows how to open http://localhost:41300/get/TOKEN/notes.txt" })
  assert.deepEqual(linkOpenedHere(link, outcome), { variant: "warning",
    text: "It did not open in this machine's browser (open exited with code 7: first line · no application knows how to open http://localhost:41300/get/TOKEN/notes.txt): c copies the link to open in a browser yourself" })
})

test("an opener that exits 0 is opened at its exit, without waiting out the handoff time", async (t) => {
  const env = await standIn(t, "exit 0")
  const started = Date.now()
  const outcome = await openLocally("open", "/tmp/shot.png", { env, wait: 20000 })
  assert.deepEqual(outcome, { state: "opened" })
  assert.ok(Date.now() - started < 10000)
  assert.deepEqual(linkOpenedHere(link, outcome), { text: "Opened the link to docs/notes.txt in this machine's browser", variant: "success" })
})

test("an opener still running after the wait is handed off, never called opened", async (t) => {
  const env = await standIn(t, "sleep 1")
  const outcome = await openLocally("open", "/tmp/shot.png", { env, wait: 50 })
  assert.deepEqual(outcome, { state: "handed-off" })
  assert.deepEqual(linkOpenedHere(link, outcome), { text: "Sent to this machine's browser; it has not confirmed it opened. c copies the link if nothing appeared.", variant: "warning" })
})

test("an opener that fails only after the wait still reads handed off, not opened", async (t) => {
  const env = await standIn(t, 'sleep 0.3\necho "refused late" >&2\nexit 7')
  const outcome = await openLocally("open", "/tmp/shot.png", { env, wait: 50 })
  assert.deepEqual(outcome, { state: "handed-off" })
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.deepEqual(outcome, { state: "handed-off" })
  assert.doesNotMatch(linkOpenedHere(link, outcome).text, /Opened/)
})

test("an opener that is missing is not opened", async (t) => {
  const env = await standIn(t, "exit 0")
  assert.deepEqual(await openLocally("nurel-no-such-opener", "/tmp/shot.png", { env }), { state: "failed", reason: "nurel-no-such-opener is not installed" })
})

test("a long stderr is quoted by its tail", async (t) => {
  const env = await standIn(t, `printf '%0500d' 0 >&2\necho " the end" >&2\nexit 3`)
  const outcome = await openLocally("open", "/tmp/shot.png", { env })
  assert.equal(outcome.state, "failed")
  assert.ok(outcome.reason.startsWith("open exited with code 3: 000"))
  assert.ok(outcome.reason.endsWith(" the end"))
  assert.ok(outcome.reason.length <= "open exited with code 3: ".length + 300)
})

// An image of the server's opens in this machine's viewer from a copy of the bytes the runtime read,
// never from a file at its path here (src/tui-app.jsx openImageFull).
test("a copy for this machine's viewer is private, keeps its name, stays within its limit and goes when the UI closes, after which none is made", async (t) => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-copies-")))
  removeLast(t, parent)
  const copies = privateCopies({ parent, limit: 10 })
  const first = await copies.write("shots/pic.png", Buffer.from("abcd"))
  const folder = path.dirname(path.dirname(first))
  assert.equal(path.basename(first), "pic.png", "the viewer shows the image's own name")
  assert.equal(path.dirname(folder), parent)
  assert.match(path.basename(folder), /^nurelcode-copies-/)
  assert.equal((await stat(folder)).mode & 0o777, 0o700)
  assert.equal((await stat(first)).mode & 0o777, 0o600)
  assert.deepEqual(await readFile(first), Buffer.from("abcd"))
  const second = await copies.write("pic.png", Buffer.from("efgh"))
  assert.notEqual(second, first, "two copies of one name are both kept")
  const third = await copies.write("other.png", Buffer.from("ijklmn"))
  await assert.rejects(stat(first), { code: "ENOENT" }, "the oldest goes to make room")
  assert.deepEqual([await readFile(second, "utf8"), await readFile(third, "utf8")], ["efgh", "ijklmn"])
  await assert.rejects(copies.write("huge.png", Buffer.alloc(11)), { message: "huge.png is 11 B; a copy opened on this machine is at most 10 B" })
  await assert.rejects(copies.write("unread.png", undefined), { message: "unread.png has not been read, so there is nothing to open" })
  assert.equal(path.basename(await copies.write("..", Buffer.from("x"))), "copy", "a name of dots alone is not a path out of its folder")
  copies.dispose()
  await assert.rejects(stat(folder), { code: "ENOENT" }, "the folder goes with every copy in it")
  assert.deepEqual(await readdir(parent), [])
  await assert.rejects(copies.write("pic.png", Buffer.from("abcd")), { message: "pic.png is not copied: its private copies went as the UI closed" })
  assert.deepEqual(await readdir(parent), [], "nothing outlives the UI that would remove it")
})

test("overlapping image-copy writes stay within their aggregate capacity", async (t) => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-copies-overlap-")))
  const copies = privateCopies({ parent, limit: 10 })
  t.after(() => { copies.dispose(); return rm(parent, { recursive: true, force: true }) })
  await Promise.all(["one.png", "two.png", "three.png"].map(name => copies.write(name, Buffer.alloc(6))))
  const bytes = (await Promise.all((await readdir(parent, { recursive: true })).map(name => stat(path.join(parent, name)))))
    .filter(info => info.isFile()).reduce((sum, info) => sum + info.size, 0)
  assert.ok(bytes <= 10, `kept ${bytes} bytes for a 10-byte limit`)
})

test("a copy still being written when the UI closes goes with it, as does one waiting its turn", async (t) => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-copies-dispose-")))
  removeLast(t, parent)
  const copies = privateCopies({ parent, limit: 4 * 1024 * 1024 })
  const writing = copies.write("pic.png", Buffer.alloc(1024 * 1024))
  const waiting = copies.write("next.png", Buffer.from("abcd"))
  // A turn of the event loop would let the bytes land; a microtask lets only the copy's file be made.
  await null
  assert.equal(readdirSync(parent, { recursive: true }).filter((name) => path.basename(name) === "pic.png").length, 1, "the copy is on disk while its bytes are written")
  copies.dispose()
  await assert.rejects(writing, { message: "pic.png is not copied: its private copies went as the UI closed" })
  await assert.rejects(waiting, { message: "next.png is not copied: its private copies went as the UI closed" })
  assert.deepEqual(await readdir(parent), [])
})
