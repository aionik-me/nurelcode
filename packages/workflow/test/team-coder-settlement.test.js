import { test } from "node:test"
import assert from "node:assert/strict"
import { createTeamBroker } from "../src/team-broker.js"
import { alive } from "../src/lock.js"
import { CONTINUE_TEXT } from "../src/team-lineage.js"
import { reviewTask } from "./fixtures/review-task.js"
import { processOwner } from "./fixtures/process-owner.js"

async function fixture(t, { complete = true, release = true, timeout = 1000 } = {}) {
  const setup = await reviewTask(t)
  const controls = { busy: false, calls: [], status: undefined, messages: undefined, beforeStatus: undefined, beforeMessages: undefined }
  const client = { session: {
    async status(args) { controls.calls.push(["status", args]); await controls.beforeStatus?.(args); return controls.status ?? { data: controls.busy ? { [setup.task.sessionID]: { type: "busy" } } : {} } },
    async messages(args) { controls.calls.push(["messages", args]); await controls.beforeMessages?.(args); return controls.messages ?? { data: args.query.limit ? controls.transcript.slice(-args.query.limit) : controls.transcript } },
  } }
  const broker = await createTeamBroker({ workspace: setup.workspace, client, readRegistry: async () => setup.registry, nativeTimeoutMs: timeout })
  const held = await broker.runner.acquire(setup.task.id)
  t.after(() => broker.runner.release(held.ticket, { interrupted: true }).catch(() => {}))
  const input = await broker.runner.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Frozen original system" })
  await broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: input.payload.parts[0].id, messageID: "msg_settle_user" })
  controls.transcript = [{ info: { id: "msg_settle_final", parentID: "msg_settle_user", role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
    providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Finished" }] }]
  if (complete) await broker.runner.complete(held.ticket, input.id, { assistantID: "msg_settle_final" })
  if (release) await broker.runner.release(held.ticket, { interrupted: !complete })
  for (const state of ["reviewing", "approved", "testing", "ready"]) await setup.state(state)
  // Task state is arranged directly: these contracts check coder settlement,
  // not review approval or integration authority.
  return { ...setup, broker, held, input, controls, verify: () => broker.verifySettled(setup.coordinator, setup.task.id) }
}

test("settlement observes the exact completed local coder without changing task, budgets or native work", async (t) => {
  const setup = await fixture(t)
  const before = await setup.store.task(setup.task.id)
  const proof = await setup.verify()
  assert.equal(proof.admissionID, setup.input.id)
  assert.equal(proof.assistantID, "msg_settle_final")
  assert.equal(proof.revision, before.revision)
  assert.deepEqual(await setup.store.task(before.id), before)
  assert.deepEqual(setup.controls.calls.map(([method]) => method).sort(), ["messages", "status"])
})

test("a different coordinator or the coder cannot request settlement evidence", async (t) => {
  const setup = await fixture(t)
  await assert.rejects(setup.broker.verifySettled({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, setup.task.id), /coordinator/i)
  await setup.store.registerCoordinator({ sessionID: "ses_other_coord", directory: setup.workspace })
  await assert.rejects(setup.broker.verifySettled({ sessionID: "ses_other_coord", directory: setup.workspace }, setup.task.id), /different coordinator/i)
  assert.equal(setup.controls.calls.length, 0)
})

test("ready metadata cannot substitute for a native final or released owner", async (t) => {
  for (const options of [{ complete: false }, { release: false }, { complete: false, release: false }]) {
    const setup = await fixture(t, options)
    await assert.rejects(setup.verify(), /settled.*local native admission|released ownership/i)
    assert.equal(setup.controls.calls.length, 0)
  }
})

for (const state of ["ready", "integrating"]) test(`a dead original owner permits fresh exact settlement observation for a ${state} task`, async (t) => {
  const setup = await fixture(t)
  const owner = await processOwner(t)
  if (state === "integrating") await setup.state(state)
  const records = setup.store.records("runners")
  const record = { ...await records.read(`${setup.task.id}.json`), ...owner.record }
  await records.write(`${setup.task.id}.json`, record)
  const before = await setup.store.task(setup.task.id)
  assert.equal(await setup.broker.runner.completedAdmission(setup.task.id), undefined, "other callers retain the current-process default")
  assert.equal((await setup.broker.runner.completedAdmission(setup.task.id, { allowDeadOwner: true })).id, setup.input.id)
  const proof = await setup.verify()
  assert.equal(proof.admissionID, setup.input.id)
  assert.equal(proof.runnerToken, record.token)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.deepEqual(await records.read(`${setup.task.id}.json`), record, "observation does not adopt or renew the dead owner")
  assert.deepEqual(setup.controls.calls.map(([method]) => method).sort(), ["messages", "status"])
})

test("a foreign live owner refuses settlement until its actual process exits", async (t) => {
  const setup = await fixture(t)
  const owner = await processOwner(t, true)
  const records = setup.store.records("runners")
  const record = { ...await records.read(`${setup.task.id}.json`), ...owner.record }
  await records.write(`${setup.task.id}.json`, record)
  assert.equal(await setup.broker.runner.completedAdmission(setup.task.id, { allowDeadOwner: true }), undefined)
  await assert.rejects(setup.verify(), /released ownership/)
  assert.equal(setup.controls.calls.length, 0)
  owner.child.kill()
  await owner.closed
  assert.equal(alive(owner.record.pid), false)
  assert.equal((await setup.verify()).runnerToken, record.token)
  assert.deepEqual(await records.read(`${setup.task.id}.json`), record)
})

for (const kind of ["active", "interrupted", "unconfirmed-stop"]) test(`a dead ${kind} owner still cannot prove settlement`, async (t) => {
  const setup = await fixture(t, kind === "active" ? { complete: false, release: false } : kind === "interrupted" ? { complete: false } : {})
  const owner = await processOwner(t)
  const records = setup.store.records("runners")
  const record = { ...await records.read(`${setup.task.id}.json`), ...owner.record,
    ...(kind === "unconfirmed-stop" ? { nativeStop: { status: "unconfirmed", detail: "Original stop is unproven", at: Date.now() } } : {}) }
  await records.write(`${setup.task.id}.json`, record)
  await assert.rejects(setup.verify(), /released ownership/)
  assert.equal(setup.controls.calls.length, 0)
  assert.deepEqual(await records.read(`${setup.task.id}.json`), record)
})

test("busy or malformed native status never proves coder settlement", async (t) => {
  const setup = await fixture(t)
  for (const status of [{ data: { [setup.task.sessionID]: { type: "busy" } } }, { data: { [setup.task.sessionID]: null } }, { data: null }, { data: [] }, { data: {}, error: "disconnected" }]) {
    setup.controls.status = status
    await assert.rejects(setup.verify(), /not idle/i)
  }
})

test("a foreign, clipped, unfinished or changed native final cannot prove settlement", async (t) => {
  const setup = await fixture(t)
  const final = structuredClone(setup.controls.transcript[0])
  for (const change of [{ id: "msg_foreign" }, { sessionID: "ses_foreign" }, { modelID: "foreign" }, { agent: "compaction", summary: true },
    { finish: "length" }, { error: { name: "MessageAbortedError" } }, { time: {} }, { parentID: "msg_foreign_user" }]) {
    setup.controls.transcript = [{ ...final, info: { ...final.info, ...change } }]
    await assert.rejects(setup.verify(), /not idle|lineage/i)
  }
  setup.controls.transcript = [{ ...final, parts: [{ type: "tool", state: { status: "running" } }] }]
  await assert.rejects(setup.verify(), /not idle/i)
})

test("even stale task tool claims and submission barriers refuse settlement without pruning evidence", async (t) => {
  const setup = await fixture(t)
  const claims = setup.store.records(`tool-claims/${setup.task.id}`)
  const claim = { fixture: "Unconfirmed old native tool", pid: 1 }
  await claims.publish("unconfirmed.json", claim)
  await assert.rejects(setup.verify(), /tools have not drained/i)
  assert.deepEqual(await claims.read("unconfirmed.json"), claim)
  assert.equal(setup.controls.calls.length, 0)
  const other = await fixture(t)
  await other.store.records("tool-gates").write(`${other.task.id}.json`, { version: 1, barrier: { token: "unknown" } })
  await assert.rejects(other.verify(), /barrier has not drained/i)
  assert.equal(other.controls.calls.length, 0)
})

test("a hung original native engine has a bounded probe and never triggers prompt or abort", async (t) => {
  const setup = await fixture(t, { timeout: 50 })
  setup.controls.beforeStatus = () => new Promise(() => {})
  await assert.rejects(setup.verify(), /^Error: NurelCode stopped waiting for the runtime's status answer after \d+ s\. That is NurelCode's own wait, not a task limit/)
  assert.ok(setup.controls.calls.every(([method]) => ["status", "messages"].includes(method)))
})

test("settlement observation deadlines cannot expire a healthy task and permit a later successful probe", { timeout: 120000 }, async (t) => {
  for (const method of ["Status", "Messages"]) {
    const setup = await fixture(t, { timeout: 30000 })
    const before = await setup.store.task(setup.task.id)
    setup.controls[`before${method}`] = () => new Promise(() => {})
    await assert.rejects(setup.verify(), new RegExp(`NurelCode stopped waiting for the runtime's ${method.toLowerCase()} answer .* not a task limit`))
    assert.deepEqual(await setup.store.task(setup.task.id), before)
    assert.ok(setup.controls.calls.every(([operation]) => ["status", "messages"].includes(operation)))
    setup.controls[`before${method}`] = undefined
    assert.equal((await setup.verify()).admissionID, setup.input.id)
  }
})

test("cancellation during native inspection invalidates settlement", async (t) => {
  const setup = await fixture(t)
  setup.controls.beforeStatus = async () => {
    const task = await setup.store.task(setup.task.id)
    await setup.store.transition(task.id, { revision: task.revision, state: "cancelled" })
  }
  await assert.rejects(setup.verify(), /settlement changed/i)
})

test("a tool claim admitted during native inspection invalidates settlement", async (t) => {
  const setup = await fixture(t)
  setup.controls.beforeStatus = () => setup.store.records(`tool-claims/${setup.task.id}`).publish("late.json", { fixture: "Late unconfirmed tool" })
  await assert.rejects(setup.verify(), /tools have not drained/i)
  assert.ok(await setup.store.records(`tool-claims/${setup.task.id}`).read("late.json"))
})

test("legacy missing write-epoch fields retain only their original epoch-zero settlement", async (t) => {
  const setup = await fixture(t)
  const records = setup.store.records("runners")
  const { writeEpoch, ...legacy } = await records.read(`${setup.task.id}.json`)
  await records.write(`${setup.task.id}.json`, legacy)
  const admissions = setup.store.records(`admissions/${setup.task.id}`)
  const input = await admissions.read(`${setup.input.id}.json`)
  const { writeEpoch: epoch, ...payload } = input.payload
  const { createHash } = await import("node:crypto")
  await admissions.write(`${input.id}.json`, { ...input, payload, digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex") })
  assert.equal((await setup.verify()).writeEpoch, 0)
})

test("a new coder admission during inspection invalidates the old settlement", async (t) => {
  const setup = await fixture(t)
  let ticket
  t.after(() => ticket && setup.broker.runner.release(ticket, { interrupted: true }).catch(() => {}))
  setup.controls.beforeStatus = async () => {
    const held = await setup.broker.runner.acquire(setup.task.id)
    ticket = held.ticket
    await setup.broker.runner.admit(ticket, { kind: "finalize", text: "A new exact input", system: "Frozen original system" })
  }
  await assert.rejects(setup.verify(), /settlement changed/i)
})

test("a proven automatic compaction continuation remains part of the completed admission", async (t) => {
  const setup = await fixture(t)
  const final = setup.controls.transcript[0]
  const info = (id, role, more = {}) => ({ id, role, sessionID: setup.task.sessionID, ...more })
  setup.controls.transcript = [
    { info: info("msg_settle_user", "user"), parts: [{ type: "text", text: setup.task.prompt }] },
    { info: info("msg_compact", "user"), parts: [{ type: "compaction", auto: true }] },
    { info: info("msg_summary", "assistant", { parentID: "msg_compact", agent: "compaction", mode: "compaction", summary: true, finish: "stop", time: { completed: Date.now() } }), parts: [{ type: "text", text: "Visible complete summary" }] },
    { info: info("msg_continue", "user"), parts: [{ type: "text", synthetic: true, text: CONTINUE_TEXT }] },
    { ...final, info: { ...final.info, parentID: "msg_continue" } },
  ]
  assert.equal((await setup.verify()).admissionID, setup.input.id)
  setup.controls.transcript[3].parts[0].text = "Arbitrary new user goal"
  await assert.rejects(setup.verify(), /lineage/i)
})
