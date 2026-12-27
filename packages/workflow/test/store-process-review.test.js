import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmod, mkdtemp, readFile, readdir, realpath, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { withLock } from "../src/lock.js"
import { readTeamLog } from "../src/team-log.js"
import { teamStore } from "../src/team-store.js"
import { removeLast } from "./fixtures/remove-last.js"

for (const kind of ["healthy", "fresh-unreadable", "old-unreadable", "damaged"]) test(`cross-process generation review: ${kind} metadata never admits a partial writer`,
  { skip: process.getuid?.() === 0 && kind.includes("unreadable"), timeout: 6000 }, async (t) => {
    const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-store-process-")))
    removeLast(t, workspace)
    const store = await teamStore(workspace)
    await store.records("probe").write("left.json", { epoch: 0 })
    await store.records("probe").write("right.json", { epoch: 0 })
    const writer = spawn(process.execPath, ["--input-type=module", "-e", `
      const { teamStore } = await import(${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)})
      const store = await teamStore(${JSON.stringify(workspace)}, { initialize: false })
      await store.withStoreLock(async (transaction) => {
        await transaction.writeRecord("probe/left.json", { epoch: 1 })
        const release = new Promise((resolve) => process.stdin.once("data", resolve))
        process.stdout.write("held\\n")
        await release
        await transaction.writeRecord("probe/right.json", { epoch: 1 })
      })`], { stdio: ["pipe", "pipe", "pipe"] })
    const stderr = []
    writer.stderr.on("data", (data) => stderr.push(data))
    const exited = once(writer, "exit")
    const ready = await Promise.race([once(writer.stdout, "data").then(() => true), exited.then(() => false)])
    assert.equal(ready, true, Buffer.concat(stderr).toString())
    const locks = path.join(store.directory, "locks")
    const generation = Math.max(...(await readdir(locks)).filter((name) => /^store\.lock\.\d+$/.test(name)).map((name) => Number(name.slice("store.lock.".length))))
    const file = path.join(locks, `store.lock.${generation}`)
    const original = await readFile(file, "utf8")
    const state = { before: undefined, final: undefined }
    try {
      if (kind.includes("unreadable")) await chmod(file, 0)
      if (kind === "old-unreadable") await utimes(file, new Date(Date.now() - 40000), new Date(Date.now() - 40000))
      if (kind === "damaged") await writeFile(file, "{}")
      const reading = store.withStoreLock(async (transaction) => [
        (await transaction.readRecord("probe/left.json")).epoch,
        (await transaction.readRecord("probe/right.json")).epoch,
      ], { readOnly: true, operation: "cross-process metadata review" })
        .then((value) => ({ value }), (error) => ({ code: error.code }))
      state.before = await Promise.race([reading, setTimeout(180, { waiting: true })])
      await chmod(file, 0o600)
      if (kind === "damaged") await writeFile(file, original)
      writer.stdin.end("release\n")
      assert.equal((await exited)[0], 0, Buffer.concat(stderr).toString())
      state.final = await reading
    } finally {
      // Once the writer has released the lock its file may already be gone, with nothing to restore.
      await chmod(file, 0o600).catch((error) => { if (error.code !== "ENOENT") throw error })
      if (kind === "damaged") await writeFile(file, original)
      if (!writer.stdin.writableEnded) writer.stdin.end("release\n")
      await exited
    }
    t.diagnostic(JSON.stringify({ kind, ...state }))
    assert.equal(state.before.waiting, true, "unknown metadata waits through the live writer in another process")
    assert.deepEqual(state.final, { value: [1, 1] }, "restored metadata lets the read finish coherently")
  })

