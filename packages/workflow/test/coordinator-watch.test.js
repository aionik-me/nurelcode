import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import timers from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { createTeamBroker } from "../src/team-broker.js"
import { readTeamLog } from "../src/team-log.js"
import { sendMail } from "../src/team-mail.js"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { reviewTask } from "./fixtures/review-task.js"
import { teamEventPlugin } from "./fixtures/session-events.js"

async function interrupted(t, parentOf) {
  const setup = await team(t)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: current.state, phase: "interrupted", lastError: "The nurelcode process that ran this coder exited" })
  await sendMail(setup.store, setup.coordinator, { to: "coordinator", intent: "finding", urgent: true, body: "A private ancestor watcher notice" }, { noticeTask: setup.task.id })
  const observed = { status: {}, statusCalls: 0, lookups: [], prompts: [] }
  const client = { session: {
    status: async () => { observed.statusCalls++; return { data: observed.status } },
    get: async args => {
      observed.lookups.push(args.path.id)
      return { data: { id: args.path.id, parentID: await parentOf(args.path.id, setup.coordinator.sessionID) } }
    },
    promptAsync: async input => { observed.prompts.push(input); return { data: {} } },
    prompt: async () => ({ data: {} }),
  } }
  const options = buildConfig(teamRegistry(), "/tmp/unused-coordinator-watch-registry.json", setup.workspace).plugin.find(entry => entry[0].endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => hooks.dispose?.())
  const broker = await createTeamBroker({ workspace: setup.workspace })
  return { ...setup, observed, broker, hooks,
    status: id => hooks.event({ event: { type: "session.status", properties: { sessionID: id, status: { type: "busy" } } } }),
    attempts: async () => (await readTeamLog(path.join(setup.workspace, ".nurel/team"))).filter(entry => entry.type === "note" && /root (resumed|could not resume) the interrupted task/i.test(entry.detail ?? "")).length }
}

test("a headless coordinator watches four ancestors independently of attachment and ignores a fifth or unrelated session", async t => {
  const setup = await interrupted(t, (id, coordinator) => id === coordinator ? "ses_parent1"
    : /^ses_parent[1-4]$/.test(id) ? `ses_parent${Number(id.at(-1)) + 1}` : undefined)
  setup.observed.status = { ses_parent5: { type: "busy" } }
  await setup.status("ses_parent5")
  assert.deepEqual(setup.observed.lookups, [setup.coordinator.sessionID, "ses_parent1", "ses_parent2", "ses_parent3"])
  assert.equal(setup.observed.statusCalls, 0, "an event outside four parent edges cannot start a root pass")
  await setup.status("ses_unrelated")
  assert.equal(setup.observed.lookups.length, 4, "successful parent lookups share the attachment policy's cache")
  assert.equal(setup.observed.statusCalls, 0)
  assert.equal(await setup.attempts(), 0)
  setup.observed.status = { ses_parent4: { type: "busy" } }
  await setup.status("ses_parent4")
  await setup.broker.wait(setup.task.id)
  assert.equal(await setup.attempts(), 1, "the actual parent status callback acts without the ten-second sweep")
  assert.deepEqual(setup.observed.prompts.map(prompt => prompt.path.id), [setup.coordinator.sessionID])
})

test("an unknown parent lookup is retried by the next actual ancestor status event", async t => {
  const lookups = []
  const setup = await interrupted(t, (id, coordinator) => {
    if (id !== coordinator) return
    lookups.push(id)
    if (lookups.length === 1) throw new Error("Injected parent lookup failure")
    return "ses_parent"
  })
  setup.observed.status = { ses_parent: { type: "busy" } }
  await setup.status("ses_parent")
  assert.equal(lookups.length, 1)
  assert.equal(await setup.attempts(), 0)
  await setup.status("ses_parent")
  await setup.broker.wait(setup.task.id)
  assert.equal(lookups.length, 2)
  assert.equal(await setup.attempts(), 1)
})

test("a parent status event retains the coordinator's own busy merge gate", async t => {
  const setup = await reviewTask(t)
  for (const state of ["reviewing", "approved", "testing", "ready"]) await setup.state(state)
  const status = { data: { [setup.coordinator.sessionID]: { type: "busy" }, ses_parent: { type: "busy" } } }
  const client = { session: { status: async () => status,
    get: async args => ({ data: { id: args.path.id, parentID: args.path.id === setup.coordinator.sessionID ? "ses_parent" : undefined } }) } }
  const options = buildConfig(setup.registry, "/tmp/unused-coordinator-watch-registry.json", setup.workspace).plugin.find(entry => entry[0].endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => hooks.dispose?.())
  const observe = () => hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_parent", status: { type: "busy" } } } })
  const queued = () => setup.store.records("integration-queue").read(`${setup.task.id}.json`)
  await observe()
  assert.equal(await queued(), undefined)
  status.data = { ses_parent: { type: "busy" } }
  await observe()
  assert.equal((await queued())?.taskID, setup.task.id)
})

test("disposal releases an ancestor selector even when the SDK ignores cancellation", async t => {
  const entered = Promise.withResolvers()
  const setup = await interrupted(t, () => { entered.resolve(); return new Promise(() => {}) })
  const event = setup.status("ses_parent")
  await entered.promise
  await setup.hooks.dispose?.()
  assert.equal(await Promise.race([event.then(() => true), timers.setTimeout(100, false)]), true)
  assert.equal(setup.observed.statusCalls, 0, "a disposed selector must never start a root pass")
})
