import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { withLock } from "../src/lock.js"
import { integrate, openIntegration, recoverIntegration } from "../src/team-integrate.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { readTeamLog, formatTeamLog } from "../src/team-log.js"
import { readyTask } from "./fixtures/ready-task.js"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { clockedIntegrationWorker } from "./fixtures/merge-clock.js"

async function hold(store) {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const file = path.join(store.directory, "locks/integration.lock")
  const operation = withLock(file, async () => { entered.resolve(); await release.promise })
  await entered.promise
  return { file, release: async () => { release.resolve(); await operation } }
}

test("a merge lock timeout is typed and identifies the lock that never admitted the action", async (t) => {
  const setup = await readyTask(t)
  const lock = await hold(setup.repo.store)
  let entered = false
  try {
    await assert.rejects(withLock(lock.file, async () => { entered = true }, { timeoutMs: 25 }), (error) => {
      assert.equal(error.code, "NUREL_LOCK_TIMEOUT")
      assert.equal(error.lockFile, lock.file)
      assert.ok(error.waitedMs >= 25)
      return true
    })
    assert.equal(entered, false)
  } finally { await lock.release() }
})

test("integration lock contention returns retryable busy with a timeline record and no intent or checkout mutation", async (t) => {
  const setup = await readyTask(t)
  const before = setup.repo.checkout()
  const lock = await hold(setup.repo.store)
  try {
    const result = await integrate(setup.repo.store, { taskID: setup.task.id, target: "main", base: setup.base, candidate: setup.candidate }, { lockMs: 25 })
    assert.equal(result.outcome, "busy")
    assert.equal(result.retryable, true)
    assert.deepEqual(setup.repo.checkout(), before)
    assert.equal(await openIntegration(setup.repo.store), undefined)
    const entries = await readTeamLog(setup.repo.store.directory, { task: setup.task.id })
    assert.ok(entries.some((entry) => entry.type === "integration-lock" && entry.phase === "waiting"))
    assert.ok(entries.some((entry) => entry.type === "integration-lock" && entry.phase === "queued"))
    assert.match(formatTeamLog(entries), /Merge main: still queued after lock wait/)
  } finally { await lock.release() }
})

test("a lock timeout keeps the same task and candidate queued; its next worker pass merges after release", async (t) => {
  const setup = await readyTask(t)
  const queued = await enqueueIntegration(setup.repo.store, setup.coordinator, setup.task.id)
  const before = setup.repo.checkout()
  const lock = await hold(setup.repo.store)
  const worker = createIntegrationWorker(setup.repo.store, { settled: async () => {}, lockMs: 25 })
  const draining = worker.drain()
  const expired = Promise.withResolvers()
  // A slow worker must fail the test before cleanup releases the contested lock.
  const watchdog = setTimeout(() => expired.reject(new Error("Worker did not report merge-lock contention within 60 seconds")), 60000)
  try {
    const [busy] = await Promise.race([draining, expired.promise])
    assert.deepEqual([busy.status, busy.outcome], ["queued", "busy"])
    assert.equal(busy.requestedAt, queued.requestedAt)
    assert.deepEqual(busy.candidate, queued.candidate)
    assert.deepEqual(setup.repo.checkout(), before)
    const task = await setup.repo.store.task(setup.task.id)
    assert.equal(task.state, "ready")
    assert.equal(task.deadlineAt, setup.task.deadlineAt)
    assert.deepEqual(task.counters, setup.task.counters)
  } finally { clearTimeout(watchdog); await lock.release(); await draining }
  const [merged] = await worker.drain()
  assert.equal(merged.status, "merged", merged.detail)
  assert.equal(merged.requestedAt, queued.requestedAt)
  assert.equal(setup.repo.head().commit, setup.candidate.commit)
})

