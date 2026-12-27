import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { HOST, processMark } from "../src/lock.js"
import { teamStore } from "../src/team-store.js"
import { inspectTestGates, reconcileTestGates, reserveTestGate, resetTestGate } from "../src/team-test-gates.js"
import { removeLast } from "./fixtures/remove-last.js"

const operator = (setup) => ({ version: 1, id: setup.claim.id, claim: setup.claim, at: Date.now(), status: "operator-reset",
  commandCompletionVerified: false, detail: "Operator assumes the command stopped." })
const damaged = [
  ["empty object", () => ({})],
  ["null", () => null],
  ["another gate id", (setup) => ({ ...operator(setup), id: "c".repeat(32) })],
  ["another attempt", (setup) => ({ ...operator(setup), claim: { ...setup.claim, identityHash: "c".repeat(64) } })],
  ["operator claims command proof", (setup) => ({ ...operator(setup), commandCompletionVerified: true })],
  ["owner gone without evidence", (setup) => ({ ...operator(setup), status: "owner-gone", commandCompletionVerified: true, check: setup.check })],
]

for (const [name, record] of damaged) {
  const refusal = name === "null" ? /Corrupt JSON team record/ : /Damaged.*test gate reset receipt/
  test(`gate reset receipt: ${name} cannot release a live command's capacity`, async (t) => {
    const setup = await gates(t, { command: true })
    await setup.store.records("test-gate-resets").write(`${setup.claim.id}.json`, record(setup))
    await assert.rejects(setup.store.withStoreLock(() => reserveTestGate(setup.store, setup.next)), refusal)
    assert.deepEqual(await inspectTestGates(setup.store), [setup.claim])
    assert.deepEqual(await setup.folder.read("test.json"), setup.check)
    assert.equal(setup.child.exitCode, null)
  })

  test(`gate reset receipt: ${name} cannot turn an unanswered live command into a reconciled run`, async (t) => {
    const setup = await gates(t, { command: true, endedOwner: true })
    await setup.store.records("test-gate-resets").write(`${setup.claim.id}.json`, record(setup))
    await assert.rejects(reconcileTestGates(setup.store), refusal)
    assert.deepEqual(await inspectTestGates(setup.store), [setup.claim])
    assert.deepEqual(await setup.folder.read("test.json"), setup.check)
    assert.equal(setup.child.exitCode, null)
  })

  test(`gate reset receipt: ${name} is not returned as a completed operator reset`, async (t) => {
    const setup = await gates(t)
    await setup.store.records("test-gate-resets").write(`${setup.claim.id}.json`, record(setup))
    await assert.rejects(resetTestGate(setup.store, { id: setup.claim.id, assumeStopped: true }), refusal)
    assert.deepEqual(await inspectTestGates(setup.store), [setup.claim])
    assert.deepEqual(await setup.folder.read("test.json"), setup.check)
  })
}

test("gate reset receipt: a valid operator receipt fences old waiters and resumes after publication interrupted cleanup", async (t) => {
  const setup = await gates(t, { endedOwner: true })
  const receipt = await resetTestGate(setup.store, { id: setup.claim.id, assumeStopped: true })
  assert.equal(receipt.commandCompletionVerified, false)
  assert.deepEqual(await resetTestGate(setup.store, { id: setup.claim.id, assumeStopped: true }), receipt)
  // The receipt published, but the process ended before it removed the active claim.
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [setup.claim] })
  await assert.rejects(setup.store.withStoreLock(() => reserveTestGate(setup.store, setup.claim)), /reset by an operator/)
  await reconcileTestGates(setup.store)
  assert.deepEqual(await inspectTestGates(setup.store), [])
  assert.deepEqual(await setup.folder.read("test.json"), setup.check, "an assumption never rewrites test evidence")
  assert.deepEqual(await setup.store.records("test-gate-resets").read(`${setup.claim.id}.json`), receipt)
})

