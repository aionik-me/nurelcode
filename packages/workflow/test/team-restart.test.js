import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { buildConfig } from "../src/config.js"
import { createTeamBroker } from "../src/team-broker.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { attachSession } from "../src/team-attach.js"
import { readTeamLog } from "../src/team-log.js"
import { claimRestarts, finishRestart, readRestart, requestRestart, restartTurn } from "../src/team-restart.js"
import { team } from "./fixtures/team-mail.js"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { reviewTask } from "./fixtures/review-task.js"
import { createReviewRunner } from "../src/team-review-runner.js"
import { bindReviewInput } from "../src/team-review-input.js"
import { reviewRoundsUsed } from "../src/team-review-refunds.js"

// check runs while a coder's native turn runs until it is aborted, through the actual store,
// broker and root; the turn is cancelled after it, before the repository goes.
async function withRunningCoder(t, check) {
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
  const native = { prompts: [], aborts: [], pending: undefined, refuseAbort: false }
  const state = {}
  const client = { session: {
    list: async (args) => ({ data: sessions.filter((session) => session.directory === args.query.directory && session.title === args.query.search) }),
    create: async (args) => {
      const session = { id: "ses_restart", directory: args.query.directory, ...args.body }
      sessions.push(session)
      return { data: session }
    },
    messages: async () => ({ data: [] }),
    status: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }),
    // The runtime ends an aborted turn with an aborted assistant message; a refused abort leaves it running.
    abort: async (args) => {
      native.aborts.push(args)
      if (native.refuseAbort) return { error: { name: "UnknownError", data: { message: "abort failed" } } }
      native.pending?.resolve({ data: { info: { id: `msg_aborted_${native.aborts.length}`, role: "assistant", sessionID: args.path.id, error: { name: "MessageAbortedError", data: { message: "Aborted" } } } } })
      return { data: true }
    },
    prompt: async (args) => {
      const actor = await setup.store.actor({ sessionID: args.path.id, directory: args.query.directory })
      const bound = await state.broker.runner.bind(actor, { partID: args.body.parts[0].id, messageID: args.body.messageID ?? "msg_restart_user" })
      native.prompts.push({ messageID: bound.messageID, sessionID: args.path.id })
      native.pending = Promise.withResolvers()
      return native.pending.promise
    },
  } }
  const options = buildConfig(registry, filename, setup.directory, {}).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // A terminal UI shows the coordinator, as the one asking for the restart does.
  await attachSession(setup.store, coordinator.sessionID)
  const hooks = await teamEventPlugin({ directory: setup.directory, client }, options)
  state.broker = await createTeamBroker({ workspace: setup.directory })
  await state.broker.registerCoordinator(coordinator)
  try {
    state.task = await state.broker.start(coordinator, { agent: "glm-coder", title: "Restart fixture", prompt: "Read the assigned source" })
    for (let waited = 0; native.prompts.length < 1 && waited < 15000; waited += 50) await setTimeout(50)
    assert.equal(native.prompts.length, 1, "the coder's turn runs")
    await check({ setup, native, broker: state.broker, task: await setup.store.task(state.task.id) })
  } finally {
    native.refuseAbort = false
    await hooks.dispose()
    if (state.task) {
      await state.broker.cancel(coordinator, state.task.id)
      await state.broker.wait(state.task.id)
    }
  }
}

const answer = async (store, id) => {
  for (let waited = 0; waited < 20000; waited += 100) {
    const record = await readRestart(store, id)
    if (record?.status === "done") return record
    await setTimeout(100)
  }
}

