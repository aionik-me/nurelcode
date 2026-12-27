import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { buildConfig } from "../src/config.js"
import { createTeamBroker } from "../src/team-broker.js"
import { createTaskTools } from "../src/team-tools.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { attachSession } from "../src/team-attach.js"
import { recordCoordinatorMessage } from "../src/team-request-cap.js"

;[false, true].forEach((progress) => test(`four exhausted coder retries ${progress ? "with" : "without"} tool progress publish the right notice`, { timeout: 30000 }, async (t) => {
  const setup = await repository(t)
  const registry = teamRegistry()
  registry.providers.worker = { kind: "openai-compatible", baseURL: "http://coder.invalid/v1", models: {
    coder: { id: "fixture-coder", tools: true, context: 262144, contextMode: "manual" },
  } }
  registry.specialists["glm-coder"].model = "worker/coder"
  const filename = path.join(setup.directory, ".nurel", "workflow.json")
  await writeFile(filename, JSON.stringify(registry))
  const coordinator = { sessionID: "ses_main", directory: setup.directory }
  const sessions = []
  const controls = { prompts: 0, rootStatus: undefined }
  const fourth = Promise.withResolvers()
  const release = Promise.withResolvers()
  const brokerState = {}
  const client = { session: {
    list: async (args) => ({ data: sessions.filter((session) => session.directory === args.query.directory && session.title === args.query.search) }),
    create: async (args) => {
      const session = { id: "ses_retry", directory: args.query.directory, ...args.body }
      sessions.push(session)
      return { data: session }
    },
    messages: async () => ({ data: [] }),
    status: async (args) => args.query.directory === setup.directory && controls.rootStatus
      ? controls.rootStatus.promise : { data: {} },
    abort: async () => ({ data: true }), promptAsync: async () => ({ data: {} }),
    prompt: async (args) => {
      controls.prompts++
      const actor = await setup.store.actor({ sessionID: args.path.id, directory: args.query.directory })
      const bound = await brokerState.broker.runner.bind(actor, { partID: args.body.parts[0].id,
        messageID: args.body.messageID ?? "msg_retry_user" })
      if (controls.prompts === 5) {
        fourth.resolve()
        await release.promise
        if (progress) {
          const tools = createTaskTools({ store: setup.store, runner: brokerState.broker.runner,
            nativeToolEvidence: async () => ({ userID: bound.messageID, assistantID: "msg_progress" }) })
          await tools.release(await tools.admit(actor, { callID: "call_progress", tool: "read", args: { filePath: "src/app.js" } }))
        }
      }
      // Hold the next status observation until the test announces main idle.
      // Broker stop confirmation in the coder directory still runs normally.
      controls.rootStatus = Promise.withResolvers()
      throw new Error(`Fixture coder connection failed on prompt ${controls.prompts}`)
    },
  } }
  // Only the wall clock advances; actual store, broker, root sweep and tool
  // admission run normally. This follows the existing backoff control.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const options = buildConfig(registry, filename, setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // A terminal UI shows the coordinator throughout; its heartbeat keeps up with the moved clock.
  await attachSession(setup.store, coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.directory, client }, options)
  brokerState.broker = await createTeamBroker({ workspace: setup.directory })
  await brokerState.broker.registerCoordinator(coordinator)
  const state = {}
  const idle = async () => {
    await attachSession(setup.store, coordinator.sessionID)
    const observation = hooks.event({ event: { type: "session.idle", properties: { sessionID: coordinator.sessionID } } })
    const gate = controls.rootStatus
    controls.rootStatus = undefined
    gate?.resolve({ data: {} })
    await observation
  }
  try {
    state.task = await brokerState.broker.start(coordinator, { agent: "glm-coder", title: "Retry fixture", prompt: "Read the assigned source" })
    await brokerState.broker.wait(state.task.id)
    const original = await setup.store.task(state.task.id)
    assert.equal(await setup.store.records("failure-notices").read(`${state.task.id}.json`), undefined)
    for (const [index, delay] of [0, 10000, 30000, 60000].entries()) {
      t.mock.timers.tick(delay)
      await idle()
      if (index === 3) {
        await fourth.promise
        const premature = await setup.store.records("failure-notices").read(`${state.task.id}.json`)
        const message = premature ? await setup.store.records(`mail/coordinator-${coordinator.sessionID}`).read(`${premature.messageID}.json`) : undefined
        assert.equal(premature, undefined, message?.body ?? "the fourth retry is still executing")
        release.resolve()
      }
      await brokerState.broker.wait(state.task.id)
      assert.equal(controls.prompts, index + 2, (await setup.store.task(state.task.id)).lastError)
      if (index < 3) assert.equal(await setup.store.records("failure-notices").read(`${state.task.id}.json`), undefined)
    }
    const task = await setup.store.task(state.task.id)
    assert.equal(task.phase, "interrupted")
    assert.equal(task.counters.toolCalls, progress ? 1 : 0)
    assert.equal(task.deadlineAt, original.deadlineAt)
    const notice = await setup.store.records("failure-notices").read(`${task.id}.json`)
    assert.equal(Boolean(notice?.messageID), !progress, "tool progress must reset notice deferral before the next root sweep")
    if (progress) {
      // The root's real 10 s sweep may already be observing; an idle event then joins that
      // pass, which read the task before its progress. The next fresh pass retries.
      for (let pass = 0; pass < 3 && controls.prompts < 6; pass++) {
        await idle()
        await brokerState.broker.wait(task.id)
      }
      assert.equal(controls.prompts, 6, "progress permits an immediate new retry cycle")
    }
  } finally {
    release.resolve()
    const disposed = hooks.dispose()
    controls.rootStatus?.resolve({ data: {} })
    await disposed
    if (state.task) {
      await brokerState.broker.cancel(coordinator, state.task.id)
      await brokerState.broker.wait(state.task.id)
    }
  }
}))

