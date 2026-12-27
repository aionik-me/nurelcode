import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { HOST, readLockDiagnostics, withLock } from "../src/lock.js"
import { withFileCalls } from "./fixtures/file-calls.js"
import { removeLast } from "./fixtures/remove-last.js"

async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-lock-diagnostics-")))
  removeLast(t, directory)
  return { directory, file: path.join(directory, "store.lock") }
}

async function timeoutRecord(file, taskID) {
  const until = Date.now() + 5000
  for (;;) {
    const record = await readFile(`${file}.timeout.json`, "utf8").then(JSON.parse, (error) => { if (error.code !== "ENOENT") throw error })
    if (record?.waiter.taskID === taskID) return record
    if (Date.now() >= until) assert.fail("the bounded timeout diagnostic was not published")
    await delay(5)
  }
}

test("memory wait diagnostics name the active operation without allowing observers to mutate ownership", async (t) => {
  const { directory, file } = await fixture(t)
  const opened = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const holding = withLock(file, async () => { opened.resolve(); await finished.promise },
    { operation: "test.holder", taskID: "task-owner", diagnostics: true })
  await opened.promise
  try {
    for (const taskID of ["task-waiter", "task-next-waiter"]) {
      await assert.rejects(withLock(file, () => assert.fail("entered while the first action held the lock"), {
        operation: "test.waiter", taskID, diagnostics: true, timeoutMs: 40,
        onWait(event) {
          assert.equal(event.waitKind, "memory")
          event.waiter.token = "changed"
          event.queueOwner.operation = "changed"
          event.holder.token = "changed"
        },
      }), (error) => {
        assert.equal(error.waitKind, "memory")
        assert.equal(error.queueOwner.operation, "test.holder")
        assert.equal(error.holder.taskID, "task-owner")
        assert.equal(error.holder.pid, process.pid)
        assert.notEqual(error.waiter.token, "changed")
        assert.notEqual(error.holder.token, "changed")
        assert.ok(error.memoryWaitMs >= 30)
        assert.equal(error.physicalWaitMs, 0)
        assert.match(error.message, /test.holder.*task-owner/)
        return true
      })
      const record = await timeoutRecord(file, taskID)
      assert.equal(record.waitKind, "memory")
      assert.equal(record.holder.operation, "test.holder")
      assert.ok(Buffer.byteLength(JSON.stringify(record)) < 16384)
    }
    assert.equal((await readdir(directory)).filter((name) => name.endsWith(".timeout.json")).length, 1)
  } finally { finished.resolve(); await holding }
  assert.equal(await withLock(file, () => "next", { diagnostics: true }), "next")
})

