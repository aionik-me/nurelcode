import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { HOST, processMark, releaseLock } from "../src/lock.js"
import { readTeamLog } from "../src/team-log.js"
import { teamStore } from "../src/team-store.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))

// A team whose store lock nurelcode on another machine holds: its newest record names that host.
async function heldElsewhere(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-lock-release-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  await store.withStoreLock((transaction) => transaction.writeRecord("probe/left.json", { epoch: 0 }))
  const locks = path.join(store.directory, "locks")
  const generation = Math.max(...(await readdir(locks)).filter((name) => /^store\.lock\.\d+$/.test(name)).map((name) => Number(name.slice("store.lock.".length)))) + 1
  const record = JSON.stringify({ token: "elsewhere", pid: 4242, host: "office-mac", at: Date.parse("2026-10-24T08:00:00Z"), operation: "task.transition" })
  await writeFile(path.join(locks, `store.lock.${generation}`), record)
  return { workspace, store, file: path.join(locks, "store.lock"), generation, record }
}

const asideFiles = async (store) => readdir(path.join(store.directory, "damaged")).catch(() => [])

test("a lock nurelcode on another machine holds is released only when the user confirms it, naming host and pid; its record is kept aside and noted", async (t) => {
  const held = await heldElsewhere(t)
  const wrong = await releaseLock(held.file, "home-mac", { confirm: async () => assert.fail("asked about the wrong host") })
  assert.deepEqual(wrong, { released: false, line: `Nothing released: ${held.file} is held by nurelcode on office-mac, not on home-mac.\n` })
  const asked = []
  assert.deepEqual(await releaseLock(held.file, "office-mac", { confirm: async (question) => { asked.push(question); return false } }), { released: false, line: "Nothing released.\n" })
  assert.deepEqual(asked, [`${held.file} is held by nurelcode on office-mac (pid 4242) since 2026-10-24T08:00:00.000Z for task.transition. `
    + "Release it only if that session has ended: two holders at once could damage what the lock protects."])
  assert.equal(await readFile(`${held.file}.${held.generation}`, "utf8"), held.record, "declined: untouched")
  const released = await releaseLock(held.file, "office-mac", { confirm: async () => true })
  const [aside] = await asideFiles(held.store)
  assert.match(aside, new RegExp(`^\\d+-store\\.lock\\.${held.generation}$`))
  assert.deepEqual(released, { released: true, line: `Released store.lock from nurelcode on office-mac (pid 4242); its record store.lock.${held.generation} is kept as .nurel/team/damaged/${aside}.\n` })
  assert.equal(await readFile(path.join(held.store.directory, "damaged", aside), "utf8"), held.record, "its bytes are kept")
  assert.ok((await readTeamLog(held.store.directory)).some((entry) => entry.type === "note"
    && entry.detail === `The user released the lock store.lock from nurelcode on office-mac (pid 4242) with nurelcode lock release; its record store.lock.${held.generation} is kept as .nurel/team/damaged/${aside}`))
  // The store works again at once, and there is nothing left to release.
  await held.store.withStoreLock((transaction) => transaction.writeRecord("probe/left.json", { epoch: 1 }))
  assert.deepEqual(await releaseLock(held.file, "office-mac", { confirm: async () => assert.fail("asked about a free lock") }), { released: false, line: `Nothing released: ${held.file} is free.\n` })
})

test("a lock held on this machine is never released by command: NurelCode frees it once its holder has ended", async (t) => {
  const held = await heldElsewhere(t)
  // Its record names this machine's identity (src/lock.js processMark), as every NurelCode now writes it.
  await writeFile(`${held.file}.${held.generation}`, JSON.stringify({ token: "here", pid: process.pid, host: HOST, machine: processMark().machine, at: Date.now() }))
  assert.deepEqual(await releaseLock(held.file, HOST, { confirm: async () => assert.fail("asked about a local holder") }), { released: false,
    line: `Nothing released: ${held.file} is held by process ${process.pid} on this machine, which NurelCode judges by itself: the lock is free as soon as that process has ended.\n` })
})

