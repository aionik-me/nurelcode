import { test } from "node:test"
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import path from "node:path"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { processOwner } from "./fixtures/process-owner.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"

for (const kind of ["claim", "barrier"]) test(`a ${kind} arriving between observation and receipt publication blocks the receipt`, { timeout: 120000 }, async (t) => {
  let armed = false
  let injected = false
  let previous
  const token = "e".repeat(32)
  const setup = await rebaseTask(t, {
    afterPhase: phase => { if (phase === "git-verified") armed = true },
    wrap: store => ({ ...store, withStoreLock: async work => {
      const result = await store.withStoreLock(work)
      if (armed && !injected) {
        injected = true
        await store.withStoreLock(async () => {
          if (kind === "claim") return store.records(`tool-claims/${setup.task.id}`).publish(`${token}.json`, {
            version: 1, token, taskID: setup.task.id, pid: process.pid, at: Date.now(), sessionID: setup.task.sessionID,
            callID: "late_read", tool: "read", userID: "msg_coder_user", assistantID: "msg_coder_final", mutating: false, writeEpoch: setup.task.writeEpoch,
          })
          previous = await store.records("tool-gates").read(`${setup.task.id}.json`)
          await store.records("tool-gates").write(`${setup.task.id}.json`, { version: 1, barrier: { token, tool: "workflow_task_done" } })
        })
      }
      return result
    } }),
  })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /tools have not drained|submission barrier has not drained/)
  assert.equal(injected, true)
  const before = await setup.publisher.inspect(operation.id)
  assert.equal(before.phase, "git-verified")
  assert.equal((await setup.store.records("rebases").list()).length, 0, "the second publication lock must observe the new barrier")
  assert.equal((await setup.store.task(setup.task.id)).state, "integrating")
  if (kind === "claim") await rm(path.join(setup.store.directory, "tool-claims", setup.task.id, `${token}.json`))
  if (kind === "barrier" && previous) await setup.store.records("tool-gates").write(`${setup.task.id}.json`, previous)
  if (kind === "barrier" && !previous) await rm(path.join(setup.store.directory, "tool-gates", `${setup.task.id}.json`))
  const done = await setup.run(operation.id)
  assert.equal(done.phase, "done")
  assert.deepEqual(done.writerAfter, before.writerAfter)
})

for (const repair of [false, true]) test(`a late native sibling blocks ${repair ? "repair" : "clean rebase"} publication until the original final settles`, async (t) => {
  let late = false
  let pending = true
  const setup = await rebaseTask(t, { afterPhase: phase => { if (phase === "git-verified") late = true } })
  await setup.advance({ conflict: repair })
  const operation = await setup.prepare()
  if (repair) {
    assert.equal((await setup.run(operation.id)).phase, "conflict")
    scriptedRepair(setup)
    await setup.publisher.prepareRepair(setup.coordinator, operation.id)
    assert.equal((await setup.broker.startConflict(setup.coordinator, operation.id)).started, true)
    assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
  }
  const messages = setup.client.session.messages
  setup.client.session.messages = async args => {
    const response = structuredClone(await messages(args))
    if (late && pending && args.path.id === setup.task.sessionID)
      response.data[0].parts.push({ type: "tool", state: { status: "running" } })
    return response
  }
  await assert.rejects(setup.publisher.finishRepair(setup.coordinator, operation.id), /engine is not idle|tools have not drained/)
  assert.equal(late, true)
  const before = await setup.publisher.inspect(operation.id)
  assert.equal(before.phase, "git-verified")
  assert.equal((await setup.store.task(setup.task.id)).state, "integrating")
  assert.equal((await setup.store.records("rebases").list()).length, 0)
  pending = false
  const done = await setup.run(operation.id)
  assert.equal(done.phase, "done")
  assert.deepEqual(done.writerAfter, before.writerAfter, "only publication retries, never private Git or model work")
  assert.equal((await setup.store.task(setup.task.id)).state, "waiting-review")
  assert.equal((await setup.store.records("rebases").list()).length, 1)
})

test("a foreign live owner cannot publish, while a dead source does not query a replacement SDK", { timeout: 120000 }, async (t) => {
  let paused = false
  const setup = await rebaseTask(t, { afterPhase: phase => {
    if (phase === "git-verified" && !paused) { paused = true; throw new Error("Pause verified Git") }
  } })
  await setup.advance()
  const operation = await setup.prepare()
  await assert.rejects(setup.run(operation.id), /Pause verified Git/)
  const owner = await processOwner(t, true)
  const record = await setup.store.records("runners").read(`${setup.task.id}.json`)
  await setup.store.records("runners").write(`${setup.task.id}.json`, { ...record, ...owner.record })
  let observations = 0
  setup.client.session.messages = async () => { observations++; throw new Error("Replacement SDK is not the original engine") }
  await assert.rejects(setup.run(operation.id), /Settled native source changed/)
  assert.equal((await setup.store.records("rebases").list()).length, 0)
  assert.equal(observations, 0)
  owner.child.stdin.end()
  const [code, signal] = await owner.closed
  assert.equal(code, 0)
  assert.equal(signal, null)
  const done = await setup.run(operation.id)
  assert.equal(done.phase, "done")
  assert.equal(observations, 0)
})