test("physical wait diagnostics preserve another process's operation, task and queue identity", async (t) => {
  const { file } = await fixture(t)
  const module = new URL("../src/lock.js", import.meta.url).href
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { withLock } = await import(${JSON.stringify(module)})
    await withLock(${JSON.stringify(file)}, async () => {
      process.stdout.write("held\\n")
      await new Promise(resolve => process.stdin.once("data", resolve))
    }, { operation: "child.holder", taskID: "task-child", diagnostics: true })
  `], { stdio: ["pipe", "pipe", "inherit"] })
  const exited = once(child, "exit")
  await once(child.stdout, "data")
  try {
    await assert.rejects(withLock(file, () => assert.fail("entered another process's live critical section"),
      { operation: "parent.waiter", taskID: "task-parent", diagnostics: true, timeoutMs: 60, retryMs: 5 }), (error) => {
      assert.equal(error.waitKind, "physical")
      assert.equal(error.holder.pid, child.pid)
      assert.equal(error.holder.operation, "child.holder")
      assert.equal(error.holder.taskID, "task-child")
      assert.notEqual(error.holder.queueID, error.waiter.queueID)
      assert.ok(error.physicalWaitMs >= 50)
      assert.match(error.message, /child.holder.*task-child/)
      return true
    })
    const record = await timeoutRecord(file, "task-parent")
    assert.equal(record.waitKind, "physical")
    assert.equal(record.holder.pid, child.pid)
  } finally { child.stdin.end("go\n"); assert.equal((await exited)[0], 0) }
})

test("existing generation writes retain bounded recent and slow operations, with acquisition and release timing", async (t) => {
  const { directory, file } = await fixture(t)
  await withLock(file, () => delay(100), { operation: "test.slow", taskID: "task-slow", diagnostics: true })
  for (let index = 0; index < 32; index++) await withLock(file, () => index,
    { operation: "test.fast", taskID: `task-${index}`, diagnostics: true })
  const record = await readLockDiagnostics(file)
  assert.equal(record.current.operation, "test.fast")
  assert.equal(record.current.taskID, "task-31")
  assert.equal(record.current.released, true)
  assert.ok(record.current.requestedAt <= record.current.at)
  assert.ok(record.current.at <= record.current.enteredAt)
  assert.ok(record.current.enteredAt <= record.current.finishedAt)
  assert.ok(record.current.finishedAt <= record.current.releasedAt)
  assert.ok(record.current.memoryWaitMs >= 0 && record.current.physicalWaitMs >= 0 && record.current.heldMs >= 0)
  assert.equal(record.recent.length, 8)
  assert.equal(record.slowest.length, 8)
  assert.ok(record.slowest.some((entry) => entry.operation === "test.slow"))
  assert.ok(record.slowest.every((entry, index) => !index || record.slowest[index - 1].heldMs >= entry.heldMs))
  assert.equal((await readdir(directory)).some((name) => name.endsWith(".timeout.json")), false)
})

test("normal diagnostics use only the original publication and release writes", async (t) => {
  const { directory, file } = await fixture(t)
  const measured = await withFileCalls(directory, () => withLock(file, () => 7,
    { operation: "test.counted", diagnostics: true }), ["writeFile", "link", "rename"])
  assert.equal(measured.result, 7)
  assert.deepEqual(measured.calls, { writeFile: 2, link: 1, rename: 1 })
})

test("foreign diagnostic payloads are bounded and cannot add authority or arbitrary history data", async (t) => {
  const { file } = await fixture(t)
  const entries = Array.from({ length: 30 }, (_, index) => ({ token: `old-${index}`, pid: 1, host: "x".repeat(1000),
    operation: "bad\n" + "x".repeat(1000), taskID: "x".repeat(1000), released: true, heldMs: index,
    payload: "unrelated payload must not be copied" }))
  await writeFile(`${file}.1`, JSON.stringify({ token: "legacy", pid: process.pid, host: HOST, at: Date.now(), released: true,
    diagnostics: { recent: entries, slowest: entries } }))
  assert.equal(await withLock(file, () => "ran", { diagnostics: true, operation: "test.bounded" }), "ran")
  const text = await readFile(`${file}.2`, "utf8")
  assert.ok(Buffer.byteLength(text) < 131072)
  assert.ok(!text.includes("unrelated payload"))
  const record = await readLockDiagnostics(file)
  assert.ok(record.recent.length <= 8 && record.slowest.length <= 8)
  assert.ok([...record.recent, ...record.slowest].every((entry) => (entry.operation?.length ?? 0) <= 160 && (entry.taskID?.length ?? 0) <= 200))
})

test("an action error is recorded after release and does not poison the next acquisition", async (t) => {
  const { file } = await fixture(t)
  await assert.rejects(withLock(file, () => { throw new Error("fixture action failed") },
    { diagnostics: true, operation: "test.error", taskID: "task-error" }), /fixture action failed/)
  const record = await readLockDiagnostics(file)
  assert.equal(record.current.released, true)
  assert.equal(record.current.outcome, "threw")
  assert.equal(await withLock(file, () => 1, { diagnostics: true }), 1)
})

for (const value of [null, undefined]) test(`diagnostics preserve a rejected ${String(value)} value`, async (t) => {
  const { file } = await fixture(t)
  await withLock(file, () => Promise.reject(value), { diagnostics: true })
    .then(() => assert.fail("the action rejection must propagate"), error => assert.equal(error, value))
  const record = await readLockDiagnostics(file)
  assert.equal(record.current.outcome, "threw")
  assert.equal(record.current.released, true)
})