test("an agent's restart stops a coder's running turn and resumes its task: nothing cancelled, no failure notice", { timeout: 60000 }, (t) => withRunningCoder(t, async ({ setup, native, task }) => {
  const restarted = await answer(setup.store, await requestRestart(setup.store, { kind: "coder", taskID: task.id, session: "ses_main" }))
  assert.equal(restarted?.started, true, restarted?.reason)
  assert.deepEqual(native.aborts, [{ path: { id: task.sessionID }, query: { directory: task.worktree } }], "only the coder's own session was stopped")
  for (let waited = 0; native.prompts.length < 2 && waited < 10000; waited += 50) await setTimeout(50)
  assert.equal(native.prompts.length, 2, "its turn started again")
  assert.deepEqual(native.prompts[1], native.prompts[0], "on the same session, with the same unfinished input")
  const current = await setup.store.task(task.id)
  assert.deepEqual([current.state, current.phase], ["running", "executing"], "the task goes on")
  assert.equal(current.deadlineAt, task.deadlineAt, "its budgets are untouched")
  assert.equal(await setup.store.records("failure-notices").read(`${task.id}.json`), undefined, "main is not told the coder stopped")
}))

// A stop the root cannot confirm starts no second worker: the task keeps its turn, receipt and budgets.
// stopped: the runtime did end the turn (only its join failed), so the team's own recovery may resume
// that same session later; the restart itself starts nothing.
async function assertNothingRestarted(setup, native, task, restarted, { stopped = false } = {}) {
  assert.equal(restarted?.started, false)
  assert.match(restarted.reason, /^its stop was not confirmed\b.*nothing was restarted; try again, or check the task$/)
  assert.deepEqual(native.aborts, [{ path: { id: task.sessionID }, query: { directory: task.worktree } }], "the stop was asked for once")
  await setTimeout(500)
  if (!stopped) assert.equal(native.prompts.length, 1, "no second turn was started")
  assert.ok(native.prompts.every((prompt) => prompt.sessionID === task.sessionID), "any later turn is the same session's, never a new worker's")
  const current = await setup.store.task(task.id)
  assert.deepEqual([current.sessionID, current.deadlineAt, current.coordinator], [task.sessionID, task.deadlineAt, task.coordinator], "the original task is kept with its budgets")
  assert.equal((await setup.store.tasks()).length, 1, "no other task was made")
}

test("a restart whose stop the runtime does not acknowledge restarts nothing and keeps the running turn", { timeout: 60000 }, (t) => withRunningCoder(t, async ({ setup, native, task }) => {
  native.refuseAbort = true
  const restarted = await answer(setup.store, await requestRestart(setup.store, { kind: "coder", taskID: task.id, session: "ses_main" }))
  await assertNothingRestarted(setup, native, task, restarted)
  assert.deepEqual([(await setup.store.task(task.id)).state, (await setup.store.records("runners").read(`${task.id}.json`))?.status], ["running", "active"], "its turn still runs")
}))

test("a restart whose stopped turn fails to settle restarts nothing", { timeout: 60000 }, (t) => withRunningCoder(t, async ({ setup, native, broker, task }) => {
  const wait = broker.wait
  broker.wait = (taskID) => wait(taskID).then(() => { throw new Error("join failed") })
  try {
    await assertNothingRestarted(setup, native, task, await answer(setup.store, await requestRestart(setup.store, { kind: "coder", taskID: task.id, session: "ses_main" })), { stopped: true })
  } finally { broker.wait = wait }
}))

test("a main session that took a task over restarts its coder once no terminal UI shows the task's holder", { timeout: 60000 }, (t) => withRunningCoder(t, async ({ setup, native, task }) => {
  await setup.store.registerCoordinator({ sessionID: "ses_later", directory: setup.directory })
  // This process's terminal UI shows the later session now, in place of the holder.
  await attachSession(setup.store, "ses_later")
  const restarted = await answer(setup.store, await requestRestart(setup.store, { kind: "coder", taskID: task.id, session: "ses_later" }))
  assert.equal(restarted?.started, true, restarted?.reason)
  assert.deepEqual(native.aborts, [{ path: { id: task.sessionID }, query: { directory: task.worktree } }])
  for (let waited = 0; native.prompts.length < 2 && waited < 10000; waited += 50) await setTimeout(50)
  assert.equal(native.prompts.length, 2, "its turn started again")
  assert.equal((await setup.store.task(task.id)).coordinator.sessionID, "ses_main", "the task stays its holder's")
  const notes = (await readTeamLog(path.join(setup.directory, ".nurel", "team"))).filter((entry) => entry.task === task.id && /acts for main session ses_main/.test(entry.detail ?? ""))
  assert.deepEqual(notes.map((entry) => entry.detail.replace(/^.*: /, "")), ["restart its coder"], "the team log notes who restarted it")
}))