// A writer's acquisition judges the lock as a reader's does: an unreadable or damaged record of a live
// writer in another process was once taken over (once old, or at once for {}), and two writers mutated
// the store together. Only another process shows it: within one process the second writer queues in
// memory behind the first.
for (const kind of ["healthy", "old-unreadable", "damaged"]) test(`cross-process writers: ${kind} metadata never lets a second writer in beside a live one`,
  { skip: process.getuid?.() === 0 && kind.includes("unreadable"), timeout: 8000 }, async (t) => {
    const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-store-writers-")))
    removeLast(t, workspace)
    const store = await teamStore(workspace)
    await store.records("probe").write("left.json", { epoch: 0 })
    await store.records("probe").write("right.json", { epoch: 0 })
    const writer = spawn(process.execPath, ["--input-type=module", "-e", `
      const { teamStore } = await import(${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)})
      const store = await teamStore(${JSON.stringify(workspace)}, { initialize: false })
      await store.withStoreLock(async (transaction) => {
        await transaction.writeRecord("probe/left.json", { epoch: 1 })
        const release = new Promise((resolve) => process.stdin.once("data", resolve))
        process.stdout.write("held\\n")
        await release
        await transaction.writeRecord("probe/right.json", { epoch: 1 })
      })`], { stdio: ["pipe", "pipe", "pipe"] })
    const stderr = []
    writer.stderr.on("data", (data) => stderr.push(data))
    const exited = once(writer, "exit")
    assert.equal(await Promise.race([once(writer.stdout, "data").then(() => true), exited.then(() => false)]), true, Buffer.concat(stderr).toString())
    const locks = path.join(store.directory, "locks")
    const generation = Math.max(...(await readdir(locks)).filter((name) => /^store\.lock\.\d+$/.test(name)).map((name) => Number(name.slice("store.lock.".length))))
    const file = path.join(locks, `store.lock.${generation}`)
    const original = await readFile(file, "utf8")
    const state = { before: undefined, final: undefined }
    try {
      if (kind === "old-unreadable") {
        await chmod(file, 0)
        await utimes(file, new Date(Date.now() - 40000), new Date(Date.now() - 40000))
      }
      if (kind === "damaged") await writeFile(file, "{}")
      // The second writer reads both halves inside its own mutation, then writes both.
      const second = store.withStoreLock(async (transaction) => {
        const seen = [(await transaction.readRecord("probe/left.json")).epoch, (await transaction.readRecord("probe/right.json")).epoch]
        await transaction.writeRecord("probe/left.json", { epoch: 2 })
        await transaction.writeRecord("probe/right.json", { epoch: 2 })
        return seen
      }, { operation: "cross-process writer review" }).then((value) => ({ value }), (error) => ({ code: error.code, message: error.message }))
      state.before = await Promise.race([second, setTimeout(300, { waiting: true })])
      await chmod(file, 0o600)
      if (kind === "damaged") await writeFile(file, original)
      writer.stdin.end("release\n")
      assert.equal((await exited)[0], 0, Buffer.concat(stderr).toString())
      state.final = await second
    } finally {
      // Once the writer has released the lock its file may already be gone, with nothing to restore.
      await chmod(file, 0o600).catch((error) => { if (error.code !== "ENOENT") throw error })
      if (kind === "damaged") await writeFile(file, original)
      if (!writer.stdin.writableEnded) writer.stdin.end("release\n")
      await exited
    }
    t.diagnostic(JSON.stringify({ kind, ...state }))
    assert.deepEqual(state.before, { waiting: true }, "the second writer waits through the live writer in another process")
    assert.deepEqual(state.final, { value: [1, 1] }, "it enters only after the first writer finished both halves")
    assert.deepEqual([(await store.records("probe").read("left.json")).epoch, (await store.records("probe").read("right.json")).epoch], [2, 2])
  })

// The store's lock records, newest last, and the newest's path.
async function newestRecord(store) {
  const locks = path.join(store.directory, "locks")
  const generation = Math.max(...(await readdir(locks)).filter((name) => /^store\.lock\.\d+$/.test(name)).map((name) => Number(name.slice("store.lock.".length))))
  return { generation, file: path.join(locks, `store.lock.${generation}`) }
}

// A writer in another process that holds the store lock through a paired mutation, between whose
// halves it waits for a line on stdin; it then exits, its release failing on a damaged record.
async function pairedWriter(t, workspace) {
  const writer = spawn(process.execPath, ["--input-type=module", "-e", `
    const { teamStore } = await import(${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)})
    const store = await teamStore(${JSON.stringify(workspace)}, { initialize: false })
    await store.withStoreLock(async (transaction) => {
      await transaction.writeRecord("probe/left.json", { epoch: 1 })
      const release = new Promise((resolve) => process.stdin.once("data", resolve))
      process.stdout.write("held\\n")
      await release
      await transaction.writeRecord("probe/right.json", { epoch: 1 })
    })`], { stdio: ["pipe", "pipe", "pipe"] })
  const stderr = []
  writer.stderr.on("data", (data) => stderr.push(data))
  const exited = once(writer, "exit")
  t.after(async () => { if (!writer.stdin.writableEnded) writer.stdin.end("release\n"); await exited })
  assert.equal(await Promise.race([once(writer.stdout, "data").then(() => true), exited.then(() => false)]), true, Buffer.concat(stderr).toString())
  return { writer, exited, stderr }
}

async function probed(t, prefix) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), prefix)))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  await store.records("probe").write("left.json", { epoch: 0 })
  await store.records("probe").write("right.json", { epoch: 0 })
  return { workspace, store }
}

const pair = async (store) => [(await store.records("probe").read("left.json")).epoch, (await store.records("probe").read("right.json")).epoch]
const notes = async (store) => (await readTeamLog(store.directory)).filter((entry) => entry.type === "note").map((entry) => entry.detail)

