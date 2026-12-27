import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { alive, processMark } from "../src/lock.js"
import { createTeamBroker } from "../src/team-broker.js"
import { createReviewExecution } from "../src/team-review-execution.js"
import { reviewTask } from "./fixtures/review-task.js"
import { processOwner } from "./fixtures/process-owner.js"
import { settlementServer } from "./fixtures/settlement-server.js"

for (const role of ["coder", "reviewer"]) {
  for (const identity of ["boot", "start"]) test(`settlement owner: ${role} observes a finished input after its ${identity} identity changed despite a reused live pid`,
    { skip: identity === "start" && process.platform !== "linux" ? "start ticks are read from /proc on Linux" : false }, async (t) => {
      const setup = await fixture(t, role, true)
      assert.ok(setup.owner.record.boot && setup.owner.record.machine)
      if (identity === "start") assert.ok(Number.isSafeInteger(setup.owner.record.start))
      const record = await setup.records.read(setup.filename)
      const changed = { ...record, ...identity === "boot" ? { boot: `earlier-${record.boot}`.slice(0, 64) } : { start: record.start + 1 } }
      await setup.records.write(setup.filename, changed)
      assert.equal(alive(changed.pid, changed.host, changed), false)
      assert.equal(alive(setup.owner.record.pid, setup.owner.record.host, setup.owner.record), true)
      const task = await setup.store.task(setup.task.id)
      const proof = await setup.verify()
      assert.equal(role === "coder" ? proof.admissionID : proof.input.id, setup.input.id)
      assert.deepEqual(await setup.store.task(setup.task.id), task, "observing a closed input grants no task or budget change")
      assert.deepEqual(await setup.records.read(setup.filename), changed, "observation does not adopt or renew an owner")
      assertQueries(setup)
      assert.equal(alive(setup.owner.record.pid, setup.owner.record.host, setup.owner.record), true)
    })

  test(`settlement owner: ${role} retains another process with its matching live mark`, async (t) => {
    const setup = await fixture(t, role, true)
    await assert.rejects(setup.verify(), /settled|ownership/i)
    assert.deepEqual(setup.server.state.requests, [])
  })

  for (const machine of ["foreign", "unknown"]) test(`settlement owner: ${role} retains an owner on an ${machine} machine even when its pid is absent locally`, async (t) => {
    const setup = await fixture(t, role)
    const record = await setup.records.read(setup.filename)
    const other = processMark().machine === "f".repeat(32) ? "e".repeat(32) : "f".repeat(32)
    const changed = { ...record, machine: machine === "foreign" ? other : "damaged-machine" }
    await setup.records.write(setup.filename, changed)
    await assert.rejects(setup.verify(), /settled|ownership/i)
    assert.deepEqual(setup.server.state.requests, [])
    assert.deepEqual(await setup.records.read(setup.filename), changed)
  })

  test(`settlement owner: ${role} retains a live pid whose boot identity is unknown`, async (t) => {
    const setup = await fixture(t, role, true)
    const record = { ...await setup.records.read(setup.filename), boot: "?" }
    await setup.records.write(setup.filename, record)
    await assert.rejects(setup.verify(), /settled|ownership/i)
    assert.deepEqual(setup.server.state.requests, [])
  })

  for (const change of ["busy", "running-tool", "wrong-final"]) test(`settlement owner: ${role}'s ended owner cannot substitute for ${change} runtime evidence`, async (t) => {
    const setup = await fixture(t, role)
    const before = await setup.records.read(setup.filename)
    if (change === "busy") setup.server.state.statuses = { [setup.actor.sessionID]: { type: "busy" } }
    if (change === "running-tool") setup.server.state.messages[0].parts.push({ type: "tool", state: { status: "running" } })
    if (change === "wrong-final") setup.server.state.messages[0].info.id = "msg_other_final"
    await assert.rejects(setup.verify(), /engine is not idle/i)
    assertQueries(setup)
    assert.deepEqual(await setup.records.read(setup.filename), before)
  })

  test(`settlement owner: ${role} refuses a different owner published while the real SDK observes its session`, async (t) => {
    const setup = await fixture(t, role)
    const changed = { ...await setup.records.read(setup.filename), token: randomUUID() }
    setup.server.state.beforeStatus = () => setup.records.write(setup.filename, changed)
    await assert.rejects(setup.verify(), /settlement changed/i)
    assertQueries(setup)
    assert.deepEqual(await setup.records.read(setup.filename), changed)
  })

  test(`settlement owner: ${role} retains an unconfirmed runtime stop despite owner death`, async (t) => {
    const setup = await fixture(t, role)
    const record = { ...await setup.records.read(setup.filename), nativeStop: { status: "unconfirmed", at: Date.now(), detail: "The runtime has not answered" } }
    await setup.records.write(setup.filename, record)
    await assert.rejects(setup.verify(), /settled|ownership/i)
    assert.deepEqual(setup.server.state.requests, [])
  })
}