test("a restart refuses what it cannot start again, and goes only to the process running the turn", { timeout: 60000 }, (t) => withRunningCoder(t, async ({ setup, native, task }) => {
  await setup.store.registerCoordinator({ sessionID: "ses_other", directory: setup.directory })
  const foreign = await answer(setup.store, await requestRestart(setup.store, { kind: "coder", taskID: task.id, session: "ses_other" }))
  assert.equal(foreign.started, false)
  assert.match(foreign.reason, /^Task belongs to a different coordinator: main session ses_main holds it and is still active \(a terminal UI in this NurelCode process shows it\)/,
    "another main session restarts it only once its holder is no longer active")
  assert.deepEqual(native.aborts, [], "nothing was stopped")
  // Another live process's turn is left to that process's root. That process is a real one, named by its
  // own mark: this one's record with only its pid changed named a process that had ended (on Linux at
  // once, by its start ticks), so the request was claimed here, and the record, never put back, left
  // the turn one no cancel could stop: the file ran for hours.
  const other = spawn(process.execPath, ["--input-type=module", "-e",
    `const { HOST, processMark } = await import(${JSON.stringify(new URL("../src/lock.js", import.meta.url).href)}); process.send({ pid: process.pid, host: HOST, ...processMark() }); setInterval(() => {}, 1000)`],
  { stdio: ["ignore", "ignore", "inherit", "ipc"] })
  const closed = once(other, "close")
  const runner = await setup.store.records("runners").read(`${task.id}.json`)
  const elsewhere = await once(other, "message").then(async ([mark]) => {
    await setup.store.records("runners").write(`${task.id}.json`, { ...runner, ...mark })
    const id = await requestRestart(setup.store, { kind: "coder", taskID: task.id, session: "ses_main" })
    assert.deepEqual(await claimRestarts(setup.store), [])
    assert.equal((await readRestart(setup.store, id)).status, "requested")
    return id
  }).finally(async () => {
    // Put back whatever happened: the cleanup's cancel stops only a turn its record says is this process's.
    await setup.store.records("runners").write(`${task.id}.json`, runner)
    other.kill()
    await closed
  })
  assert.equal((await answer(setup.store, elsewhere))?.started, true, "once the turn is this process's, its root takes the request")
  assert.equal(native.aborts.length, 1)
}))

// The runtime as a review runner sees it, each review turn running until it is aborted, which ends it as
// the runtime does; state.runner is the runner whose inputs its prompts bind.
function hangingReviewer(setup, state) {
  const native = { sessions: [], messages: [], prompts: [], aborts: [], pending: undefined }
  const client = { session: {
    list: async () => ({ data: native.sessions }),
    get: async (request) => ({ data: native.sessions.find((session) => session.id === request.path.id) }),
    status: async () => ({ data: native.pending ? { [native.pending.sessionID]: { type: "busy" } } : {} }),
    create: async (request) => {
      const session = { id: `ses_review_${native.sessions.length + 1}`, directory: request.query.directory, ...request.body }
      native.sessions.push(session)
      return { data: session }
    },
    messages: async (request) => {
      const own = native.messages.filter((message) => message.info.sessionID === request.path.id)
      return { data: request.query.limit ? own.slice(-request.query.limit) : own }
    },
    abort: async (request) => {
      native.aborts.push(request)
      const pending = native.pending
      native.pending = undefined
      if (!pending) return { data: true }
      const info = { ...pending.info, time: { created: Date.now(), completed: Date.now() }, error: { name: "MessageAbortedError", data: { message: "Aborted" } } }
      native.messages.push({ info, parts: [] })
      pending.resolve({ data: { info, parts: [] } })
      return { data: true }
    },
    prompt: async (request) => {
      const output = { message: { id: request.body.messageID ?? `msg_review_${native.prompts.length + 1}`, role: "user", sessionID: request.path.id, model: request.body.model, system: request.body.system }, parts: request.body.parts }
      await bindReviewInput({ store: setup.store, reviewRunner: state.runner.execution, directory: request.query.directory }, { sessionID: request.path.id, agent: request.body.agent, model: request.body.model }, output)
      if (!native.messages.some((message) => message.info.id === output.message.id)) native.messages.push({ info: output.message, parts: output.parts })
      native.prompts.push({ sessionID: request.path.id, messageID: output.message.id })
      native.pending = { ...Promise.withResolvers(), sessionID: request.path.id, info: { id: `msg_reviewer_${native.prompts.length}`, role: "assistant", sessionID: request.path.id,
        parentID: output.message.id, agent: request.body.agent, providerID: request.body.model.providerID, modelID: request.body.model.modelID } }
      return native.pending.promise
    },
  } }
  return { native, client }
}

