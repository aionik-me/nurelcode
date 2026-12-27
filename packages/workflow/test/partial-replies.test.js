import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { processMark } from "../src/lock.js"
import { partialReplies } from "../src/partial-replies.js"
import { removeLast } from "./fixtures/remove-last.js"

// The runtime's events as a plugin's event hook gets them (1.19): a text part announced empty, its
// pieces, and the part again once it ends. test/partial-reply-runtime.test.js kills a real server.
const part = (id, fields) => ({ type: "message.part.updated", properties: { sessionID: "ses_a", part: { id, sessionID: "ses_a", messageID: "msg_a", ...fields } } })
const piece = (partID, delta) => ({ type: "message.part.delta", properties: { sessionID: "ses_a", messageID: "msg_a", partID, field: "text", delta } })

async function fixture(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-partial-"))
  removeLast(t, workspace)
  const folder = path.join(workspace, ".nurel", "partial-replies")
  return { workspace, folder, read: () => readFile(path.join(folder, "ses_a.json"), "utf8").then(JSON.parse, () => undefined) }
}

test("a streaming reply's text is kept at most once a second, only its own pieces, and dropped once the runtime stores it whole", async (t) => {
  const box = await fixture(t)
  const replies = partialReplies({ workspace: box.workspace, directory: "/project", client: {} })
  replies.event(part("prt_text", { type: "text", text: "", time: { start: 1 } }))
  replies.event(part("prt_think", { type: "reasoning", text: "", time: { start: 1 } }))
  replies.event(piece("prt_text", "Hello "))
  replies.event(piece("prt_think", "a thought, not the reply"))
  replies.event(piece("prt_text", "world"))
  // A user's message queued while the reply streams has no start time and replaces nothing.
  replies.event(part("prt_user", { type: "text", text: "queued" }))
  replies.event(piece("prt_text", "."))
  await setTimeout(300)
  assert.equal(await box.read(), undefined, "nothing is written on every piece")
  await setTimeout(1000)
  const kept = await box.read()
  assert.deepEqual({ ...kept, at: typeof kept.at }, { version: 1, directory: "/project", sessionID: "ses_a", messageID: "msg_a", partID: "prt_text", text: "Hello world.", at: "number",
    pid: process.pid, host: hostname(), ...processMark() })
  replies.event(part("prt_text", { type: "text", text: "Hello world.", time: { start: 1, end: 2 } }))
  await setTimeout(100)
  assert.deepEqual(await readdir(box.folder), [], "the stored part replaces the record")
})

test("a reply's kept text is bounded, and a reply that ends within the second writes nothing", async (t) => {
  const box = await fixture(t)
  const replies = partialReplies({ workspace: box.workspace, directory: "/project", client: {} })
  replies.event(part("prt_short", { type: "text", text: "", time: { start: 1 } }))
  replies.event(piece("prt_short", "Quick."))
  replies.event(part("prt_short", { type: "text", text: "Quick.", time: { start: 1, end: 2 } }))
  replies.event(part("prt_long", { type: "text", text: "", time: { start: 3 } }))
  replies.event(piece("prt_long", "x".repeat(150000)))
  replies.event(piece("prt_long", "y".repeat(150000)))
  await setTimeout(1300)
  const kept = await box.read()
  assert.equal(kept.partID, "prt_long")
  assert.equal(kept.text.length, 200000)
  assert.ok(kept.text.startsWith("x".repeat(150000)), "kept from the reply's start")
})

test("restoring drops unreadable and week-old records and leaves another Instance's and a running process's to them", async (t) => {
  const box = await fixture(t)
  await mkdir(box.folder, { recursive: true })
  const record = (sessionID, fields) => writeFile(path.join(box.folder, `${sessionID}.json`), JSON.stringify({ version: 1, directory: "/project", sessionID,
    messageID: "msg_a", partID: "prt_a", text: "kept", at: Date.now(), ...fields }))
  await record("ses_old", { at: Date.now() - 8 * 24 * 3600000 })
  await record("ses_other", { directory: "/worktree" })
  // The process that runs these tests, streaming that reply still.
  await record("ses_live", { pid: process.ppid, host: hostname() })
  await record("ses_mismatch", { sessionID: "ses_else" })
  await writeFile(path.join(box.folder, "ses_junk.json"), "{")
  await partialReplies({ workspace: box.workspace, directory: "/project", client: {} }).restore()
  assert.deepEqual((await readdir(box.folder)).sort(), ["ses_live.json", "ses_other.json"])
})

test("a reply another running NurelCode process keeps for the same session is neither overwritten nor removed here", async (t) => {
  const box = await fixture(t)
  await mkdir(box.folder, { recursive: true })
  // The host's record, as the process that runs these tests streams that reply still.
  const theirs = { version: 1, directory: "/project", sessionID: "ses_a", messageID: "msg_host", partID: "prt_host", text: "the host's reply", at: Date.now(), pid: process.ppid, host: hostname() }
  await writeFile(path.join(box.folder, "ses_a.json"), JSON.stringify(theirs))
  const replies = partialReplies({ workspace: box.workspace, directory: "/project", client: {} })
  replies.event(part("prt_text", { type: "text", text: "", time: { start: 1 } }))
  replies.event(piece("prt_text", "a scripted run's reply"))
  await setTimeout(1300)
  assert.deepEqual(await box.read(), theirs, "not overwritten")
  replies.event(part("prt_text", { type: "text", text: "a scripted run's reply", time: { start: 1, end: 2 } }))
  await setTimeout(100)
  assert.deepEqual(await box.read(), theirs, "not removed")
})

