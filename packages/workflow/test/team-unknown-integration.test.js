import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { buildConfig } from "../src/config.js"
import { enqueueIntegration } from "../src/team-integration-queue.js"
import { notifyBlockedIntegration } from "../src/team-reminders.js"
import { mailStatus, readInbox } from "../src/team-mail.js"
import { saveRegistry } from "../src/registry.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { scriptedRepair } from "./fixtures/conflict-repair-task.js"
import { attachSession } from "../src/team-attach.js"

["auto", "manual"].forEach((merge) => test(`unknown integration alerts and wakes once across idle sweeps and a reloaded root (${merge})`, async (t) => {
  const setup = await heldIntegration(t, merge)
  const calls = { prompts: [], effects: [] }
  setup.client.session.status = async () => ({ data: { [setup.coordinator.sessionID]: { type: "idle" } } })
  setup.client.session.promptAsync = async (input) => { calls.prompts.push(input); return { data: true } }
  setup.client.session.prompt = async () => { calls.effects.push("prompt"); assert.fail("notice must not run a native task or review") }
  setup.client.session.abort = async () => { calls.effects.push("abort"); assert.fail("notice must not stop native work") }
  const filename = path.join(setup.workspace, ".nurel/registry.json")
  await saveRegistry(filename, setup.registry)
  const options = buildConfig(setup.registry, filename, setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const open = async () => teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  setup.lifecycle.root = await open()
  const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return setup.lifecycle.root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
  await idle()
  await idle()
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1)
  assert.equal(calls.prompts.length, 1)
  const wake = await setup.store.records("root-wakes").read((await setup.store.records("root-wakes").list())[0])
  assert.equal(wake.messages["000000000001"].status, "sent")
  assert.equal(wake.messages["000000000001"].tries, 1)
  // Observation timestamps are not a new failure/request identity.
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...setup.request, updatedAt: Date.now() + 1000 })
  await idle()
  await setup.lifecycle.root.dispose()
  setup.lifecycle.root = await open()
  await idle()
  assert.equal(calls.prompts.length, 1)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1)
  const inbox = await readInbox(setup.store, setup.coordinator)
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].urgent, true)
  assert.equal(inbox.messages[0].intent, "finding")
  assert.match(inbox.messages[0].body, /integration.*unconfirmed/i)
  assert.match(inbox.messages[0].body, /workflow_task_status/)
  assert.match(inbox.messages[0].body, /reservations/)
  assert.doesNotMatch(inbox.messages[0].body, /private-provider-payload|hidden-command/)
  assert.deepEqual(await setup.store.task(setup.task.id), setup.before)
  assert.deepEqual(await setup.store.records("runners").read(`${setup.task.id}.json`), setup.runner)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), setup.head)
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
  assert.equal((await setup.store.records("integrations").list()).length, 0)
  assert.deepEqual(calls.effects, [])
  assert.equal((await setup.store.records("integration-queue").read(`${setup.task.id}.json`)).status, "unknown")
}))

test("unknown integration informs a busy coordinator and wakes it only after a fresh idle observation", async (t) => {
  const setup = await heldIntegration(t, "manual")
  const state = { idle: false, prompts: [] }
  setup.client.session.status = async () => ({ data: { [setup.coordinator.sessionID]: { type: state.idle ? "idle" : "busy" } } })
  setup.client.session.promptAsync = async (input) => { state.prompts.push(input); return { data: true } }
  const options = buildConfig(setup.registry, "/tmp/unused-unknown-integration-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, setup.coordinator.sessionID)
  setup.lifecycle.root = await teamEventPlugin({ directory: setup.workspace, client: setup.client }, options)
  const idle = async () => { await attachSession(setup.store, setup.coordinator.sessionID); return setup.lifecycle.root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } }) }
  await idle()
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1)
  assert.equal(state.prompts.length, 0)
  state.idle = true
  await idle()
  await idle()
  assert.equal(state.prompts.length, 1)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1)
  assert.deepEqual(await setup.store.task(setup.task.id), setup.before)
})