test("a reviewer's restart stops its review turn and the same reviewer takes the candidate again, its round refunded", { timeout: 120000 }, async (t) => {
  const setup = await reviewTask(t, { reviewTimeoutMs: 120000 })
  const state = {}
  const { native, client } = hangingReviewer(setup, state)
  state.runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry })
  const first = await state.runner.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })
  try {
    for (let waited = 0; native.prompts.length < 1 && waited < 30000; waited += 50) await setTimeout(50)
    assert.equal(native.prompts.length, 1, "the review turn runs")
    const before = await setup.store.task(setup.task.id)
    state.outcome = await restartTurn({ store: setup.store, reviews: state.runner, client, restarting: new Set() },
      { kind: "review", taskID: setup.task.id, reviewID: first.reviewID, session: setup.coordinator.sessionID }, setup.coordinator)
    assert.equal(state.outcome.started, true, state.outcome.reason)
    assert.notEqual(state.outcome.reviewID, first.reviewID)
    assert.deepEqual(native.aborts, [{ path: { id: "ses_review_1" }, query: { directory: setup.review.directory } }], "only the review's own session was stopped")
    for (let waited = 0; native.prompts.length < 2 && waited < 30000; waited += 50) await setTimeout(50)
    assert.equal(native.prompts.length, 2, "the review started again")
    const task = await setup.store.task(setup.task.id)
    assert.deepEqual([task.state, task.reviewID], ["reviewing", state.outcome.reviewID], "the same candidate is under review again")
    assert.deepEqual(task.candidate, before.candidate)
    assert.deepEqual(task.reviewRefunds, [first.reviewID], "the stopped review is refunded")
    assert.equal(reviewRoundsUsed(task), 0, "and spends none of the task's review rounds")
    assert.equal(task.deadlineAt, before.deadlineAt)
  } finally {
    const task = await setup.store.task(setup.task.id)
    await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
    for (const reviewID of [first.reviewID, state.outcome?.reviewID].filter(Boolean)) {
      await state.runner.cancel(setup.coordinator, reviewID).catch(() => undefined)
      await state.runner.wait(reviewID)
    }
  }
})