test("settlement owner: a coder tool claim arriving during real SDK observation stays unresolved", async (t) => {
  const setup = await fixture(t, "coder")
  const records = setup.store.records(`tool-claims/${setup.task.id}`)
  const claim = { taskID: setup.task.id, detail: "Unconfirmed tool that can outlive its owner" }
  setup.server.state.beforeStatus = () => records.write("unconfirmed.json", claim)
  await assert.rejects(setup.verify(), /tools have not drained/i)
  assertQueries(setup)
  assert.deepEqual(await records.read("unconfirmed.json"), claim)
})

function assertQueries(setup) {
  assert.deepEqual(setup.server.state.requests.map((request) => request.method), ["GET", "GET"])
  assert.deepEqual(setup.server.state.requests.map((request) => request.route).sort(), [`/session/${setup.actor.sessionID}/message`, "/session/status"].sort())
  assert.ok(setup.server.state.requests.every((request) => request.directory === setup.actor.directory))
}

async function fixture(t, role, live = false) {
  const setup = await reviewTask(t)
  const server = await settlementServer(t)
  const broker = await createTeamBroker({ workspace: setup.workspace, client: server.client, readRegistry: async () => setup.registry })
  const owner = await processOwner(t, live)
  const record = { server, broker, owner }
  if (role === "coder") {
    const held = await broker.runner.acquire(setup.task.id)
    const input = await broker.runner.admit(held.ticket, { kind: "task", text: setup.task.prompt, system: "Frozen settlement system" })
    await broker.runner.bind({ sessionID: setup.task.sessionID, directory: setup.task.worktree }, { partID: input.payload.parts[0].id, messageID: "msg_owner_user" })
    await broker.runner.complete(held.ticket, input.id, { assistantID: "msg_owner_final" })
    await broker.runner.release(held.ticket)
    await setup.state("reviewing")
    Object.assign(record, { input, records: setup.store.records("runners"), filename: `${setup.task.id}.json`, actor: { sessionID: setup.task.sessionID, directory: setup.task.worktree },
      agent: "nurel-writer", model: setup.task.snapshot.model, verify: () => broker.verifySettled(setup.coordinator, setup.task.id) })
  }
  if (role === "reviewer") {
    await setup.state("reviewing")
    const execution = createReviewExecution(setup.store)
    const held = await execution.acquire(setup.review.id)
    await execution.confirmSession(held.ticket, { id: "ses_owner_review", directory: setup.review.directory, parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
    await setup.store.registerReviewer({ sessionID: "ses_owner_review", directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
    const input = await execution.admit(held.ticket, { text: "Review", system: "Frozen review system", planNotes: false })
    await execution.dispatch(held.ticket)
    const actor = await setup.store.actor({ sessionID: "ses_owner_review", directory: setup.review.directory })
    await execution.bind(actor, { partID: input.payload.parts[0].id, messageID: "msg_owner_user" })
    await execution.verdict(actor, { userID: "msg_owner_user", assistantID: "msg_verdict" }, { approved: true, findings: "No findings" })
    await execution.complete(held.ticket, { userID: "msg_owner_user", assistantID: "msg_owner_final" })
    await execution.release(held.ticket)
    Object.assign(record, { input, records: setup.store.records("review-runners"), filename: `${setup.review.id}.json`, actor: { sessionID: "ses_owner_review", directory: setup.review.directory },
      agent: setup.review.reviewer.agent, model: setup.review.reviewer.snapshot.model, verify: () => broker.verifyReviewSettled(setup.coordinator, setup.task.id) })
  }
  // The exact check/merge authority is exercised by the rebase contracts; this is read-only settlement.
  for (const state of ["approved", "testing", "ready"]) await setup.state(state)
  server.state.messages = [{ info: { id: "msg_owner_final", parentID: "msg_owner_user", role: "assistant", agent: record.agent, sessionID: record.actor.sessionID,
    providerID: record.model.providerID, modelID: record.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Finished" }] }]
  await record.records.write(record.filename, { ...await record.records.read(record.filename), ...owner.record })
  return { ...setup, ...record }
}