;["resolved", "terminal", "superseded", "foreign-coordinator", "epoch"].forEach((change) => test(`unknown integration notice rechecks ${change} state before publication`, async (t) => {
  const setup = await heldIntegration(t)
  const race = { changed: false }
  // Only the lock boundary is wrapped. The concurrent state change and all
  // authorization, publication and mail handling use the real private store.
  const store = { ...setup.store, async withStoreLock(action) {
    if (!race.changed) {
      race.changed = true
      if (change === "terminal") {
        const current = await setup.store.task(setup.task.id)
        await setup.store.transition(current.id, { revision: current.revision, state: "cancelled", phase: "ended" })
      }
      if (change === "epoch") {
        // Epochs are published by protected broker operations, not the ordinary
        // transition API. Arrange a newer private record without granting edits.
        const current = await setup.store.records("tasks").read(`${setup.task.id}.json`)
        await setup.store.records("tasks").write(`${setup.task.id}.json`, { ...current,
          revision: current.revision + 1, writeEpoch: current.writeEpoch + 1, state: "fixing", phase: "executing" })
      }
      if (change !== "terminal") await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...setup.request,
        ...(change === "resolved" ? { status: "queued" } : {}),
        ...(change === "superseded" ? { requestedAt: setup.request.requestedAt + 1 } : {}),
        ...(change === "foreign-coordinator" ? { coordinator: "ses_other" } : {}),
      })
    }
    return setup.store.withStoreLock(action)
  } }
  await notifyBlockedIntegration(store, setup.request)
  assert.equal(race.changed, true, "the notice reached publication after its initial validation")
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 0)
}))

test("unknown integration identity is keyed by durable request and reason, without exposing detail", async (t) => {
  const setup = await heldIntegration(t)
  await notifyBlockedIntegration(setup.store, setup.request)
  await notifyBlockedIntegration(setup.store, { ...setup.request, updatedAt: Date.now() + 10000 })
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1)
  const next = { ...setup.request, reason: "native-unconfirmed" }
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, next)
  await notifyBlockedIntegration(setup.store, next)
  await notifyBlockedIntegration(setup.store, next)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 2)
  assert.deepEqual(await setup.store.task(setup.task.id), setup.before)
  assert.deepEqual(await setup.store.records("runners").read(`${setup.task.id}.json`), setup.runner)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), setup.head)
})

test("an unknown conflict-exhaustion claim still requires its specialized exhausted-repair proof", async (t) => {
  const setup = await heldIntegration(t)
  const request = { ...setup.request, reason: "conflict-repairs-exhausted" }
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, request)
  await notifyBlockedIntegration(setup.store, request)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 0, "generic unknown alert cannot bypass the specialized proof")
})

;["prepared", "admitted", "next-conflict"].forEach((stage) => test(`a held conflict with its candidate cleared alerts once (${stage} repair)`, async (t) => {
  const setup = await heldConflictIntegration(t, stage)
  await notifyBlockedIntegration(setup.store, setup.request)
  await notifyBlockedIntegration(setup.store, setup.request)
  const inbox = await readInbox(setup.store, setup.coordinator)
  assert.equal(inbox.messages.length, 1)
  assert.equal(inbox.messages[0].urgent, true)
  assert.match(inbox.messages[0].body, /integration.*unconfirmed/i)
  assert.doesNotMatch(inbox.messages[0].body, /private-provider-payload/)
  assert.deepEqual(await setup.store.task(setup.task.id), setup.before)
  assert.deepEqual(await setup.store.records("runners").read(`${setup.task.id}.json`), setup.runner)
  assert.deepEqual(await setup.publisher.inspect(setup.operation.id), setup.operation)
  assert.equal(await setup.git(["rev-parse", "HEAD"]), setup.head)
}))

test("a legacy cleared-candidate request binds the single retained conflict without an operation pointer", async (t) => {
  const setup = await heldConflictIntegration(t)
  const legacy = { ...setup.request }
  delete legacy.rebaseOperationID
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, legacy)
  await notifyBlockedIntegration(setup.store, legacy)
  await notifyBlockedIntegration(setup.store, legacy)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 1)
  assert.deepEqual(await setup.store.task(setup.task.id), setup.before)
})