// A team whose every coder turn has its summary refused because an earlier one failed
// (src/summary-frames.js), as the runtime stores that refusal (src/generation-runtime.js, type
// nurel_summary_input), with a terminal UI showing the coordinator and the real root sweep.
async function summaryTeam(t, { merge = "auto" } = {}) {
  const setup = await repository(t)
  const registry = teamRegistry()
  registry.providers.worker = { kind: "openai-compatible", baseURL: "http://coder.invalid/v1", models: {
    coder: { id: "fixture-coder", tools: true, context: 262144, contextMode: "manual" },
  } }
  registry.specialists["glm-coder"].model = "worker/coder"
  registry.team = { ...registry.team, merge }
  const filename = path.join(setup.directory, ".nurel", "workflow.json")
  await writeFile(filename, JSON.stringify(registry))
  const coordinator = { sessionID: "ses_main", directory: setup.directory }
  const sessions = []
  const prompts = []
  const team = {}
  const message = "NurelCode: an earlier summary request in this session failed; history was preserved."
  const client = { session: {
    list: async (args) => ({ data: sessions.filter((session) => session.directory === args.query.directory && session.title === args.query.search) }),
    create: async (args) => {
      const session = { id: `ses_coder_${sessions.length}`, directory: args.query.directory, ...args.body }
      sessions.push(session)
      return { data: session }
    },
    messages: async () => ({ data: [] }),
    status: async () => ({ data: {} }),
    abort: async () => ({ data: true }), promptAsync: async () => ({ data: {} }),
    prompt: async (args) => {
      prompts.push(args.path.id)
      const actor = await setup.store.actor({ sessionID: args.path.id, directory: args.query.directory })
      const bound = await team.broker.runner.bind(actor, { partID: args.body.parts[0].id, messageID: args.body.messageID ?? `msg_user_${prompts.length}` })
      return { data: { info: { id: `msg_refused_${prompts.length}`, sessionID: args.path.id, parentID: bound.messageID, role: "assistant", agent: "compaction", summary: true, mode: "compaction",
        modelID: args.body.model.modelID, providerID: args.body.model.providerID, time: { created: Date.now(), completed: Date.now() },
        error: { name: "APIError", data: { message, statusCode: 400, isRetryable: false, responseBody: JSON.stringify({ error: { message, type: "nurel_summary_input" } }) } } }, parts: [] } }
    },
  } }
  const options = buildConfig(registry, filename, setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  await attachSession(setup.store, coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.directory, client }, options)
  team.broker = await createTeamBroker({ workspace: setup.directory })
  await team.broker.registerCoordinator(coordinator)
  return { setup, coordinator, prompts, broker: team.broker,
    // Before the repository's own cleanup removes the folder.
    close: async () => {
      await hooks.dispose()
      for (const task of await setup.store.tasks({ activeOnly: true })) {
        await team.broker.cancel(coordinator, task.id)
        await team.broker.wait(task.id)
      }
    },
    start: async () => {
      const request = (await recordCoordinatorMessage(setup.store, {
        sessionID: coordinator.sessionID,
        message: { id: `msg_summary_${randomUUID().slice(0, 8)}`, role: "user" },
        parts: [{ type: "text", text: "/team build Summary fixture" }],
        settings: { investigationTaskLimit: 4, buildTaskLimit: 8, refill: { investigation: "explicit", build: "explicit" } },
        command: { action: "build", request: "Summary fixture" },
      })).batch
      const task = await team.broker.start(coordinator, { agent: "glm-coder", title: "Summary fixture", prompt: "Read the assigned source", request })
      await team.broker.wait(task.id)
      return setup.store.task(task.id)
    },
    idle: async () => {
      await attachSession(setup.store, coordinator.sessionID)
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: coordinator.sessionID } } })
    },
    notices: async (taskID) => {
      const box = setup.store.records(`mail/coordinator-${coordinator.sessionID}`)
      const mail = await Promise.all((await box.list({ namesOnly: true })).map((name) => box.read(name)))
      return mail.filter((entry) => typeof entry?.body === "string" && entry.body.includes(`task ${taskID}`) && entry.body.includes("stopped: History blocked"))
    } }
}