test("a lock held by a record an older NurelCode wrote, naming no machine, is released by command once the user confirms what was found, so it is never held for good", { skip: !processMark().machine && "this machine's identity cannot be read" }, async (t) => {
  const held = await heldElsewhere(t)
  // Its live pid (this process's) in this boot keeps the lock held; nothing in it shows this machine wrote it.
  const record = JSON.stringify({ token: "older", pid: process.pid, host: HOST, boot: processMark().boot, at: Date.parse("2026-10-24T08:00:00Z"), operation: "task.transition" })
  await writeFile(`${held.file}.${held.generation}`, record)
  const asked = []
  const released = await releaseLock(held.file, HOST, { confirm: async (question) => { asked.push(question); return true } })
  assert.deepEqual(asked, [`${held.file} is held by nurelcode on ${HOST} (pid ${process.pid}) since 2026-10-24T08:00:00.000Z for task.transition; `
    + "its record, from an older NurelCode, names no machine, so it may be this machine's or another's with this host name. "
    + "Release it only if that session has ended: two holders at once could damage what the lock protects."])
  const [aside] = await asideFiles(held.store)
  assert.deepEqual(released, { released: true, line: `Released store.lock from nurelcode on ${HOST} (pid ${process.pid}); its record store.lock.${held.generation} is kept as .nurel/team/damaged/${aside}.\n` })
  assert.equal(await readFile(path.join(held.store.directory, "damaged", aside), "utf8"), record, "its bytes are kept")
  await held.store.withStoreLock((transaction) => transaction.writeRecord("probe/left.json", { epoch: 1 }))
})

test("a lock another machine with this host name holds is released by command as that machine's, since NurelCode never judges it from here", { skip: !processMark().machine && "this machine's identity cannot be read" }, async (t) => {
  const held = await heldElsewhere(t)
  const record = JSON.stringify({ token: "twin", pid: 4242, host: HOST, machine: "0123456789abcdef0123456789abcdef", at: Date.parse("2026-10-24T08:00:00Z"), operation: "task.transition" })
  await writeFile(`${held.file}.${held.generation}`, record)
  const asked = []
  const released = await releaseLock(held.file, HOST, { confirm: async (question) => { asked.push(question); return true } })
  assert.deepEqual(asked, [`${held.file} is held by nurelcode on another machine named ${HOST} (pid 4242) since 2026-10-24T08:00:00.000Z for task.transition. `
    + "Release it only if that session has ended: two holders at once could damage what the lock protects."])
  const [aside] = await asideFiles(held.store)
  assert.deepEqual(released, { released: true, line: `Released store.lock from nurelcode on another machine named ${HOST} (pid 4242); its record store.lock.${held.generation} is kept as .nurel/team/damaged/${aside}.\n` })
  assert.equal(await readFile(path.join(held.store.directory, "damaged", aside), "utf8"), record)
  await held.store.withStoreLock((transaction) => transaction.writeRecord("probe/left.json", { epoch: 1 }))
})

// nurelcode lock release, run as the user runs it, with stdin not a terminal.
async function released(workspace, args) {
  const child = spawn(process.execPath, [cli, "lock", "release", ...args, "--workspace", workspace, "--registry", path.join(workspace, ".nurel", "workflow.json")], { stdio: ["ignore", "pipe", "pipe"] })
  const chunks = { stdout: [], stderr: [] }
  child.stdout.on("data", (chunk) => chunks.stdout.push(chunk))
  child.stderr.on("data", (chunk) => chunks.stderr.push(chunk))
  const [code] = await once(child, "exit")
  return { code, stdout: Buffer.concat(chunks.stdout).toString(), stderr: Buffer.concat(chunks.stderr).toString() }
}

test("nurelcode lock release asks first, and without a terminal releases only with --yes", { timeout: 30000 }, async (t) => {
  const held = await heldElsewhere(t)
  const lock = path.relative(held.workspace, held.file)
  const unconfirmed = await released(held.workspace, [lock, "--host", "office-mac"])
  assert.equal(unconfirmed.code, 1, unconfirmed.stderr)
  assert.equal(unconfirmed.stdout, `${held.file} is held by nurelcode on office-mac (pid 4242) since 2026-10-24T08:00:00.000Z for task.transition. `
    + "Release it only if that session has ended: two holders at once could damage what the lock protects.\n"
    + "Nothing released: there is no terminal to confirm in; run it again with --yes to release it.\n")
  assert.equal(await readFile(`${held.file}.${held.generation}`, "utf8"), held.record)
  const confirmed = await released(held.workspace, [lock, "--host", "office-mac", "--yes"])
  const [aside] = await asideFiles(held.store)
  assert.deepEqual([confirmed.code, confirmed.stdout], [0, `Released store.lock from nurelcode on office-mac (pid 4242); its record store.lock.${held.generation} is kept as .nurel/team/damaged/${aside}.\n`], confirmed.stderr)
  const misused = await released(held.workspace, [lock])
  assert.equal(misused.code, 1)
  assert.match(misused.stderr, /Use lock release LOCK --host HOST \[--yes\]/)
})
