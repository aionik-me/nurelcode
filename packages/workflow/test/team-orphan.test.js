import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { createTaskRunner } from "../src/team-runner.js"
import { readInbox } from "../src/team-mail.js"
import { HOST, processMark } from "../src/lock.js"

const moduleURL = new URL("../src/team-broker.js", import.meta.url).href

// A coder task with one admitted input, bound to its native user, optionally completed. The
// runner record stays active, as it does inside the job until the final release.
async function admitted(t, { completed = false } = {}) {
  const setup = await team(t)
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  const input = await runner.admit(held.ticket, { kind: "task", text: "Build it", system: "Frozen fixture system" })
  await runner.bind(setup.coder, { partID: input.payload.parts[0].id, messageID: "msg_fixture_user" })
  if (completed) await runner.complete(held.ticket, input.id, { assistantID: "msg_fixture_final" })
  return { ...setup, runner, held, input }
}

// The process that owned the turn is gone: rewrite its record, then open a broker the way a
// restarted nurelcode does (a fresh module instance, since brokers are cached per process).
async function restart(setup, change = {}) {
  const record = (await setup.runner.inspect(setup.task.id)).record
  await setup.store.records("runners").write(`${setup.task.id}.json`, { ...record, pid: process.pid + 100000, ...change })
  const api = await import(`${moduleURL}?orphan=${setup.task.id}-${Object.keys(change).join("-")}`)
  return api.createTeamBroker({ workspace: setup.workspace, client: { session: {} }, readRegistry: async () => teamRegistry() })
}

const urgent = async (broker, setup) => (await readInbox(broker.store, await broker.store.actor(setup.coordinator))).messages.filter((item) => item.urgent)

test("an unfinished turn whose process died is marked interrupted and its coordinator told", async (t) => {
  const setup = await admitted(t)
  const broker = await restart(setup)
  const task = await broker.store.task(setup.task.id)
  assert.equal(task.phase, "interrupted")
  assert.match(task.lastError, /coder is no longer working[\s\S]*workflow_task_resume/)
  assert.ok((await urgent(broker, setup)).some((item) => /no longer working/.test(item.body)))
})

test("a turn completed before the crash keeps its outcome, whether or not the active admission was cleared", async (t) => {
  for (const pointing of [false, true]) {
    const setup = await admitted(t, { completed: true })
    const broker = await restart(setup, pointing ? { activeAdmissionID: setup.input.id } : {})
    const task = await broker.store.task(setup.task.id)
    assert.notEqual(task.phase, "interrupted", `completed input must not read as interrupted (active admission ${pointing ? "kept" : "cleared"})`)
    assert.ok(!(await urgent(broker, setup)).some((item) => /no longer working/.test(item.body)))
  }
})

test("a claim taken after the last completion with no new input yet counts as unfinished", async (t) => {
  const setup = await admitted(t, { completed: true })
  const completed = await setup.runner.latestCompletion(setup.task.id)
  const broker = await restart(setup, { claimedAt: completed.completedAt + 1000 })
  assert.equal((await broker.store.task(setup.task.id)).phase, "interrupted")
})

test("an owner on another machine is left alone", async (t) => {
  const setup = await admitted(t)
  // Another machine's record names that machine too: on macOS one naming this machine's identity is
  // this machine's under any host name (src/lock.js thisMachine).
  const broker = await restart(setup, { host: "another-machine.local", machine: "f".repeat(32) })
  assert.notEqual((await broker.store.task(setup.task.id)).phase, "interrupted")
})

// The native loop runs inside its owner's process, so a stop that owner requested (a stall's, a
// window's) died with it: the task reads interrupted, for the root to resume, and a new claim is free.
test("a dead owner's unconfirmed stop leaves its task interrupted and resumable", async (t) => {
  for (const status of ["requested", "unconfirmed"]) {
    const setup = await admitted(t)
    const broker = await restart(setup, { nativeStop: { status, detail: "Stalled turn: no output; NurelCode resumes it", at: Date.now() } })
    const task = await broker.store.task(setup.task.id)
    assert.equal(task.phase, "interrupted", status)
    assert.match(task.lastError, /while stopping it \(Stalled turn/)
    assert.equal((await createTaskRunner(setup.store).acquire(setup.task.id)).acquired, true, "the dead owner's stop holds no claim")
    assert.equal((await setup.runner.inspect(setup.task.id)).record.nativeStop, undefined)
  }
})

// Reuse only this test's PID; the stored mark names an earlier owner, without probing
// an unrelated host process or waiting for the kernel to recycle a PID.
for (const mark of [
  { name: "an earlier boot", change: { boot: randomUUID() } },
  ...Number.isSafeInteger(processMark().start) ? [{ name: "another process in this boot", change: { start: processMark().start > 0 ? processMark().start - 1 : 1 } }] : [],
]) for (const when of ["startup", "status"]) test(`${when} interrupts an unfinished owner from ${mark.name} despite its reused live PID`, { skip: !processMark().boot && "the machine boot identity is unavailable" }, async (t) => {
  const setup = await admitted(t)
  const broker = await restart(setup, { pid: process.pid, host: HOST, ...when === "startup" ? mark.change : {} })
  if (when === "status") {
    assert.equal((await broker.store.task(setup.task.id)).phase, "executing")
    const record = (await setup.runner.inspect(setup.task.id)).record
    await setup.store.records("runners").write(`${setup.task.id}.json`, { ...record, ...mark.change })
    await broker.status(setup.coordinator, setup.task.id)
  }
  assert.equal((await broker.store.task(setup.task.id)).phase, "interrupted")
  assert.ok((await urgent(broker, setup)).some((item) => /no longer working/.test(item.body)))
})

for (const owner of ["live", "legacy", "foreign"]) test(`orphan recovery preserves a ${owner} owner at startup and status`, async (t) => {
  const setup = await admitted(t)
  const broker = await restart(setup, { pid: process.pid, host: HOST,
    ...owner === "legacy" ? { boot: undefined, start: undefined, started: undefined } : {},
    ...owner === "foreign" ? { host: "fixture-foreign.invalid", machine: "f".repeat(32), boot: randomUUID() } : {},
  })
  assert.equal((await broker.store.task(setup.task.id)).phase, "executing")
  await broker.status(setup.coordinator, setup.task.id)
  assert.equal((await broker.store.task(setup.task.id)).phase, "executing")
  assert.deepEqual(await urgent(broker, setup), [])
})

test("a completed input from an earlier boot keeps its result despite its reused live PID", { skip: !processMark().boot && "the machine boot identity is unavailable" }, async (t) => {
  for (const pointing of [false, true]) {
    const setup = await admitted(t, { completed: true })
    const broker = await restart(setup, { pid: process.pid, host: HOST, boot: randomUUID(), ...pointing ? { activeAdmissionID: setup.input.id } : {} })
    await broker.status(setup.coordinator, setup.task.id)
    assert.notEqual((await broker.store.task(setup.task.id)).phase, "interrupted")
    assert.ok(!(await urgent(broker, setup)).some((item) => /no longer working/.test(item.body)))
  }
})