;["operation-terminal", "request-operation", "epoch"].forEach((change) => test(`a held conflict alert rechecks its ${change} binding before publication`, async (t) => {
  const setup = await heldConflictIntegration(t)
  const race = { changed: false }
  const store = { ...setup.store, async withStoreLock(action) {
    if (!race.changed) {
      race.changed = true
      if (change === "operation-terminal") await setup.store.records("rebase-operations").write(`${setup.operation.id}.json`, { ...setup.operation, phase: "abandoned" })
      if (change === "request-operation") await setup.store.records("integration-queue").write(`${setup.task.id}.json`, { ...setup.request, rebaseOperationID: "rebase-00000000000000000000000000000000" })
      if (change === "epoch") {
        const task = await setup.store.records("tasks").read(`${setup.task.id}.json`)
        await setup.store.records("tasks").write(`${setup.task.id}.json`, { ...task, revision: task.revision + 1, writeEpoch: task.writeEpoch + 1 })
      }
    }
    return setup.store.withStoreLock(action)
  } }
  await notifyBlockedIntegration(store, setup.request)
  assert.equal(race.changed, true, "a valid initial conflict binding reached the mail publication boundary")
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 0)
}))

test("a cleared candidate without a retained conflict binding cannot publish an unknown notice", async (t) => {
  const setup = await heldIntegration(t)
  const task = await setup.store.records("tasks").read(`${setup.task.id}.json`)
  await setup.store.records("tasks").write(`${setup.task.id}.json`, { ...task, revision: task.revision + 1,
    state: "fixing", phase: "fixing", candidate: null, reviewID: null, writeEpoch: task.writeEpoch + 1 })
  await notifyBlockedIntegration(setup.store, setup.request)
  assert.equal((await mailStatus(setup.store, setup.coordinator)).unread, 0)
})

async function heldConflictIntegration(t, stage = "prepared") {
  const setup = await rebaseTask(t, stage === "next-conflict" ? { candidateCommits: [{ "app.js": "candidate second\n" }] } : {})
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await setup.advance({ conflict: true })
  const operation = await setup.run((await setup.prepare()).id)
  assert.equal(operation.phase, "conflict")
  const intent = await setup.publisher.prepareRepair(setup.coordinator, operation.id)
  if (stage !== "prepared") {
    scriptedRepair(setup)
    assert.equal((await setup.broker.startConflict(setup.coordinator, operation.id)).started, true)
    assert.ok(!(await setup.broker.wait(setup.task.id))?.error)
  }
  if (stage === "next-conflict") assert.equal((await setup.publisher.finishRepair(setup.coordinator, operation.id)).phase, "conflict")
  const before = await setup.store.task(setup.task.id)
  assert.equal(before.state, stage === "next-conflict" ? "integrating" : "fixing")
  assert.equal(before.candidate, null)
  assert.equal(before.writeEpoch, intent.payload.writeEpoch)
  const unknown = { ...request, status: "unknown", outcome: "moved", reason: "operator-held", owner: null,
    rebaseOperationID: operation.id, detail: "private-provider-payload" }
  await setup.store.records("integration-queue").write(`${before.id}.json`, unknown)
  return { ...setup, request: unknown, coordinator: await setup.store.actor(setup.coordinator), before,
    operation: await setup.publisher.inspect(operation.id), runner: await setup.store.records("runners").read(`${before.id}.json`),
    head: await setup.git(["rev-parse", "HEAD"]) }
}

async function heldIntegration(t, merge = "auto") {
  const lifecycle = {}
  t.after(() => lifecycle.root?.dispose?.())
  const setup = await rebaseTask(t, { merge })
  assert.equal((await setup.store.task(setup.task.id)).snapshot.team.merge, merge, "the fixture must exercise the requested frozen merge policy")
  const request = await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  const current = await setup.store.task(setup.task.id)
  await setup.store.transition(current.id, { revision: current.revision, state: "integrating", phase: "integrating",
    counters: { ...current.counters, modelRequests: 7, toolCalls: 11 } })
  const unknown = { ...request, status: "unknown", outcome: "moved", detail: "private-provider-payload hidden-command", owner: null }
  await setup.store.records("integration-queue").write(`${setup.task.id}.json`, unknown)
  return { ...setup, coordinator: await setup.store.actor(setup.coordinator), lifecycle, request: unknown, before: await setup.store.task(setup.task.id),
    runner: await setup.store.records("runners").read(`${setup.task.id}.json`), head: await setup.git(["rev-parse", "HEAD"]) }
}