test("a nested lock timeout after intent publication is never disguised as harmless contention", async (t) => {
  const setup = await readyTask(t)
  const before = setup.repo.checkout()
  await assert.rejects(integrate(setup.repo.store, { taskID: setup.task.id, target: "main", base: setup.base, candidate: setup.candidate }, {
    afterPhase: async (phase) => {
      if (phase === "draining") await withLock(path.join(setup.repo.store.directory, "locks/integration.lock"), async () => {}, { timeoutMs: 25 })
    },
  }), /Timed out waiting for integration.lock/)
  assert.equal((await openIntegration(setup.repo.store)).phase, "draining")
  assert.deepEqual(setup.repo.checkout(), before)
  assert.equal((await recoverIntegration(setup.repo.store, { drainMs: 0 })).outcome, "aborted")
})

test("cancelling a task while it waits for the lock prevents mutation after the lock becomes free", async (t) => {
  const setup = await readyTask(t)
  const before = setup.repo.checkout()
  await enqueueIntegration(setup.repo.store, setup.coordinator, setup.task.id)
  const lock = await hold(setup.repo.store)
  const worker = createIntegrationWorker(setup.repo.store, { settled: async () => {}, lockMs: 5000 })
  const draining = worker.drain()
  try {
    const deadline = Date.now() + 5000
    for (;;) {
      const entries = await readTeamLog(setup.repo.store.directory, { task: setup.task.id })
      if (entries.some((entry) => entry.type === "integration-lock" && entry.phase === "waiting")) break
      if (Date.now() >= deadline) assert.fail("merge did not reach its lock wait")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const task = await setup.repo.store.task(setup.task.id)
    await setup.repo.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  } finally { await lock.release() }
  const [result] = await draining
  assert.equal(result.status, "stale")
  assert.equal((await setup.repo.store.task(setup.task.id)).state, "cancelled")
  assert.deepEqual(setup.repo.checkout(), before)
  assert.equal(await openIntegration(setup.repo.store), undefined)
})

// A task's time limit bounds its coder's work, not work already approved and tested: a ready task's
// limit crossed at the final merge boundary no longer refuses its merge, and renews nothing.
test("a task deadline crossed at the final merge boundary still merges the approved, tested task without renewing it", async (t) => {
  const setup = await readyTask(t)
  await enqueueIntegration(setup.repo.store, setup.coordinator, setup.task.id)
  const clock = { value: Date.now(), now() { return this.value } }
  const worker = await clockedIntegrationWorker(clock, await readFile(new URL("../src/team-integration-queue.js", import.meta.url), "utf8"))
  t.after(() => worker.dispose())
  let settled = 0
  const [result] = await worker.create(setup.repo.store, { settled: async () => { if (++settled === 2) clock.value = setup.task.deadlineAt + 1 } }).drain()
  assert.equal(result.status, "merged", result.detail)
  assert.equal(setup.repo.git(["rev-parse", "refs/heads/main"]), setup.candidate.commit)
  const task = await setup.repo.store.task(setup.task.id)
  assert.equal(task.state, "merged")
  assert.equal(task.deadlineAt, setup.task.deadlineAt)
  assert.deepEqual(task.counters, setup.task.counters)
})

test("a merge lock whose record is damaged while another process holds it is busy, naming that process, never an error", { timeout: 20000 }, async (t) => {
  const setup = await readyTask(t)
  const file = path.join(setup.repo.store.directory, "locks/integration.lock")
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `const { withLock } = await import(${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)})
    await withLock(${JSON.stringify(file)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => process.stdin.once("data", resolve)) })`], { stdio: ["pipe", "pipe", "inherit"] })
  const exited = once(holder, "exit")
  t.after(async () => { if (!holder.stdin.writableEnded) holder.stdin.end("go\n"); await exited })
  await once(holder.stdout, "data")
  const generation = Math.max(...(await readdir(path.dirname(file))).filter((name) => /^integration\.lock\.\d+$/.test(name)).map((name) => Number(name.split(".").at(-1))))
  await writeFile(`${file}.${generation}`, "{}")
  const result = await integrate(setup.repo.store, { taskID: setup.task.id, target: "main", base: setup.base, candidate: setup.candidate }, { lockMs: 1500 })
  assert.deepEqual([result.outcome, result.retryable], ["busy", true])
  assert.match(result.detail, new RegExp(`^Merge lock wait exceeded \\d+ ms \\(held by process ${holder.pid}, which has the lock open\\); the request remains queued for retry$`))
  assert.equal(await openIntegration(setup.repo.store), undefined)
})