for (const kind of ["holder-less", "unreadable"]) test(`a ${kind} store lock record that no NurelCode process can hold is set aside, kept and noted, and the next mutation goes ahead`,
  { skip: process.getuid?.() === 0 && kind === "unreadable", timeout: 10000 }, async (t) => {
    const { store } = await probed(t, "nurel-store-aside-")
    await store.withStoreLock((transaction) => transaction.writeRecord("probe/left.json", { epoch: 0 }))
    const newest = await newestRecord(store)
    if (kind === "holder-less") await writeFile(newest.file, "{}")
    if (kind === "unreadable") await chmod(newest.file, 0)
    await store.withStoreLock(async (transaction) => {
      await transaction.writeRecord("probe/left.json", { epoch: 3 })
      await transaction.writeRecord("probe/right.json", { epoch: 3 })
    })
    assert.deepEqual(await pair(store), [3, 3])
    const aside = await readdir(path.join(store.directory, "damaged"))
    assert.deepEqual(aside.map((name) => name.replace(/^\d+-/, "")), [`store.lock.${newest.generation}`])
    await chmod(path.join(store.directory, "damaged", aside[0]), 0o600)
    if (kind === "holder-less") assert.equal(await readFile(path.join(store.directory, "damaged", aside[0]), "utf8"), "{}", "its bytes are kept")
    assert.ok((await notes(store)).some((detail) => new RegExp(`^Set aside the lock record store\\.lock\\.${newest.generation}, which could not be judged \\((it names no holder|it cannot be read \\(EACCES.*\\))\\) while no NurelCode process could hold it; its bytes are kept as \\.nurel/team/damaged/${aside[0].replace(/\./g, "\\.")}$`).test(detail)),
      JSON.stringify(await notes(store)))
  })

test("while a process that may hold it lives, a store lock record that cannot be judged is waited on and its holder named; once it exits, the lock recovers by itself", { timeout: 20000 }, async (t) => {
  // A live holder of this version: it keeps the lock's anchor open.
  const { workspace, store } = await probed(t, "nurel-store-owner-")
  const held = await pairedWriter(t, workspace)
  const newest = await newestRecord(store)
  await writeFile(newest.file, "{}")
  const lockFile = path.join(store.directory, "locks/store.lock")
  await assert.rejects(withLock(lockFile, () => assert.fail("entered beside a live holder"), { timeoutMs: 1500 }),
    { code: "NUREL_LOCK_TIMEOUT", heldBy: `process ${held.writer.pid}, which has the lock open` })
  const writing = store.withStoreLock((transaction) => transaction.writeRecord("probe/right.json", { epoch: 2 })).then(() => "entered")
  assert.equal(await Promise.race([writing, setTimeout(400, "waiting")]), "waiting")
  held.writer.stdin.end("release\n")
  assert.equal((await held.exited)[0], 0, Buffer.concat(held.stderr).toString())
  assert.equal(await writing, "entered", "recovered once its possible holder exited")
  assert.deepEqual(await pair(store), [1, 2])
  // A runtime of this workspace from before anchors (and the launcher it names) may hold it too.
  const launcher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  t.after(() => launcher.kill("SIGKILL"))
  await once(launcher, "spawn")
  const { processStarted } = await import("../src/processes.js")
  const runtime = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); process.stdout.write('up')"],
    { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, NUREL_WORKSPACE: workspace, NUREL_LAUNCHER: `${launcher.pid}:${await processStarted(launcher.pid)}`, NURELCODE_SERVICE: undefined, NUREL_LOCK_ANCHORS: undefined } })
  const ended = once(runtime, "exit")
  t.after(() => runtime.kill("SIGKILL"))
  await once(runtime.stdout, "data")
  const again = await newestRecord(store)
  await writeFile(again.file, "{}")
  await assert.rejects(withLock(lockFile, () => assert.fail("entered beside an earlier runtime"), { timeoutMs: 1500 }),
    { code: "NUREL_LOCK_TIMEOUT", heldBy: `NurelCode process ${runtime.pid} of this workspace, the NurelCode launcher ${launcher.pid} of this workspace` })
  const later = store.withStoreLock((transaction) => transaction.writeRecord("probe/left.json", { epoch: 4 })).then(() => "entered")
  assert.equal(await Promise.race([later, setTimeout(400, "waiting")]), "waiting")
  runtime.kill("SIGKILL")
  await ended
  assert.equal(await later, "entered", "recovered once the earlier runtime exited")
  assert.deepEqual(await pair(store), [4, 2])
})

test("two real writers never overlap: the second waits through the first's damaged record while it lives, and enters after it exits, seeing both halves", { timeout: 20000 }, async (t) => {
  const { workspace, store } = await probed(t, "nurel-store-writers-recover-")
  const held = await pairedWriter(t, workspace)
  const newest = await newestRecord(store)
  await writeFile(newest.file, "{}")
  const second = store.withStoreLock(async (transaction) => {
    const seen = [(await transaction.readRecord("probe/left.json")).epoch, (await transaction.readRecord("probe/right.json")).epoch]
    await transaction.writeRecord("probe/left.json", { epoch: 2 })
    await transaction.writeRecord("probe/right.json", { epoch: 2 })
    return seen
  }, { operation: "second writer" }).then((value) => ({ value }), (error) => ({ code: error.code, message: error.message }))
  assert.deepEqual(await Promise.race([second, setTimeout(400, { waiting: true })]), { waiting: true }, "not beside the live writer")
  held.writer.stdin.end("release\n")
  assert.equal((await held.exited)[0], 0, Buffer.concat(held.stderr).toString())
  assert.deepEqual(await second, { value: [1, 1] }, "only after the first finished both halves and exited")
  assert.deepEqual(await pair(store), [2, 2])
  assert.deepEqual((await readdir(path.join(store.directory, "damaged"))).map((name) => name.replace(/^\d+-/, "")), [`store.lock.${newest.generation}`])
})