test("gate reset receipt: a proven owner-gone receipt completes interrupted cleanup without replaying its test", async (t) => {
  const setup = await gates(t, { command: true, endedOwner: true })
  setup.child.kill("SIGTERM")
  await setup.ended
  const first = await reconcileTestGates(setup.store)
  assert.equal(first.reconciled.length, 1)
  assert.equal(first.reconciled[0].commandCompletionVerified, true)
  const receipt = first.reconciled[0]
  await setup.folder.write("test.json", setup.check)
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [setup.claim] })
  const resumed = await reconcileTestGates(setup.store)
  assert.deepEqual(resumed.reconciled, [receipt])
  assert.deepEqual(await inspectTestGates(setup.store), [])
  assert.equal(await setup.folder.read("test.json"), undefined, "the interrupted first attempt goes back to ready to run")
  assert.deepEqual(await setup.store.records("test-gate-resets").read(`${setup.claim.id}.json`), receipt)
})

test("gate reset receipt: damage arriving before the store lock cannot finish cleanup", async (t) => {
  const setup = await publishedCleanup(t)
  const store = { ...setup.store, withStoreLock: (fn) => setup.store.withStoreLock(async () => {
    await setup.store.records("test-gate-resets").write(`${setup.claim.id}.json`, {})
    return fn()
  }) }
  await assert.rejects(reconcileTestGates(store), /Damaged.*test gate reset receipt/)
  assert.deepEqual(await inspectTestGates(setup.store), [setup.claim])
  assert.deepEqual(await setup.folder.read("test.json"), setup.check)
})

test("gate reset receipt: an admission changed before the store lock stays in place", async (t) => {
  const setup = await publishedCleanup(t)
  const changed = { ...setup.claim, identityHash: "d".repeat(64) }
  const store = { ...setup.store, withStoreLock: (fn) => setup.store.withStoreLock(async () => {
    await setup.store.records("test-gates").write("active.json", { version: 1, claims: [changed] })
    return fn()
  }) }
  assert.deepEqual((await reconcileTestGates(store)).reconciled, [])
  assert.deepEqual(await inspectTestGates(setup.store), [changed])
  assert.deepEqual(await setup.folder.read("test.json"), setup.check)
})

test("gate reset receipt: a durable decision never rewinds a different check under the same id", async (t) => {
  const setup = await publishedCleanup(t)
  const changed = { ...setup.check, identityHash: "d".repeat(64) }
  await setup.folder.write("test.json", changed)
  await reconcileTestGates(setup.store)
  assert.deepEqual(await setup.folder.read("test.json"), changed)
  assert.deepEqual(await inspectTestGates(setup.store), [])
})

async function publishedCleanup(t) {
  const setup = await gates(t, { command: true, endedOwner: true })
  setup.child.kill("SIGTERM")
  await setup.ended
  assert.equal((await reconcileTestGates(setup.store)).reconciled.length, 1)
  await setup.folder.write("test.json", setup.check)
  await setup.store.records("test-gates").write("active.json", { version: 1, claims: [setup.claim] })
  return setup
}

async function gates(t, { command = false, endedOwner = false } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-reset-receipt-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const gone = endedOwner && spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
  if (gone) await once(gone, "close")
  const mark = processMark()
  const claim = { id: "a".repeat(32), reviewID: `review-${"a".repeat(32)}`, taskID: `task-${"a".repeat(32)}`, identityHash: "a".repeat(64),
    state: "running", limit: 1, ownerPID: gone ? gone.pid : process.pid, host: HOST,
    ...gone ? { boot: mark.boot, machine: mark.machine } : mark, requestedAt: Date.now(), deadlineAt: Date.now() + 3600000 }
  const child = command && spawn(process.execPath, ["-e", 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], { detached: true, stdio: ["ignore", "pipe", "pipe"] })
  const ended = child && once(child, "close")
  if (child) {
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); await ended })
    await once(child.stdout, "data")
    assert.equal(child.exitCode, null)
  }
  const check = { ...claim, version: 1, kind: "test", status: "running", processGroupPID: child ? child.pid : undefined }
  const folder = store.records(`review-checks/${claim.reviewID}`)
  await folder.write("test.json", check)
  await store.records("test-gates").write("active.json", { version: 1, claims: [claim] })
  return { store, claim, check: await folder.read("test.json"), child, ended, folder,
    next: { ...claim, id: "b".repeat(32), identityHash: "b".repeat(64), reviewID: `review-${"b".repeat(32)}`, state: "waiting", requestedAt: claim.requestedAt + 1 } }
}
