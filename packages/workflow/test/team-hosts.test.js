import { test } from "node:test"
import assert from "node:assert/strict"
import { HOST } from "../src/lock.js"
import { createTaskRunner } from "../src/team-runner.js"
import { team } from "./fixtures/team-mail.js"

// The same pid on another machine is a different process: these records are made foreign by
// their host and machine identity (on macOS a record naming this machine is this machine's under
// any host name), keeping this process's pid.
const foreign = (record) => ({ ...record, host: `${HOST}-other`, machine: "0123456789abcdef0123456789abcdef" })

test("confirmed-stop cleanup cannot release a runner owned by another machine with the same pid", async (t) => {
  const setup = await team(t)
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  await runner.markStop(held.ticket, { status: "confirmed", detail: "Fixture stop" })
  await setup.store.records("runners").write(`${setup.task.id}.json`, foreign((await runner.inspect(setup.task.id)).record))
  const fresh = await import(`../src/team-runner.js?foreign-stop`)
  await assert.rejects(fresh.createTaskRunner(setup.store).releaseConfirmedStop(held.ticket), /different|owner/)
})

test("a completed runner from another machine with the same pid is not accepted as settled here", async (t) => {
  const setup = await team(t)
  const runner = createTaskRunner(setup.store)
  const held = await runner.acquire(setup.task.id)
  const input = await runner.admit(held.ticket, { kind: "task", text: "Build it", system: "Fixture" })
  await runner.bind(setup.coder, { partID: input.payload.parts[0].id, messageID: "msg_host_user" })
  await runner.complete(held.ticket, input.id, { assistantID: "msg_host_final" })
  await runner.release(held.ticket)
  await setup.store.records("runners").write(`${setup.task.id}.json`, foreign((await runner.inspect(setup.task.id)).record))
  assert.equal(await runner.completedAdmission(setup.task.id), undefined)
})