test("the root continues a history-blocked auto-merge coder once in a fresh session, never resumes a blocked one, and tells main once when it is blocked again", { timeout: 30000 }, async (t) => {
  const team = await summaryTeam(t)
  try {
    const blocked = await team.start()
    assert.deepEqual(blocked.disposition, { kind: "history-blocked", recovered: 0 })
    assert.deepEqual(await team.notices(blocked.id), [], "the root's own recovery holds the failure notice")
    await team.idle()
    const recovery = await team.setup.store.records("history-recovery").read(`${blocked.id}.json`)
    assert.equal(recovery?.status, "started", JSON.stringify(recovery))
    await team.broker.wait(recovery.to)
    assert.equal((await team.setup.store.task(blocked.id)).state, "cancelled")
    const fresh = await team.setup.store.task(recovery.to)
    assert.deepEqual(fresh.disposition, { kind: "history-blocked", recovered: 1 })
    assert.deepEqual(team.prompts, [blocked.sessionID, fresh.sessionID], "one prompt per session: neither blocked session was resumed")
    for (let pass = 0; pass < 3; pass++) {
      await team.idle()
      await team.broker.wait(fresh.id)
    }
    assert.equal(team.prompts.length, 2, "no resume or further fresh session was spent")
    assert.equal((await team.setup.store.task(fresh.id)).phase, "interrupted")
    assert.equal((await team.notices(fresh.id)).length, 1, "main hears once of the second block")
    assert.equal((await team.setup.store.tasks({ activeOnly: true })).filter((task) => task.agent === "glm-coder").length, 1)
  } finally { await team.close() }
})

for (const crash of ["before its successor started", "after its successor started, before it was linked"])
  test(`a history-blocked recovery that a crash cut short ${crash} gets exactly one successor from the next sweeps`, { timeout: 30000 }, async (t) => {
    // Manual merge: no automatic recovery of the blocked task can stand in for the completion, which
    // finishes a recorded intent whatever the merge mode.
    const team = await summaryTeam(t, { merge: "manual" })
    try {
      const blocked = await team.start()
      // A pass already under way read the tasks before the crash below; it ends first.
      await team.idle()
      // What continueFresh had done when the process died: the intent recorded, then the cancellation.
      const records = team.setup.store.records("history-recovery")
      await records.write(`${blocked.id}.json`, { version: 1, taskID: blocked.id, from: null, recovered: 0, to: null, automatic: true, token: randomUUID(), status: "intent", at: Date.now() })
      await team.broker.cancel(team.coordinator, blocked.id, { history: true, onlyIf: (current) => current.phase === "interrupted" })
      // The next sweep completes it: one the root's own timer began just before may have missed it.
      const complete = async () => { for (let pass = 0; pass < 3 && (await records.read(`${blocked.id}.json`)).status !== "started"; pass++) await team.idle() }
      await complete()
      // A crash after the successor started, before the recovery recorded it: the recovery back at its
      // start, the successor (bound to it by its token) with no record of its own.
      const unlinked = crash.startsWith("after") ? (await records.read(`${blocked.id}.json`)).to : undefined
      if (unlinked) {
        await team.broker.wait(unlinked)
        await records.write(`${blocked.id}.json`, { ...await records.read(`${blocked.id}.json`), status: "starting", to: null })
        await records.remove(`${unlinked}.json`)
        await complete()
      }
      const linked = await records.read(`${blocked.id}.json`)
      assert.equal(linked.status, "started", JSON.stringify(linked))
      if (unlinked) assert.equal(linked.to, unlinked, "the successor the crash left is linked by its binding, not doubled")
      await team.broker.wait(linked.to)
      await team.idle()
      await team.broker.wait(linked.to)
      const successors = (await team.setup.store.tasks()).filter((task) => task.id !== blocked.id)
      assert.deepEqual(successors.map((task) => task.id), [linked.to], "exactly one successor across both sweeps")
      assert.equal((await team.setup.store.records("salvage").read(`${linked.to}.json`)).from, blocked.id, "it continues the blocked task's work")
      const successor = await team.setup.store.task(linked.to)
      assert.deepEqual(successor.disposition, { kind: "history-blocked", recovered: 1 }, "blocked too, it counts as the chain's one fresh session")
      assert.equal(team.prompts.length, 2, "one prompt for each session, no resume")
      assert.equal((await team.notices(successor.id)).length, 1, "main hears once of its block")
      assert.equal(team.prompts.filter((session) => session === blocked.sessionID).length, 1, "the blocked session was never resumed")
    } finally { await team.close() }
  })