// The root's watchdog stops a reviewer that shows no model output or tool activity. A restart starts
// the stopped review's fresh one itself, so while the watchdog restarted, a reviewer whose server hung
// on every try was restarted every 20 minutes for as long as the task lived, and main never heard.
// The stop starts nothing: the root's fresh review follows within AUTO_FRESH_REVIEWS, as after any
// review that ends without a verdict, and past them main hears that its reviewer stalled, how long it
// was quiet, and what it can do.
test("the watchdog's stop of a stalled reviewer starts nothing itself: fresh reviews follow within their bound, then main hears it stalled and what to do", { timeout: 120000 }, async (t) => {
  const { stopReviewTurn } = await import("../src/team-restart.js")
  const { AUTO_FRESH_REVIEWS, notifyRefundedReview, startFreshReview } = await import("../src/team-reminders.js")
  const { readInbox } = await import("../src/team-mail.js")
  const setup = await reviewTask(t)
  const state = {}
  const { native, client } = hangingReviewer(setup, state)
  state.runner = createReviewRunner({ store: setup.store, client, readRegistry: async () => setup.registry })
  const reviews = [(await state.runner.request(setup.coordinator, { taskID: setup.task.id, reviewer: "code-review" })).reviewID]
  try {
    for (let stalls = 1; stalls <= AUTO_FRESH_REVIEWS + 1; stalls++) {
      for (let waited = 0; native.prompts.length < stalls && waited < 30000; waited += 50) await setTimeout(50)
      assert.equal(native.prompts.length, stalls, "the review turn runs")
      // The watchdog's record of the stall it stops (src/team-plugin.js watchReview): quiet for 21 minutes.
      await setup.store.records("review-stalls").write(`${reviews.at(-1)}.json`, { version: 1, reviewID: reviews.at(-1), taskID: setup.task.id, since: Date.now() - 21 * 60000,
        at: Date.now(), reason: "its turn is restarted", action: `if it stays stuck, cancel the task with workflow_task_cancel; its work stays on branch ${setup.task.branch}` })
      assert.equal(await stopReviewTurn({ store: setup.store, reviews: state.runner, client }, await setup.store.task(setup.task.id), reviews.at(-1)), undefined, "its turn stops")
      const stopped = await setup.store.task(setup.task.id)
      assert.deepEqual([stopped.state, stopped.reviewID, stopped.reviewRefunds], ["waiting-review", null, reviews], "the stalled review is retired, its round refunded")
      await setTimeout(200)
      assert.equal(native.prompts.length, stalls, "the stop started no review")
      const fresh = await startFreshReview({ store: setup.store, reviews: state.runner, directory: setup.workspace }, stopped)
      if (stalls <= AUTO_FRESH_REVIEWS) reviews.push(fresh.reviewID)
      else assert.equal(fresh, undefined, `past ${AUTO_FRESH_REVIEWS} fresh reviews of the same candidate, none starts`)
    }
    await notifyRefundedReview(setup.store, await setup.store.task(setup.task.id))
    const told = (await readInbox(setup.store, await setup.store.actor(setup.coordinator))).messages.filter((message) => message.body.includes(`review ${reviews.at(-1)} of task ${setup.task.id}`))
    assert.equal(told.length, 1, "main hears it")
    assert.match(told[0].body, new RegExp(`review ${reviews.at(-1)} of task ${setup.task.id} stalled: its reviewer was quiet for 21 min \\(no model output or tool activity\\), so NurelCode stopped it\\. Its round was refunded after retirement\\.`))
    assert.match(told[0].body, /Request a fresh review with workflow_task_review, choose another enabled reviewer, or cancel the task\./)
  } finally {
    const task = await setup.store.task(setup.task.id)
    await setup.store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
    for (const reviewID of reviews) {
      await state.runner.cancel(setup.coordinator, reviewID).catch(() => undefined)
      await state.runner.wait(reviewID)
    }
  }
})

test("a restart's expiry and its answer are written under the store lock, as every writer of the store writes", async (t) => {
  const setup = await team(t)
  const id = await requestRestart(setup.store, { kind: "coder", taskID: setup.task.id, session: "ses_coord" })
  const request = await readRestart(setup.store, id)
  // Another writer holds the lock meanwhile.
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const writer = setup.store.withStoreLock(async () => { entered.resolve(); await release.promise })
  await entered.promise
  const writes = [finishRestart(setup.store, request, { started: true }), claimRestarts(setup.store, Date.now() + 3 * 60000)]
  await setTimeout(300)
  assert.equal((await readRestart(setup.store, id))?.status, "requested", "nothing is written while another writer holds the lock")
  release.resolve()
  await writer
  assert.deepEqual((await Promise.all(writes))[1], [])
  assert.equal(await readRestart(setup.store, id), undefined, "answered, then removed once expired")
})