test("saving a partial reply never follows a temporary or final record link", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const box = await fixture(t)
  const outside = await fixture(t)
  await mkdir(box.folder, { recursive: true })
  const sentinel = JSON.stringify({ text: "untouched" })
  const file = path.join(outside.workspace, "sentinel.json")
  await writeFile(file, sentinel)
  await symlink(file, path.join(box.folder, "ses_a.json.tmp"))
  await symlink(file, path.join(box.folder, "ses_a.json"))
  const replies = partialReplies({ workspace: box.workspace, directory: "/project", client: {} })
  replies.event(part("prt_text", { type: "text", text: "", time: { start: 1 } }))
  replies.event(piece("prt_text", "linked fixture"))
  try {
    const deadline = Date.now() + 5000
    while ((await box.read())?.text !== "linked fixture") {
      assert.ok(Date.now() < deadline, "the ordinary save path still completes")
      await setTimeout(20)
    }
    assert.equal(await readFile(file, "utf8"), sentinel, "the separate fixture's file is unchanged")
    assert.ok((await lstat(path.join(box.folder, "ses_a.json"))).isFile(), "the saved record is a new regular file")
  } finally {
    replies.event(part("prt_text", { type: "text", text: "linked fixture", time: { start: 1, end: 2 } }))
    await setTimeout(100)
  }
})

for (const linked of [".nurel", "partial-replies"]) test(`restoring refuses a linked ${linked} folder without removing another folder's records`, { skip: process.platform === "win32" }, async (t) => {
  const box = await fixture(t)
  const outside = await fixture(t)
  const destination = linked === ".nurel" ? path.join(outside.workspace, "partial-replies") : outside.workspace
  await mkdir(destination, { recursive: true })
  const file = path.join(destination, "ses_a.json")
  await writeFile(file, "{disposable outside data}")
  if (linked === "partial-replies") await mkdir(path.join(box.workspace, ".nurel"))
  await symlink(outside.workspace, linked === ".nurel" ? path.join(box.workspace, ".nurel") : box.folder)
  await partialReplies({ workspace: box.workspace, directory: "/project", client: {} }).restore()
  assert.equal(await readFile(file, "utf8"), "{disposable outside data}", "cleanup never reaches the other folder")
})

test("restoring unlinks a record link without reading it into the runtime, and still reads an ordinary record", { skip: process.platform === "win32" }, async (t) => {
  const box = await fixture(t)
  const outside = await fixture(t)
  await mkdir(box.folder, { recursive: true })
  const record = JSON.stringify({ version: 1, directory: "/project", sessionID: "ses_a", messageID: "msg_a", partID: "prt_a", text: "outside", at: Date.now() })
  const file = path.join(outside.workspace, "record.json")
  await writeFile(file, record)
  await symlink(file, path.join(box.folder, "ses_a.json"))
  const called = []
  // Only observe the SDK read boundary. All files and adapter decisions are real.
  const client = { session: { message: async (args) => { called.push(args.path.id); return { data: { parts: [] } } } } }
  const replies = partialReplies({ workspace: box.workspace, directory: "/project", client })
  await replies.restore()
  assert.deepEqual(called, [], "a linked record never enters the runtime adapter")
  assert.equal(await readFile(file, "utf8"), record)
  assert.deepEqual(await readdir(box.folder), [])
  await writeFile(path.join(box.folder, "ses_a.json"), record)
  await replies.restore()
  assert.deepEqual(called, ["ses_a"], "an ordinary record is still reconciled")
  const alias = path.join(outside.workspace, "project-link")
  await symlink(box.workspace, alias)
  await writeFile(path.join(box.folder, "ses_a.json"), record)
  await partialReplies({ workspace: alias, directory: "/project", client }).restore()
  assert.deepEqual(called, ["ses_a", "ses_a"], "an ordinary project symlink still reaches its real state directory")
  assert.deepEqual(await readdir(box.folder), [])
})

test("restoring refuses records larger than the partial writer can produce", async (t) => {
  const box = await fixture(t)
  await mkdir(box.folder, { recursive: true })
  const called = []
  const client = { session: { message: async (args) => { called.push(args.path.id); return { data: { parts: [] } } } } }
  const replies = partialReplies({ workspace: box.workspace, directory: "/project", client })
  for (const extra of [{ text: "x".repeat(200001) }, { padding: "x".repeat(1300000) }]) {
    await writeFile(path.join(box.folder, "ses_a.json"), JSON.stringify({ version: 1, directory: "/project", sessionID: "ses_a", messageID: "msg_a",
      partID: "prt_a", text: "kept", at: Date.now(), ...extra }))
    await replies.restore()
    assert.deepEqual(called, [])
    assert.deepEqual(await readdir(box.folder), [])
  }
})

test("a partial record that temporarily cannot be read survives until it can be reconciled", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const box = await fixture(t)
  await mkdir(box.folder, { recursive: true })
  const file = path.join(box.folder, "ses_a.json")
  await writeFile(file, JSON.stringify({ version: 1, directory: "/project", sessionID: "ses_a", messageID: "msg_a", partID: "prt_a", text: "keep this reply", at: Date.now() }))
  t.after(() => chmod(file, 0o600).catch(() => undefined))
  await chmod(file, 0)
  await assert.rejects(readFile(file), { code: "EACCES" })
  const called = []
  const client = { session: { message: async (args) => { called.push(args.path.id); return { data: { parts: [] } } } } }
  const replies = partialReplies({ workspace: box.workspace, directory: "/project", client })
  await replies.restore()
  assert.ok((await lstat(file)).isFile(), "a read failure is no proof that the reply is invalid")
  assert.deepEqual(called, [])
  await chmod(file, 0o600)
  await replies.restore()
  assert.deepEqual(called, ["ses_a"])
  assert.deepEqual(await readdir(box.folder), [])
})
