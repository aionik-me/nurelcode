import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readdir, realpath, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { processMark } from "../src/lock.js"
import { teamStore } from "../src/team-store.js"
import { laneSettled } from "../src/team-reminders.js"
import { readTeamLog } from "../src/team-log.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { councilSnapshot } from "./fixtures/council-snapshot.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { EXTEND_CONTRACT } from "./fixtures/nurel-lease-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

const moduleURL = new URL("../src/team-transport.js", import.meta.url).href
const main = { reference: "lan/main", provider: { baseURL: "http://fixture.invalid:8090/v1" }, model: { slot: 0 }, main: true }
const dedicatedMain = { ...main, provider: { baseURL: "http://main.invalid:8090/v1" } }

for (const role of ["coder", "council"]) for (const queued of [false, true]) test(`pause boundary review: ${role} ${queued ? "already queued" : "new"} request waits for resume`, { timeout: 10000 }, async (t) => {
  const { createPauseController, pauseTeam, readTeamPause, resumeTeam, waitWhilePaused } = await import("../src/team-pause.js")
  const { teamFetch } = await import(moduleURL)
  const { scheduler, worker, store, directory } = await fixture(t, { configuredLanes: [role === "council" ? councilMain : dedicatedMain] })
  const request = role === "council" ? await councilMember(store, directory, "pause-boundary") : await worker("pause-boundary", { slot: null })
  const holder = queued ? await scheduler.acquire(role === "council" ? await councilMember(store, directory, "pause-holder") : await worker("pause-holder", { slot: null })) : undefined
  const pause = async () => {
    await pauseTeam(store, { reason: "private review" })
    await createPauseController({ store, directory }).step()
    assert.equal((await readTeamPause(store)).state, "paused")
  }
  if (!queued) await pause()
  const sent = Promise.withResolvers()
  const states = []
  const transport = teamFetch(async () => {
    states.push((await readTeamPause(store))?.state ?? "running")
    sent.resolve()
    return events(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'])
  }, scheduler, { directory: request.actor.directory,
    hold: async (call) => waitWhilePaused(store, await store.actor(call.actor), call.signal) })
  t.after(() => transport.dispose())
  const init = wire(request, { id_slot: null, model: role === "council" ? "main" : "fixture-model" })
  if (request.messageID) init.headers["x-nurel-team-user"] = request.messageID
  const pending = transport(`http://fixture.invalid:${role === "council" ? "8001" : "8090"}/v1/chat/completions`, init).then((response) => response.text())
  void pending.catch(() => {})
  if (queued) {
    await until(async () => (await scheduler.inspect(holder.lane)).queue.length === 1)
    await pause()
    await scheduler.finish(holder, { outcome: "not-dispatched" })
  }
  // A received request provides the decisive negative. A held request is released below;
  // its eventual provider callback records the durable state at the actual send boundary.
  await Promise.race([sent.promise, setTimeout(1100)])
  const job = role === "council" ? await store.withStoreLock((transaction) => transaction.readRecord(`council-jobs/${createHash("sha256").update(request.actor.sessionID).digest("hex")}/${createHash("sha256").update(request.messageID).digest("hex")}.json`)) : await store.task(request.taskID)
  const requestsBeforeResume = job.counters.modelRequests
  await resumeTeam(store)
  await pending
  t.diagnostic(JSON.stringify({ role, queued, states, requestsBeforeResume }))
  assert.equal(requestsBeforeResume, 0, "A paused request is never charged")
  assert.deepEqual(states, ["resuming"], "The provider is called only after resume")
})

// Real pause publication plus a native-evidence gate exercise the interval after
// the scheduler grants capacity and before its final dispatch transaction.
for (const role of ["coder", "council"]) test(`pause dispatch: ${role} grant retires before waiting and resumes once`, { timeout: 10000 }, async (t) => {
  const { teamFetch } = await import(moduleURL)
  const { readTeamPause, resumeTeam } = await import("../src/team-pause.js")
  const summary = { reference: "lan/summary", provider: { baseURL: "http://fixture.invalid:8090/v1" }, model: { id: "fixture-model", slot: 1 } }
  const { scheduler, worker, store, directory } = await fixture(t, { configuredLanes: role === "council" ? [councilMain] : [dedicatedMain, summary] })
  const request = role === "council" ? await councilMember(store, directory, "grant-pause") : await worker("grant-pause")
  const laneKey = role === "council" ? "fixture.invalid:8001" : "fixture.invalid:8090#1"
  const identity = { userID: request.messageID ?? "msg_pause_user", assistantID: "msg_pause_assistant" }
  const observed = { evidence: 0, states: [] }
  const transport = teamFetch(async () => {
    observed.states.push((await readTeamPause(store))?.state)
    return events(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'])
  }, scheduler, { directory: request.actor.directory, requireNativeIdentity: true, nativeRequest: async () => {
    if (++observed.evidence === 2) await fullyPause(store, directory)
    return identity
  } })
  t.after(() => transport.dispose())
  const init = wire(request, role === "council" ? { id_slot: null, model: "main" } : {})
  init.headers["x-nurel-team-user"] = identity.userID
  const pending = transport(`http://fixture.invalid:${role === "council" ? "8001" : "8090"}/v1/chat/completions`, init).then((response) => response.text())
  void pending.catch(() => {})
  await until(async () => (await scheduler.inspect(laneKey)).completed.some((entry) => entry.outcome === "not dispatched: team paused"))
  const lane = await scheduler.inspect(laneKey)
  assert.deepEqual([lane.queue.length, lane.leases.length, observed.states.length], [0, 0, 0])
  if (role === "coder") {
    assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
    // The held coder releases even its worker lane for main's compaction.
    const native = { userID: "msg_summary_user", assistantID: "msg_summary_assistant", purpose: "compaction" }
    const ticket = await scheduler.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: summary.reference, native })
    assert.equal(ticket.lane, laneKey)
    await scheduler.dispatch(ticket, native)
    await scheduler.finish(ticket, { finishReason: "stop" })
  }
  const mainTicket = await scheduler.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: role === "council" ? councilMain.reference : dedicatedMain.reference })
  await scheduler.dispatch(mainTicket)
  await scheduler.finish(mainTicket, { finishReason: "stop" })
  await resumeTeam(store)
  await pending
  assert.deepEqual(observed.states, ["resuming"])
  assert.equal(observed.evidence, 4)
})

for (const hook of [false, true]) test(`pause dispatch: queued request drops its ticket while capacity stays blocked, ${hook ? "noop hook and disposal" : "no hook and cancellation"}`, { timeout: 10000 }, async (t) => {
  const { teamFetch } = await import(moduleURL)
  const { scheduler, worker, store, directory } = await fixture(t)
  const holder = await scheduler.acquire(await worker("blocked-holder"))
  const request = await worker("held-queue")
  const controller = new AbortController()
  const observed = { native: 0, hooks: 0 }
  const transport = teamFetch(async () => assert.fail("Held request must not send"), scheduler, {
    directory: request.actor.directory,
    ...(hook ? { hold: async () => { observed.hooks++ } } : {}),
    nativeRequest: async () => { observed.native++; return { userID: "msg_held_user", assistantID: "msg_held_assistant" } },
  })
  t.after(() => transport.dispose())
  const init = wire({ ...request, signal: controller.signal })
  init.headers["x-nurel-team-user"] = "msg_held_user"
  const pending = transport("http://fixture.invalid:8090/v1/chat/completions", init)
  const rejected = assert.rejects(pending, { name: "AbortError" })
  await until(async () => (await scheduler.inspect(holder.lane)).queue.length === 1)
  await fullyPause(store, directory)
  await until(async () => (await scheduler.inspect(holder.lane)).queue.length === 0)
  // The owner of capacity remains alive; a pause is noticed without a lane release.
  await setTimeout(1100)
  assert.deepEqual(observed, { native: 1, hooks: hook ? 1 : 0 }, "A held request does not spin through admission")
  if (hook) await transport.dispose()
  if (!hook) controller.abort()
  await rejected
  const lane = await scheduler.inspect(holder.lane)
  assert.deepEqual(lane.leases.map((entry) => entry.token), [holder.token])
  assert.equal(lane.completed.length, 0)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
  await scheduler.finish(holder, { outcome: "not-dispatched" })
})

test("pause dispatch: disposal joins a retired grant without quarantine or counter charge", { timeout: 10000 }, async (t) => {
  const { teamFetch } = await import(moduleURL)
  const { scheduler, worker, store, directory } = await fixture(t)
  const request = await worker("grant-disposal")
  const observed = { native: 0 }
  const transport = teamFetch(async () => assert.fail("Paused grant must not send"), scheduler, {
    directory: request.actor.directory, nativeRequest: async () => {
      if (++observed.native === 2) await fullyPause(store, directory)
      return { userID: "msg_grant_user", assistantID: "msg_grant_assistant" }
    },
  })
  t.after(() => transport.dispose())
  const init = wire(request)
  init.headers["x-nurel-team-user"] = "msg_grant_user"
  const rejected = assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", init), { name: "AbortError" })
  await until(async () => (await scheduler.inspect("fixture.invalid:8090#1")).completed.length === 1)
  await transport.dispose()
  await rejected
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.deepEqual([lane.queue.length, lane.leases.length, lane.completed.length], [0, 0, 1])
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
})

for (const key of ["userID", "assistantID", "jobMessageID", "purpose"]) test(`pause dispatch: changed ${key} cannot replay the original body after resume`, { timeout: 10000 }, async (t) => {
  const { teamFetch } = await import(moduleURL)
  const { resumeTeam } = await import("../src/team-pause.js")
  const { scheduler, worker, store, directory } = await fixture(t)
  const request = await worker("identity-pause")
  const identity = { userID: "msg_original_user", assistantID: "msg_original_assistant" }
  const observed = { native: 0 }
  const transport = teamFetch(async () => assert.fail("Old generation body must never send"), scheduler, {
    directory: request.actor.directory, requireNativeIdentity: true, nativeRequest: async () => {
      if (++observed.native === 2) await fullyPause(store, directory)
      return identity
    },
  })
  t.after(() => transport.dispose())
  const init = wire(request)
  init.headers["x-nurel-team-user"] = identity.userID
  const rejected = assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", init), /Native generation evidence/)
  await until(async () => (await scheduler.inspect("fixture.invalid:8090#1")).completed.length === 1)
  // Mutate the same object returned by the callback: the initial snapshot must not alias it.
  identity[key] = key === "purpose" ? "compaction" : "msg_substituted"
  await resumeTeam(store)
  await rejected
  assert.equal(observed.native, 3)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.deepEqual([lane.queue.length, lane.leases.length], [0, 0])
})

test("pause dispatch: damaged record holds without a hook until a real resume", { timeout: 10000 }, async (t) => {
  const { teamFetch } = await import(moduleURL)
  const { readTeamPause, resumeTeam } = await import("../src/team-pause.js")
  const { scheduler, worker, store } = await fixture(t)
  const request = await worker("damaged-pause")
  await store.records("pause").write("state.json", { damaged: true })
  const observed = { native: 0, sent: 0 }
  const entered = Promise.withResolvers()
  const transport = teamFetch(async () => { observed.sent++; return events(['data: {"choices":[{"finish_reason":"stop"}]}\n\n']) }, scheduler, {
    directory: request.actor.directory,
    nativeRequest: async () => { observed.native++; entered.resolve(); return { userID: "msg_damaged_user", assistantID: "msg_damaged_assistant" } },
  })
  t.after(() => transport.dispose())
  const init = wire(request)
  init.headers["x-nurel-team-user"] = "msg_damaged_user"
  const pending = transport("http://fixture.invalid:8090/v1/chat/completions", init).then((response) => response.text())
  void pending.catch(() => {})
  await entered.promise
  await setTimeout(1100)
  assert.deepEqual(observed, { native: 1, sent: 0 })
  assert.equal((await readTeamPause(store)).damaged, true)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
  assert.deepEqual((await scheduler.inspect("fixture.invalid:8090#1")).leases, [])
  await resumeTeam(store)
  await pending
  assert.deepEqual(observed, { native: 3, sent: 1 })
})

test("pause dispatch: a coder wrapping up and an existing council job may finish while pausing", async (t) => {
  const { pauseTeam, readTeamPause } = await import("../src/team-pause.js")
  const { scheduler, worker, store, directory } = await fixture(t, { configuredLanes: [councilMain] })
  const request = await worker("wrapping-up")
  const council = await councilMember(store, directory, "wrapping-council")
  const coderTicket = await scheduler.acquire(request)
  const councilTicket = await scheduler.acquire(council)
  await pauseTeam(store)
  await store.withStoreLock(async () => {
    const record = await readTeamPause(store)
    await store.records("pause").write("state.json", { ...record, tasks: { [request.taskID]: { status: "wrapping-up", state: "running", since: Date.now(), coordinator: "ses_main", title: "Wrap up", agent: "writer" } } })
  })
  assert.equal((await readTeamPause(store)).state, "pausing")
  assert.equal(await scheduler.dispatch(coderTicket), undefined)
  assert.equal(await scheduler.dispatch(councilTicket), undefined)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 1)
  await scheduler.finish(coderTicket, { finishReason: "stop" })
  await scheduler.finish(councilTicket, { finishReason: "stop" })
})

// A council member's gateway runs its reply in extend mode (the inference team's contract, section 3.4):
// one reply may think past the turn's job deadline while it holds to its contract.
test("a council job past its fixed deadline still takes the member's next request when its healthy extend reply earned the time; a job that earned none is refused", { timeout: 10000 }, async (t) => {
  const { scheduler, store, directory } = await fixture(t, { configuredLanes: [councilMain] })
  const council = await councilMember(store, directory, "long-think", { deadlineMs: 400 })
  const headers = { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(new TextEncoder().encode(text)) } }, { highWaterMark: 0 })
  const life = requestLifetime()
  life.sent(council.actor.sessionID, providerBounds({ kind: "nurel" }))
  const reader = life.answer(new Response(body, { headers }), { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
  // Its reply thinks for 900 ms, a keepalive every 100 ms, past the job's 400 ms; then it ends.
  for (let beat = 0; beat < 9; beat++) {
    feed.push(": keepalive\n\n")
    await reader.read()
    await setTimeout(100)
  }
  feed.push("data: [DONE]\n\n")
  await reader.read()
  const ticket = await scheduler.acquire(council)
  assert.equal(await scheduler.dispatch(ticket), undefined, "the request after the long think is admitted")
  await scheduler.finish(ticket, { finishReason: "stop" })
  const digest = (value) => createHash("sha256").update(value).digest("hex")
  const job = await store.withStoreLock((transaction) => transaction.readRecord(`council-jobs/${digest(council.actor.sessionID)}/${digest(council.messageID)}.json`))
  const credit = await store.withStoreLock((transaction) => transaction.readRecord(`council-credits/${digest(council.actor.sessionID)}/${digest(council.messageID)}.json`))
  assert.ok(credit.ms >= 500 && credit.ms <= credit.through - job.admittedAt, "about the reply's 900 ms, never more than passed")
  assert.equal(job.deadlineAt - job.admittedAt <= 400, true, "the job's own deadline never moves")
  // A member whose job earned nothing is refused past its deadline, as before.
  const idle = await councilMember(store, directory, "no-think", { deadlineMs: 300 })
  await setTimeout(400)
  await assert.rejects(scheduler.acquire(idle), /deadline exceeded/)
})

async function fullyPause(store, directory) {
  const { createPauseController, pauseTeam, readTeamPause } = await import("../src/team-pause.js")
  await pauseTeam(store, { reason: "private pause dispatch review" })
  await createPauseController({ store, directory }).step()
  assert.equal((await readTeamPause(store)).state, "paused")
}

for (const asRequest of [false, true]) test(`disposing an instance cancels its ${asRequest ? "Request" : "URL"} provider stream and joins its own lease settlement`, async (t) => {
  const { scheduler, worker } = await fixture(t, { configuredLanes: [dedicatedMain] })
  const request = await worker("exiting", { slot: null, concurrency: 2, reconcile: "trust-disconnect" })
  const other = await scheduler.acquire(await worker("other-owner", { slot: null, concurrency: 2, reconcile: "trust-disconnect" }))
  await scheduler.dispatch(other)
  const { teamFetch } = await import(moduleURL)
  const cancelled = []
  const transport = teamFetch(async (_, init) => new Response(new ReadableStream({
    cancel(reason) { assert.equal(init.signal.aborted, true); cancelled.push(reason.name) },
  }), { headers: { "content-type": "text/event-stream" } }), scheduler, { directory: request.actor.directory })
  const url = "http://fixture.invalid:8090/v1/chat/completions"
  const init = wire(request, { id_slot: null })
  await transport(asRequest ? new Request(url, init) : url, asRequest ? undefined : init)
  const before = (await scheduler.inspect(other.lane)).leases.find((lease) => lease.token === other.token)
  await Promise.all([transport.dispose(), transport.dispose()])
  const after = await scheduler.inspect(other.lane)
  assert.deepEqual(cancelled, ["AbortError"])
  assert.deepEqual(after.leases, [before], "the other transport's lease stays byte-for-byte intact")
  assert.equal(after.completed.length, 1)
  assert.match(after.completed[0].outcome, /connection ended/)
  await assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", wire(request, { id_slot: null })), /instance stopped/)
  await scheduler.finish(other, { finishReason: "stop" })
})

test("instance disposal follows trust-disconnect policy and preserves manual quarantine", async (t) => {
  const { scheduler, worker } = await fixture(t, { configuredLanes: [dedicatedMain] })
  const { teamFetch } = await import(moduleURL)
  for (const reconcile of ["manual", "trust-disconnect"]) {
    const request = await worker(`quarantine-${reconcile}`, { slot: null, reconcile })
    const transport = teamFetch(async () => new Response(new ReadableStream({
      cancel() { if (reconcile === "trust-disconnect") throw new Error("Cancellation unconfirmed") },
    }), { headers: { "content-type": "text/event-stream" } }), scheduler, { directory: request.actor.directory })
    await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request, { id_slot: null }))
    await transport.dispose()
    const lane = await scheduler.inspect("fixture.invalid:8090")
    assert.equal(lane.leases.length, reconcile === "manual" ? 1 : 0)
    assert.equal(lane.completed.length, reconcile === "manual" ? 0 : 2)
    if (reconcile === "manual") {
      assert.equal(lane.leases[0].state, "unknown")
      await scheduler.reconcile({ lane: lane.key, token: lane.leases[0].token }, { manual: true, by: "user" })
    }
  }
})

test("instance disposal removes its queued request without a charge or a provider dispatch", async (t) => {
  const { scheduler, worker, store } = await fixture(t, { configuredLanes: [dedicatedMain] })
  const holder = await scheduler.acquire(await worker("holding", { slot: null }))
  await scheduler.dispatch(holder)
  const request = await worker("queued-exit", { slot: null })
  const { teamFetch } = await import(moduleURL)
  const transport = teamFetch(async () => { assert.fail("Queued request must never dispatch") }, scheduler, { directory: request.actor.directory })
  const pending = transport("http://fixture.invalid:8090/v1/chat/completions", wire(request, { id_slot: null }))
  const rejected = assert.rejects(pending, /abort|instance stopped/i)
  await until(async () => (await scheduler.inspect(holder.lane)).queue.length === 1)
  await transport.dispose()
  await rejected
  assert.equal((await scheduler.inspect(holder.lane)).queue.length, 0)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
  assert.equal((await scheduler.inspect(holder.lane)).leases[0].token, holder.token)
  await scheduler.finish(holder, { finishReason: "stop" })
})

test("instance disposal aborts a provider request before response headers and awaits settlement", async (t) => {
  const { scheduler, worker } = await fixture(t, { configuredLanes: [dedicatedMain] })
  const request = await worker("before-headers", { slot: null, reconcile: "trust-disconnect" })
  const { teamFetch } = await import(moduleURL)
  const sent = Promise.withResolvers()
  const transport = teamFetch(async (_, init) => {
    sent.resolve()
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }))
  }, scheduler, { directory: request.actor.directory })
  const pending = transport("http://fixture.invalid:8090/v1/chat/completions", wire(request, { id_slot: null }))
  const rejected = assert.rejects(pending, /instance stopped/)
  await sent.promise
  await transport.dispose()
  await rejected
  assert.equal((await scheduler.inspect("fixture.invalid:8090")).leases.length, 0)
})

async function fixture(t, options = {}) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-lanes-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const { createTeamScheduler } = await import(moduleURL)
  const scheduler = await createTeamScheduler({ workspace: directory, configuredLanes: [main], pollMs: 5, ...options })
  const worker = async (name, { slot = 1, baseURL = "http://fixture.invalid:8090/v1", prefillLimit = 0, concurrency = 1, reconcile = "manual", requests = 64, timeoutMs = 1800000 } = {}) => {
    const frozen = snapshot(name)
    const model = frozen.model.provider.models.writer
    if (slot === null) delete model.slot
    if (slot !== null) model.slot = slot
    frozen.model.alias = name
    frozen.model.reference = `lan/${name}`
    frozen.model.provider.baseURL = baseURL
    frozen.model.provider.models = { [name]: model }
    frozen.model.destination = baseURL.replace(/\/v1\/?$/, "")
    const url = new URL(baseURL)
    frozen.model.lane = `${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}${slot === null ? "" : `#${slot}`}`
    Object.assign(frozen.team, { prefillLimit, concurrency, reconcile })
    frozen.bounds.modelRequests = requests
    frozen.bounds.timeoutMs = timeoutMs
    const task = await store.createTask({ snapshot: frozen, coordinator: { sessionID: "ses_main", directory }, title: name, prompt: "Synthetic task", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
    await mkdir(task.worktree, { recursive: true })
    const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${name}` })
    await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
    return { actor: { sessionID: `ses_${name}`, directory: task.worktree }, modelReference: frozen.model.reference, taskID: task.id, signal: t.signal }
  }
  return { directory, store, scheduler, worker, createTeamScheduler }
}

// The runtime's view of each session's replies and status, and a llama.cpp server answering /slots,
// as src/team-reminders.js laneSettled reads them. Unreadable answers /slots with an error.
async function nativeServer(t) {
  const native = { slots: new Map(), replies: new Map(), status: {}, unreadable: false }
  const server = createServer((request, response) => request.url !== "/slots" || native.unreadable ? response.writeHead(503).end()
    : response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([...native.slots].map(([id, busy]) => ({ id, is_processing: busy })))))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  return Object.assign(native, { lane: `127.0.0.1:${server.address().port}`, baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    // One stored reply by its id, as the runtime answers it: a reply it does not have is not found.
    client: { session: { status: async () => ({ data: native.status }), message: async (input) => {
      const found = (native.replies.get(input.path.id) ?? []).find((message) => message.info.id === input.path.messageID)
      return found ? { data: found } : { error: { name: "NotFoundError" }, response: { status: 404 } }
    } } } })
}

// A stored assistant reply its runtime never finished writing: it has a creation time and no completion.
function unfinished(sessionID, identity) {
  return { info: { id: identity.assistantID, role: "assistant", sessionID, parentID: identity.userID, time: { created: Date.now() } } }
}

// A NurelCode process killed during its model request: it took its lane and sent the request
// (dispatch records the native identity), then is killed before anything settles it.
async function killedOwner(t, directory, request, identity) {
  const code = `
    const { createTeamScheduler } = await import(${JSON.stringify(moduleURL)});
    const scheduler = await createTeamScheduler({ workspace: process.argv[1], configuredLanes: JSON.parse(process.argv[2]) });
    const ticket = await scheduler.acquire(JSON.parse(process.argv[3]));
    await scheduler.dispatch(ticket, JSON.parse(process.argv[4]));
    process.stdout.write(JSON.stringify(ticket) + "\\n");
    setInterval(() => {}, 60000);
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, directory, JSON.stringify([main]),
    JSON.stringify({ actor: request.actor, modelReference: request.modelReference }), JSON.stringify(identity)], { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") })
  const closed = new Promise((resolve) => child.once("close", resolve))
  const output = []
  const errors = []
  child.stderr.on("data", (chunk) => errors.push(chunk))
  await new Promise((resolve, reject) => {
    child.once("error", reject)
    void closed.then(() => reject(new Error(`The owner ended before it sent its request: ${Buffer.concat(errors)}`)))
    child.stdout.on("data", (chunk) => {
      output.push(chunk)
      if (Buffer.concat(output).includes("\n")) resolve()
    })
  })
  child.kill("SIGKILL")
  await closed
  return JSON.parse(Buffer.concat(output).toString())
}

async function until(check) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    if (await check()) return
    await setTimeout(5)
  }
  assert.fail("Fixture handshake did not complete within its deadline")
}

test("placement ignores only expired queued tickets and never rewrites lane records", async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const held = await scheduler.acquire(await worker("holder"))
  await scheduler.dispatch(held)
  const request = await worker("expired-queue", { timeoutMs: 500 })
  const controller = new AbortController()
  const pending = scheduler.acquire({ ...request, signal: controller.signal })
  const rejected = assert.rejects(pending, /abort/i)
  await until(async () => (await scheduler.inspect(held.lane)).queue.length === 1)
  const queued = (await scheduler.inspect(held.lane)).queue[0]
  controller.abort()
  await rejected
  await scheduler.finish(held, { finishReason: "stop" })
  await setTimeout(Math.max(1, queued.deadlineAt - Date.now() + 5))
  const { laneOccupancy, laneFile, readLane } = await import(moduleURL)
  await store.withStoreLock(async (transaction) => {
    const lane = await readLane(transaction, held.lane)
    await transaction.writeRecord(laneFile(held.lane), { ...lane, queue: [queued] })
  })
  const bytes = await readFile(path.join(store.directory, laneFile(held.lane)))
  const occupied = await laneOccupancy(store, [held.lane, held.lane])
  assert.equal(occupied.size, 1)
  assert.equal(occupied.get(held.lane).sessions.size, 0)
  assert.deepEqual(await readFile(path.join(store.directory, laneFile(held.lane))), bytes)
})

test("placement keeps an unknown lease occupied after its task deadline", async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  // The task's own bound must outlast its admission, dispatch and finish here, however loaded the machine.
  const held = await scheduler.acquire(await worker("unknown-place", { timeoutMs: 1000 }))
  await scheduler.dispatch(held)
  await scheduler.finish(held, { outcome: "transport error" })
  const unknown = (await scheduler.inspect(held.lane)).leases[0]
  await setTimeout(Math.max(1, unknown.deadlineAt - Date.now() + 5))
  const { laneOccupancy } = await import(moduleURL)
  assert.deepEqual([...(await laneOccupancy(store, [held.lane])).get(held.lane).sessions], ["ses_unknown-place"])
  assert.deepEqual((await scheduler.inspect(held.lane)).leases, [unknown])
})

test("physical worker slots serialize aliases and preserve FIFO while other slots overlap", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const a = await worker("a")
  const b = await worker("b", { baseURL: "http://fixture.invalid:8090/proxy/v1" })
  const c = await worker("c")
  const other = await worker("other", { slot: 2 })
  const first = await scheduler.acquire(a)
  await scheduler.dispatch(first)
  const order = []
  const second = scheduler.acquire(b).then((ticket) => { order.push("b"); return ticket })
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  const third = scheduler.acquire(c).then((ticket) => { order.push("c"); return ticket })
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 2)
  const parallel = await scheduler.acquire(other)
  assert.notEqual(parallel.lane, first.lane)
  assert.deepEqual(order, [])
  await scheduler.finish(first, { outcome: "completed", finishReason: "tool_calls" })
  const granted = await second
  assert.deepEqual(order, ["b"])
  await scheduler.finish(granted, { outcome: "not-dispatched" })
  const last = await third
  assert.deepEqual(order, ["b", "c"])
  await scheduler.finish(last, { outcome: "not-dispatched" })
  await scheduler.finish(parallel, { outcome: "not-dispatched" })
})

test("a queued request wakes when its lane frees, without polling the store lock fast", { timeout: 10000 }, async (t) => {
  // A long pause: only the in-process wake can grant the waiter quickly. However long pollMs, a
  // waiter's pause is at most 1 s (src/team-transport.js), so the bound sits at half of that.
  const { scheduler, worker } = await fixture(t, { pollMs: 5000 })
  const first = await scheduler.acquire(await worker("a"))
  await scheduler.dispatch(first)
  const waiting = scheduler.acquire(await worker("b"))
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  const freed = Date.now()
  await scheduler.finish(first, { outcome: "completed", finishReason: "stop" })
  const granted = await waiting
  assert.ok(Date.now() - freed < 500, `the waiter was woken by the lane change, not its 1 s pause: ${Date.now() - freed} ms`)
  await scheduler.finish(granted, { outcome: "not-dispatched" })
})

test("worker identity, frozen model reference and main slot cannot be supplied by caller arguments", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, directory } = await fixture(t)
  const a = await worker("a")
  await assert.rejects(scheduler.acquire({ ...a, modelReference: "lan/main" }), /model|reference/i)
  await assert.rejects(scheduler.acquire({ ...a, actor: { ...a.actor, directory, role: "coordinator" } }), /identity|directory/i)
  const mainWorker = await worker("main-collision", { slot: 0, baseURL: "http://fixture.invalid:8090/proxy/v1" })
  await assert.rejects(scheduler.acquire(mainWorker), /main|coordinator/i)
})

test("the native coordinator can switch configured models while workers keep frozen lanes and budgets", { timeout: 10000 }, async (t) => {
  const cloud = { coordinator: true, reference: "cloud/alternate", provider: { baseURL: "https://cloud.invalid/api/v1" }, model: { id: "vendor/cloud" } }
  const alias = { ...main, main: false, coordinator: true, reference: "lan/alternate", model: { slot: 0, id: "alternate-model" } }
  const { scheduler, directory, worker, store } = await fixture(t, { configuredLanes: [main, cloud, alias] })
  const coding = await worker("a")
  const frozen = (await store.task(coding.taskID)).snapshot
  const working = await scheduler.acquire(coding)
  await scheduler.dispatch(working)
  const request = (reference) => ({ actor: { sessionID: "ses_main", directory }, modelReference: reference,
    native: { userID: "msg_user", assistantID: "msg_assistant" }, signal: t.signal })
  for (const reference of [main.reference, cloud.reference, alias.reference, main.reference]) {
    const ticket = await scheduler.acquire(request(reference))
    assert.equal((await scheduler.inspect(ticket.lane)).leases.find((lease) => lease.token === ticket.token).main, true)
    assert.equal(ticket.lane, reference === cloud.reference ? "cloud.invalid:443" : "fixture.invalid:8090#0")
    await scheduler.dispatch(ticket, request(reference).native)
    await scheduler.finish(ticket, { finishReason: "stop" })
  }
  assert.deepEqual((await store.task(coding.taskID)).snapshot, frozen)
  assert.equal((await store.task(coding.taskID)).counters.modelRequests, 1)
  assert.equal((await scheduler.inspect(working.lane)).leases[0].token, working.token)
  await assert.rejects(scheduler.acquire({ ...coding, modelReference: cloud.reference }), /frozen task/)
  await assert.rejects(scheduler.acquire(await worker("steals-cloud", { slot: null, baseURL: cloud.provider.baseURL })), /coordinator model lane/)
  await assert.rejects(scheduler.acquire({ ...request(cloud.reference), native: undefined }), /native request identity/)
  await assert.rejects(scheduler.acquire(request("cloud/unconfigured")), /neither main.s .* nor a coordinator lane/)
  await scheduler.validateRequest(request(cloud.reference), "https://cloud.invalid/api/v1/chat/completions", { model: "vendor/cloud" })
  await assert.rejects(scheduler.validateRequest(request(cloud.reference), "https://other.invalid/api/v1/chat/completions", { model: "vendor/cloud" }), /destination/)
  await assert.rejects(scheduler.validateRequest(request(cloud.reference), "https://cloud.invalid/api/v1/chat/completions", { model: "wrong" }), /model/)
  await assert.rejects(scheduler.validateRequest(request(cloud.reference), "https://cloud.invalid/api/v1/chat/completions", { model: "vendor/cloud", id_slot: 1 }), /slot/)
  await scheduler.finish(working, { finishReason: "stop" })
})

test("retained frozen workers reserve their lane before an alternate coordinator is admitted", { timeout: 10000 }, async (t) => {
  const { createTeamScheduler, directory, worker } = await fixture(t)
  const coding = await worker("retained", { baseURL: "http://old-worker.invalid:8080/v1" })
  const alternate = { coordinator: true, reference: "old/alternate", provider: { baseURL: "http://old-worker.invalid:8080/v1" }, model: { slot: 1, id: "old-model" } }
  const scheduler = await createTeamScheduler({ workspace: directory, configuredLanes: [main, alternate] })
  await assert.rejects(scheduler.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: alternate.reference,
    native: { userID: "msg_user", assistantID: "msg_assistant" } }), /retained coding task or review holds; main's turns run on lan\/main/)
  // The team plugin gives the coordinator's turn main's lane instead, so none meets that refusal.
  assert.equal(await scheduler.coordinatorModel(alternate.reference), main.reference)
  const unchanged = await scheduler.acquire(coding)
  assert.equal(unchanged.lane, "old-worker.invalid:8080#1")
  await scheduler.finish(unchanged, { outcome: "not-dispatched" })
})

// The user's report: main was switched, the runtime reloaded onto it, and every turn was still
// refused, the scheduler being the one made for the launch's lanes ("switch main back to <the old
// main>"). A turn that asks for a model no lane admits runs on main's lane instead of being refused.
test("a coordinator turn runs on a lane that admits it: main's for a model no lane has, a busy lane or a reload's new main", { timeout: 10000 }, async (t) => {
  const { sharedScheduler } = await import(moduleURL)
  const cloud = { coordinator: true, reference: "cloud/alternate", provider: { baseURL: "https://cloud.invalid/api/v1" }, model: { id: "vendor/cloud" } }
  const free = { coordinator: true, reference: "spare/chat", provider: { baseURL: "http://spare.invalid:8070/v1" }, model: { id: "spare-model", slot: 0 } }
  const { directory, worker, scheduler: launched, createTeamScheduler } = await fixture(t, { configuredLanes: [main, cloud, free] })
  assert.equal(await launched.coordinatorModel(main.reference), main.reference)
  assert.equal(await launched.coordinatorModel(cloud.reference), cloud.reference, "a gateway lane never waits on workers")
  assert.equal(await launched.coordinatorModel(free.reference), free.reference)
  assert.equal(await launched.coordinatorModel("nurel/main"), main.reference, "a model a resumed session kept runs on main's lane")
  // A worker another configuration placed on that lane's slot (another process's, say): the
  // coordinator's turn goes to main's lane rather than being refused.
  const other = await createTeamScheduler({ workspace: directory, configuredLanes: [main], pollMs: 5 })
  const busy = await other.acquire(await worker("busy", { baseURL: free.provider.baseURL, slot: 0 }))
  assert.equal(await launched.coordinatorModel(free.reference), main.reference)
  await other.finish(busy, { outcome: "not-dispatched" })
  assert.equal(await launched.coordinatorModel(free.reference), free.reference)
  // One scheduler per workspace and lanes: the same lanes share it, a reload's lanes get their own.
  const first = await sharedScheduler({ workspace: directory, configuredLanes: [main, cloud], pollMs: 5 })
  assert.equal(await sharedScheduler({ workspace: directory, configuredLanes: [main, cloud], pollMs: 5 }), first)
  const moved = { ...main, main: false, coordinator: true }
  const switched = { reference: "ollama/qwen", provider: { baseURL: "http://ollama.invalid:11434/v1" }, model: { id: "qwen" }, main: true }
  const reloaded = await sharedScheduler({ workspace: directory, configuredLanes: [switched, moved], pollMs: 5 })
  assert.notEqual(reloaded, first)
  assert.equal(await first.coordinatorModel(switched.reference), main.reference, "the launch's scheduler never knew the new main")
  assert.equal(await reloaded.coordinatorModel(switched.reference), switched.reference)
  const request = (reference) => ({ actor: { sessionID: "ses_main", directory }, modelReference: reference, native: { userID: "msg_user", assistantID: "msg_assistant" }, signal: t.signal })
  await assert.rejects(first.acquire(request(switched.reference)), /neither main.s lan\/main nor a coordinator lane/)
  const ticket = await reloaded.acquire(request(switched.reference))
  assert.equal(ticket.lane, "ollama.invalid:11434")
  await reloaded.finish(ticket, { outcome: "not-dispatched" })
})

test("queued cancellation removes only its ticket and never releases another holder", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const a = await worker("a")
  const b = await worker("b")
  const first = await scheduler.acquire(a)
  const controller = new AbortController()
  const pending = scheduler.acquire({ ...b, signal: controller.signal })
  const rejected = assert.rejects(pending, /abort|cancel/i)
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  controller.abort()
  await rejected
  const state = await scheduler.inspect(first.lane)
  assert.equal(state.queue.length, 0)
  assert.equal(state.leases[0].token, first.token)
  await scheduler.finish(first, { outcome: "not-dispatched" })
})

test("ambiguous abort quarantines a dispatched lease; manual reconciliation is explicit and token checked", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const a = await worker("a")
  const b = await worker("b")
  const first = await scheduler.acquire(a)
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "cancelled" })
  assert.equal((await scheduler.inspect(first.lane)).leases[0].state, "unknown")
  const pending = scheduler.acquire(b)
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  await assert.rejects(scheduler.reconcile(first), /manual|evidence|unknown/i)
  await scheduler.reconcile(first, { manual: true, by: "user" })
  const next = await pending
  await scheduler.finish(first, { outcome: "completed", finishReason: "stop" }).catch(() => {})
  assert.equal((await scheduler.inspect(first.lane)).leases[0].token, next.token)
  await scheduler.finish(next, { outcome: "not-dispatched" })
})

test("prefill permits end at generated output, not response headers or a tool wait", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const a = await worker("a", { prefillLimit: 1 })
  const b = await worker("b", { slot: 2, prefillLimit: 1 })
  const first = await scheduler.acquire(a)
  await scheduler.dispatch(first)
  const pending = scheduler.acquire(b)
  await until(async () => (await scheduler.inspect("fixture.invalid:8090#2")).queue.length === 1)
  await scheduler.firstOutput(first)
  const second = await pending
  assert.equal((await scheduler.inspect(first.lane)).leases[0].state, "dispatching")
  await scheduler.finish(first, { outcome: "completed", finishReason: "tool_calls" })
  await scheduler.finish(second, { outcome: "not-dispatched" })
})

test("dispatch counts actual request attempts once; the request bound wraps a turn up and stops only a turn that ignores its wrap-ups", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const a = await worker("a", { requests: 1 })
  const native = (assistantID) => ({ userID: "msg_user", assistantID })
  const first = await scheduler.acquire(a)
  assert.deepEqual(await scheduler.dispatch(first, native("msg_1")), { wrapUp: "requests" }, "the last request of the budget asks the coder to wrap up")
  await scheduler.dispatch(first, native("msg_1"))
  assert.equal((await store.task(a.taskID)).counters.modelRequests, 1)
  await scheduler.finish(first, { outcome: "completed", finishReason: "stop" })
  const second = await scheduler.acquire(a)
  assert.deepEqual(await scheduler.dispatch(second, native("msg_2")), { wrapUp: "requests" }, "past the bound a turn still gets its wrap-up")
  await scheduler.finish(second, { outcome: "completed", finishReason: "stop" })
  const third = await scheduler.acquire(a)
  await assert.rejects(scheduler.dispatch(third, native("msg_3")), /kept calling tools after its turn reached the task's model-request budget/)
  const task = await store.task(a.taskID)
  assert.equal(task.state, "running", "the task stays open; only that turn stops")
  assert.equal(task.counters.modelRequests, 2)
  assert.equal((await scheduler.inspect(first.lane)).leases.length, 0)
})

test("independent process dispatch death remains quarantined until real server evidence", { timeout: 10000 }, async (t) => {
  const evidence = { nativeSettled: true, serverIdle: false }
  const { scheduler, worker, directory } = await fixture(t, { reconciliationEvidence: async () => evidence })
  const a = await worker("a", { reconcile: "slots" })
  const code = `
    const { createTeamScheduler } = await import(${JSON.stringify(moduleURL)});
    const scheduler = await createTeamScheduler({ workspace: process.argv[1], configuredLanes: JSON.parse(process.argv[2]) });
    const ticket = await scheduler.acquire(JSON.parse(process.argv[3]));
    await scheduler.dispatch(ticket);
    process.stdout.write(JSON.stringify(ticket));
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, directory, JSON.stringify([main]), JSON.stringify({ actor: a.actor, modelReference: a.modelReference })], { stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") })
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code) => code === 0 ? resolve() : reject(new Error(Buffer.concat(errors).toString()))) })
  const ticket = JSON.parse(Buffer.concat(output).toString())
  const state = await scheduler.inspect(ticket.lane)
  assert.equal(state.leases[0].state, "unknown")
  await assert.rejects(scheduler.reconcile(ticket), /idle|evidence/i)
  evidence.serverIdle = true
  await scheduler.reconcile(ticket)
  assert.equal((await scheduler.inspect(ticket.lane)).leases.length, 0)
})

test("waiting polls do not rewrite an unchanged durable lane", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const first = await scheduler.acquire(await worker("a"))
  const pending = scheduler.acquire(await worker("b"))
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  const before = await scheduler.inspect(first.lane)
  await setTimeout(80)
  assert.equal((await scheduler.inspect(first.lane)).revision, before.revision)
  await scheduler.finish(first, { outcome: "not-dispatched" })
  await scheduler.finish(await pending, { outcome: "not-dispatched" })
})

test("a reconciliation callback error string cannot release an unknown slot", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => "server unavailable" })
  const ticket = await scheduler.acquire(await worker("a", { reconcile: "slots" }))
  await scheduler.dispatch(ticket)
  await scheduler.finish(ticket, { outcome: "cancelled" })
  await assert.rejects(scheduler.reconcile(ticket), /evidence|idle/i)
  assert.equal((await scheduler.inspect(ticket.lane)).leases[0].state, "unknown")
})

test("corrupt neighboring lane state fails a prefill admission closed", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const first = await scheduler.acquire(await worker("a", { prefillLimit: 1 }))
  await store.withStoreLock(async (tx) => {
    const [name] = await store.records("lanes").list()
    const record = await tx.readRecord(`lanes/${name}`)
    delete record.physical
    await tx.writeRecord(`lanes/${name}`, record)
  })
  await assert.rejects(scheduler.acquire(await worker("b", { slot: 2, prefillLimit: 1 })), /invalid|corrupt|lane/i)
  await assert.rejects(scheduler.inspect(first.lane), /invalid|corrupt|lane/i)
})

test("non-slot destinations honor shared capacity and deny a duplicate active actor", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const settings = { slot: null, baseURL: "http://ollama.invalid:11434/v1", concurrency: 2 }
  const a = await worker("a", settings)
  const first = await scheduler.acquire(a)
  await assert.rejects(scheduler.acquire(a), /already|active/i)
  const second = await scheduler.acquire(await worker("b", settings))
  const pending = scheduler.acquire(await worker("c", settings))
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  assert.equal((await scheduler.inspect(first.lane)).leases.length, 2)
  await scheduler.finish(first, { outcome: "not-dispatched" })
  const third = await pending
  await scheduler.finish(second, { outcome: "not-dispatched" })
  await scheduler.finish(third, { outcome: "not-dispatched" })
})

test("a lane held only by an exited owner under an old manual policy comes to trust disconnects even when its capacity is lowered", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const { laneFile, readLane } = await import(moduleURL)
  const baseURL = "http://sglang.invalid:8001/v1"
  const exited = spawn(process.execPath, ["-e", ""])
  await new Promise((resolve) => exited.on("exit", resolve))
  // The old process ran with concurrency 6 and manual reconcile; it died mid-request.
  const old = await scheduler.acquire(await worker("a", { slot: null, baseURL, concurrency: 6 }))
  await scheduler.dispatch(old)
  await store.withStoreLock(async (transaction) => {
    const lane = await readLane(transaction, old.lane)
    await transaction.writeRecord(laneFile(old.lane), { ...lane, leases: lane.leases.map((entry) => ({ ...entry, pid: exited.pid })) })
  })
  // The registry now says 2 at once and trust-disconnect: one part lowered, one raised.
  const fresh = await scheduler.acquire(await worker("b", { slot: null, baseURL, concurrency: 2, reconcile: "trust-disconnect" }))
  const busy = await scheduler.inspect(old.lane)
  assert.equal(busy.reconcile, "trust-disconnect", "the raised trust applies at once")
  assert.deepEqual(busy.leases.map((entry) => entry.token), [fresh.token], "the exited owner's place is freed under it")
  assert.equal(busy.capacity, 6, "the lowering waits for an idle lane")
  await scheduler.finish(fresh, { outcome: "not-dispatched" })
  const idle = await scheduler.acquire(await worker("c", { slot: null, baseURL, concurrency: 2, reconcile: "trust-disconnect" }))
  assert.equal((await scheduler.inspect(old.lane)).capacity, 2, "then the lower capacity applies")
  await scheduler.finish(idle, { outcome: "not-dispatched" })
})

test("a raised server concurrency applies even while an unknown request holds the lane; a lower one runs under it until the lane is idle", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const baseURL = "http://sglang.invalid:8002/v1"
  const held = await scheduler.acquire(await worker("a", { slot: null, baseURL, concurrency: 2 }))
  await scheduler.dispatch(held)
  await scheduler.finish(held, { outcome: "aborted" })
  assert.equal((await scheduler.inspect(held.lane)).leases[0].state, "unknown")
  const raised = await scheduler.acquire(await worker("b", { slot: null, baseURL, concurrency: 6 }))
  assert.equal((await scheduler.inspect(held.lane)).capacity, 6, "the registry's higher concurrency took effect")
  const lower = await scheduler.acquire(await worker("c", { slot: null, baseURL, concurrency: 4 }))
  assert.equal((await scheduler.inspect(held.lane)).capacity, 6, "a request frozen with less runs under the lane's current concurrency")
  await scheduler.finish(raised, { outcome: "not-dispatched" })
  await scheduler.finish(lower, { outcome: "not-dispatched" })
  await scheduler.reconcile(held, { manual: true, by: "user" })
  const idle = await scheduler.acquire(await worker("d", { slot: null, baseURL, concurrency: 4 }))
  assert.equal((await scheduler.inspect(held.lane)).capacity, 4, "a lowering applies once the lane is idle")
  await scheduler.finish(idle, { outcome: "not-dispatched" })
})

test("a request queued before the server's concurrency was raised keeps its place under the higher capacity", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const settings = { slot: null, baseURL: "http://sglang.invalid:8002/v1", concurrency: 2 }
  const first = await scheduler.acquire(await worker("a", settings))
  const second = await scheduler.acquire(await worker("b", settings))
  const queued = scheduler.acquire(await worker("c", settings))
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  const raised = await scheduler.acquire(await worker("d", { ...settings, concurrency: 6 }))
  const third = await queued
  const lane = await scheduler.inspect(first.lane)
  assert.equal(lane.capacity, 6, "the older request never rewrites the lane lower")
  assert.ok(lane.leases.some((entry) => entry.token === third.token), "the older request was granted, not dropped")
  const lower = await scheduler.acquire(await worker("e", { ...settings, concurrency: 4 }))
  assert.equal((await scheduler.inspect(first.lane)).capacity, 6, "a new request frozen with less runs under the lane's capacity, never lowering it while it is busy")
  await Promise.all([first, second, raised, third, lower].map((ticket) => scheduler.finish(ticket, { outcome: "not-dispatched" })))
})

test("trusting disconnects applies to a busy lane at once, a request frozen before still runs, and prefill changes still wait", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const settings = { slot: null, baseURL: "http://radiance.invalid:8082/v1", concurrency: 6 }
  const old = await scheduler.acquire(await worker("a", settings))
  const trusted = await scheduler.acquire(await worker("b", { ...settings, reconcile: "trust-disconnect" }))
  assert.equal((await scheduler.inspect(old.lane)).reconcile, "trust-disconnect", "the operator's new assumption applies to the busy lane")
  const frozen = await scheduler.acquire(await worker("c", settings))
  assert.equal((await scheduler.inspect(old.lane)).reconcile, "trust-disconnect", "an older task's next request never rewrites it back")
  await assert.rejects(scheduler.acquire(await worker("d", { ...settings, prefillLimit: 1 })), /Lane policy differs while generations are active/)
  await Promise.all([old, trusted, frozen].map((ticket) => scheduler.finish(ticket, { outcome: "not-dispatched" })))
})

test("on a trust-disconnect lane any ended connection frees the place, however it ended; a manual lane keeps it unknown", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  for (const [name, result] of [["a", { outcome: "transport error" }], ["b", { outcome: "cancelled" }], ["c", { outcome: "EOF without valid provider completion" }], ["d", { outcome: "cancelled", transportCancelled: true }]]) {
    const ticket = await scheduler.acquire(await worker(name, { reconcile: "trust-disconnect" }))
    await scheduler.dispatch(ticket)
    await scheduler.finish(ticket, result)
    const state = await scheduler.inspect(ticket.lane)
    assert.equal(state.leases.length, 0, `${result.outcome} frees the place`)
    assert.match(state.completed.at(-1).outcome, new RegExp(`assumed stop after the connection ended \\(${result.outcome}\\)`))
  }
  const manual = await scheduler.acquire(await worker("e", { slot: 2 }))
  await scheduler.dispatch(manual)
  await scheduler.finish(manual, { outcome: "transport error" })
  assert.equal((await scheduler.inspect(manual.lane)).leases[0].state, "unknown", "a manual lane waits for a person or evidence")
})

test("pinned workers cannot share a physical server with an unpinned main request", { timeout: 10000 }, async (t) => {
  const unpinned = { ...main, model: {} }
  const { scheduler, worker } = await fixture(t, { configuredLanes: [unpinned] })
  await assert.rejects(scheduler.acquire(await worker("a")), /pin|main|coordinator/i)
})

test("durable acquire/dispatch/finish overhead is measured without provider or model time", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("overhead")
  const samples = []
  for (let iteration = 0; iteration < 32; iteration++) {
    const started = performance.now()
    const ticket = await scheduler.acquire(request)
    await scheduler.dispatch(ticket)
    await scheduler.finish(ticket, { outcome: "completed", finishReason: "stop" })
    samples.push(performance.now() - started)
  }
  samples.sort((a, b) => a - b)
  t.diagnostic(`32 private local filesystem requests: median ${samples[16].toFixed(2)} ms; p95 ${samples[30].toFixed(2)} ms. Includes durable task/lane records and metadata locks; excludes provider/model execution.`)
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0)
})

function wire(request, body = {}) {
  return { method: "POST", signal: request.signal, headers: { "content-type": "application/json", "x-nurel-team-session": request.actor.sessionID, "x-nurel-team-model": request.modelReference },
    body: JSON.stringify({ model: "fixture-model", id_slot: 1, stream: true, messages: [{ role: "user", content: "go" }], ...body }) }
}

function events(chunks, options = {}) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    pull(output) {
      if (!chunks.length) return output.close()
      output.enqueue(encoder.encode(chunks.shift()))
    },
    cancel: options.cancel,
  }, { highWaterMark: 0 }), { status: options.status ?? 200, headers: { "content-type": options.type ?? "text/event-stream", "x-fixture": "preserved" } })
}

test("a provider request's own time bound is released once the transport has read its answer, so a finished request holds nothing", async (t) => {
  const { sendTimeouts } = await import("../src/engine/index.js")
  const { scheduler, worker } = await fixture(t)
  const request = await worker("released-bound")
  const { teamFetch } = await import(moduleURL)
  const sent = []
  // The bound a provider's timeout option gives each request, from its send (src/engine sendTimeouts).
  const transport = teamFetch(sendTimeouts({ timeout: 300 })(async (_, init) => {
    sent.push(init.signal)
    return events(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'])
  }), scheduler, { directory: request.actor.directory })
  t.after(() => transport.dispose())
  assert.match(await (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).text(), /"content":"ok"/)
  await setTimeout(450)
  assert.deepEqual(sent.map((signal) => signal.aborted), [false], "the read answer released its bound before it could fire")
})

test("a provider that stalls after its finish reason, before its usage frame, [DONE] or end, still ends at its request bound, with the lane already settled", { timeout: 20000 }, async (t) => {
  const { sendTimeouts } = await import("../src/engine/index.js")
  const { teamFetch } = await import(moduleURL)
  // A real server that sends its answer's first event and then nothing more, never ending the body.
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(request.url === "/finish" ? 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' : 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  for (const route of ["/finish", "/content"]) {
    const { scheduler, worker } = await fixture(t)
    const request = await worker(`tail${route.slice(1)}`)
    // The request's bound outlasts the lane's settling at the finish reason, so the body is seen still being read.
    const transport = teamFetch(sendTimeouts({ timeout: 1000 })((_, init) => fetch(`http://127.0.0.1:${server.address().port}${route}`, init)), scheduler, { directory: request.actor.directory })
    t.after(() => transport.dispose())
    const started = Date.now()
    const reading = transport("http://fixture.invalid:8090/v1/chat/completions", wire(request)).then((response) => response.text())
      .then(() => ({ answered: true }), (error) => ({ error }))
    const finished = async () => (await scheduler.inspect("fixture.invalid:8090#1")).completed.map((entry) => entry.outcome)
    if (route === "/finish") {
      // The lane settles at the finish reason, while the body is still being read.
      await until(async () => (await finished()).includes("provider finish: stop"))
      assert.equal(await Promise.race([reading.then(() => "ended"), setTimeout(0, "reading")]), "reading")
    }
    // The race's order is the check: the request's 1 s bound ends it, long before a stalled body would.
    const read = await Promise.race([reading, setTimeout(6000, { pending: true })])
    assert.equal(read.error?.name, "TimeoutError", `${route}: ${JSON.stringify(read)} after ${Date.now() - started} ms`)
    if (route === "/finish") assert.deepEqual(await finished(), ["provider finish: stop"], "the timeout added no second outcome")
  }
})

test("raw provider stream scheduling preserves fragmented bytes, headers and private metadata", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("stream")
  const { teamFetch } = await import(moduleURL)
  const text = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"考える"}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
  const encoded = new TextEncoder().encode(text)
  const chunks = Array.from(encoded, (byte) => Uint8Array.of(byte))
  const transport = async (_url, init) => {
    assert.equal(new Headers(init.headers).get("x-nurel-team-session"), null)
    assert.equal(new Headers(init.headers).get("x-nurel-team-model"), null)
    assert.equal(init.body, wire(request).body)
    assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases[0].state, "dispatching")
    assert.deepEqual(activity.map((entry) => entry.kind), ["waiting", "sent"], "a request waits for its lane until it is sent")
    return new Response(new ReadableStream({ pull(output) { chunks.length ? output.enqueue(chunks.shift()) : output.close() } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream", "x-fixture": "preserved" } })
  }
  // What the coder's supervision sees of the request (src/team-watch.js): its wait, and each piece of output.
  const activity = []
  const response = await teamFetch(transport, scheduler, { directory: request.actor.directory, activity: (kind, id) => activity.push({ kind, id }) })("http://fixture.invalid:8090/v1/chat/completions", wire(request))
  assert.equal(response.headers.get("x-fixture"), "preserved")
  assert.equal(await response.text(), text)
  assert.deepEqual(activity.slice(0, 3).map((entry) => entry.kind), ["waiting", "sent", "dropped"])
  assert.equal(new Set(activity.slice(0, 3).map((entry) => entry.id)).size, 1, "one id names the request's wait")
  assert.equal(activity.filter((entry) => entry.kind === "output").length, encoded.length)
  const state = await scheduler.inspect("fixture.invalid:8090#1")
  assert.equal(state.leases.length, 0)
  assert.match(state.completed[0].outcome, /tool_calls/)
})

test("native request evidence is persisted with the dispatched lease and private user identity is stripped", async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("native-identity")
  const { teamFetch } = await import(moduleURL)
  const init = wire(request)
  init.headers["x-nurel-team-user"] = "msg_bound_user"
  const calls = []
  const transport = teamFetch(async (_, dispatched) => {
    assert.equal(new Headers(dispatched.headers).get("x-nurel-team-user"), null)
    const lease = (await scheduler.inspect("fixture.invalid:8090#1")).leases[0]
    assert.equal(lease.nativeUserID, "msg_bound_user")
    assert.equal(lease.nativeAssistantID, "msg_current_assistant")
    return events(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'])
  }, scheduler, { directory: request.actor.directory, requireNativeIdentity: true, nativeRequest: async (received) => {
    calls.push(received)
    return { userID: received.messageID, assistantID: "msg_current_assistant" }
  } })
  await (await transport("http://fixture.invalid:8090/v1/chat/completions", init)).text()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].messageID, "msg_bound_user")
  assert.equal(calls[0].actor.directory, request.actor.directory)
})

test("required native evidence fails closed before acquiring or dispatching a generation", async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const request = await worker("missing-native")
  const { teamFetch } = await import(moduleURL)
  let sent = 0
  const transport = async () => { sent++; return Response.json({}) }
  const init = wire(request)
  await assert.rejects(teamFetch(transport, scheduler, { directory: request.actor.directory, requireNativeIdentity: true })("http://fixture.invalid:8090/v1/chat/completions", init), /native|user|identity/i)
  init.headers["x-nurel-team-user"] = "msg_bound_user"
  await assert.rejects(teamFetch(transport, scheduler, { directory: request.actor.directory, requireNativeIdentity: true, nativeRequest: async () => ({ userID: "msg_other", assistantID: "msg_assistant" }) })("http://fixture.invalid:8090/v1/chat/completions", init), /native|user|identity/i)
  assert.equal(sent, 0)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0)
})

test("policy-free, compaction and OpenRouter/Ollama-compatible streams all retain request accounting", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const request = await worker("routes")
  const { teamFetch } = await import(moduleURL)
  const { generationFetch } = await import("../src/generation-runtime.js")
  const transport = teamFetch(async () => events(['data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","text":"check"}]}}]}\n\n', 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n']), scheduler, { directory: request.actor.directory })
  const generated = generationFetch(transport, {})
  for (const agent of ["writer", "compaction", "foreground-review", "legacy-background"]) {
    const init = wire(request)
    init.headers["x-nurel-agent"] = agent
    init.headers["x-session-affinity"] = request.actor.sessionID
    assert.match(await (await generated("http://fixture.invalid:8090/v1/chat/completions", init)).text(), /done/)
  }
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 4)
})

test("generation discovery bypasses leases, but missing identity or frozen wire mismatch cannot bypass them", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const request = await worker("wire")
  const { teamFetch } = await import(moduleURL)
  const sent = []
  const transport = teamFetch(async (url) => { sent.push(url); return Response.json({ data: [] }) }, scheduler, { directory: request.actor.directory })
  await transport("http://fixture.invalid:8090/v1/models")
  const missing = wire(request)
  delete missing.headers["x-nurel-team-session"]
  await assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", missing), /identity|session/i)
  for (const [url, body] of [["http://fixture.invalid:8090/v1/responses", {}], ["http://other.invalid:8090/v1/chat/completions", {}], ["http://fixture.invalid:8090/v1/chat/completions", { model: "other" }], ["http://fixture.invalid:8090/v1/chat/completions", { id_slot: 0 }]])
    await assert.rejects(transport(url, wire(request, body)), /unsupported|destination|model|slot/i)
  assert.equal(sent.length, 1)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
})

test("DONE without a valid finish, malformed JSON and oversized events remain quarantined", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const { teamFetch } = await import(moduleURL)
  for (const [name, text] of [["done", "data: [DONE]\n\n"], ["malformed", "data: {bad}\n\n"], ["oversized", `data: ${" ".repeat(65537)}{"choices":[{"finish_reason":"stop"}]}\n\n`]]) {
    const request = await worker(name)
    const transport = teamFetch(async () => events([text]), scheduler, { directory: request.actor.directory })
    assert.equal(await (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).text(), text)
    const lane = await scheduler.inspect("fixture.invalid:8090#1")
    assert.equal(lane.leases[0].state, "unknown")
    await scheduler.reconcile({ lane: lane.key, token: lane.leases[0].token }, { manual: true, by: "user" })
  }
})

test("consumer cancellation reaches the actual reader and quarantines unfinished work", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("cancel-stream")
  const { teamFetch } = await import(moduleURL)
  const cancellations = []
  const transport = teamFetch(async () => events(["data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n"], { cancel(reason) { cancellations.push(reason) } }), scheduler, { directory: request.actor.directory })
  const response = await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))
  const reader = response.body.getReader()
  await reader.read()
  await reader.cancel("user stop")
  assert.deepEqual(cancellations, ["user stop"])
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases[0].state, "unknown")
})

test("a valid server finish releases before a later consumer cancellation", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("finished-stream")
  const { teamFetch } = await import(moduleURL)
  const transport = teamFetch(async () => events(['data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n', 'data: [DONE]\n\n']), scheduler, { directory: request.actor.directory })
  const response = await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))
  const reader = response.body.getReader()
  await reader.read()
  // The finish is recorded in the background once its chunk went on; the consumer cancels after.
  for (let n = 0; n < 200 && (await scheduler.inspect("fixture.invalid:8090#1")).leases.length; n++) await setTimeout(5)
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0)
  await reader.cancel()
  assert.match((await scheduler.inspect("fixture.invalid:8090#1")).completed[0].outcome, /length/)
})

test("JSON completions release only with a valid finish and explicit pre-generation rejection policy", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("json")
  const { teamFetch } = await import(moduleURL)
  const completed = teamFetch(async () => Response.json({ choices: [{ message: { content: "answer" }, finish_reason: "stop" }] }), scheduler, { directory: request.actor.directory })
  assert.equal((await (await completed("http://fixture.invalid:8090/v1/chat/completions", wire(request, { stream: false }))).json()).choices[0].message.content, "answer")
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0)
  const rejected = teamFetch(async () => Response.json({ error: { code: "invalid_model" } }, { status: 400 }), scheduler, { directory: request.actor.directory,
    isPreGenerationRejection: ({ response, body }) => response.status === 400 && body?.error?.code === "invalid_model" })
  // Error bodies are consumed by the native SDK before its retry decision.
  const errorResponse = await rejected("http://fixture.invalid:8090/v1/chat/completions", wire(request))
  assert.equal(errorResponse.status, 400)
  await errorResponse.json()
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0)
})

test("headers and role-only chunks hold prefill; OpenRouter reasoning text opens it", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("prefill-stream", { prefillLimit: 1 })
  const other = await worker("waiting-prefill", { slot: 2, prefillLimit: 1 })
  const { teamFetch } = await import(moduleURL)
  const transport = teamFetch(async () => events(['data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n', 'data: {"choices":[{"delta":{"reasoning_details":[{"text":"check"}]}}]}\n\n', 'data: {"choices":[{"finish_reason":"stop"}]}\n\n']), scheduler, { directory: request.actor.directory })
  const response = await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))
  const pending = scheduler.acquire(other)
  await until(async () => (await scheduler.inspect("fixture.invalid:8090#2")).queue.length === 1)
  const reader = response.body.getReader()
  await reader.read()
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases[0].prefillDone, false)
  await reader.read()
  const next = await pending
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases[0].prefillDone, true)
  await reader.read()
  await reader.cancel()
  await scheduler.finish(next, { outcome: "not-dispatched" })
})

test("caller abort after headers cancels an unread response instead of leaking a dispatch claim", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("unread-abort")
  const { teamFetch } = await import(moduleURL)
  const controller = new AbortController()
  const cancelled = []
  const transport = teamFetch(async () => events([], { cancel(reason) { cancelled.push(reason) } }), scheduler, { directory: request.actor.directory })
  const response = await transport("http://fixture.invalid:8090/v1/chat/completions", { ...wire(request), signal: controller.signal })
  controller.abort(new Error("user abort"))
  await until(async () => (await scheduler.inspect("fixture.invalid:8090#1")).leases[0].state === "unknown")
  assert.equal(cancelled.length, 1)
  await assert.rejects(response.text(), /abort/i)
})

test("transport errors retain unknown work; unsupported unmarked POST cannot skip scheduling", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("transport-error")
  const { teamFetch } = await import(moduleURL)
  const transport = teamFetch(async () => { throw new Error("socket disconnected") }, scheduler, { directory: request.actor.directory })
  await assert.rejects(transport("http://fixture.invalid:8090/v1/responses", { method: "POST", body: "{}" }), /unsupported/i)
  await assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", wire(request)), /socket disconnected/)
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases[0].state, "unknown")
})

test("a connection the runtime's fetch could not open sent nothing, even on a manual lane", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("refused-connection")
  const { teamFetch } = await import(moduleURL)
  // The runtime's fetch (Bun) for a refused connection or a failed name lookup.
  const transport = teamFetch(async () => { throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" }) },
    scheduler, { directory: request.actor.directory })
  await assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", wire(request)), /Unable to connect/)
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.deepEqual(lane.leases, [], "nothing was sent, so nothing is quarantined")
  assert.match(lane.completed.at(-1).outcome, /pre-generation/)
})

test("a request refused at dispatch reports its own reason and leaves no lease behind", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("refused-at-dispatch", { requests: 1 })
  const { teamFetch } = await import(moduleURL)
  const sent = []
  const transport = teamFetch(async (_url, init) => { sent.push(JSON.parse(init.body).messages); return events(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n']) }, scheduler, { directory: request.actor.directory })
  // The last request of the budget and one more past it carry wrap-ups; a third is refused.
  for (let index = 0; index < 2; index++) await (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).text()
  assert.deepEqual(sent[0].map((message) => message.role), ["user"], "a trailing user message takes the wrap-up into its own text")
  assert.match(sent[0][0].content, /^go\n\n\[NurelCode\] You reached your task's model-request budget\. Do not call any tool now\./)
  await assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", wire(request)), /kept calling tools after its turn reached the task's model-request budget/)
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.deepEqual([lane.leases.length, lane.queue.length], [0, 0])
  assert.equal(sent.length, 2, "a refused request never reaches the provider")
  assert.match(lane.completed.at(-1).outcome, /refused/)
})

test("a request stopped after its permit but before it was sent frees its lane, even on a manual lane", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const request = await worker("stopped-before-send")
  const { teamFetch } = await import(moduleURL)
  const controller = new AbortController()
  // The caller gives up between the charged dispatch and the provider call.
  const stopping = { ...scheduler, dispatch: async (...args) => { await scheduler.dispatch(...args); controller.abort(new Error("user abort")) } }
  const transport = teamFetch(async () => assert.fail("A stopped request must never reach the provider"), stopping, { directory: request.actor.directory })
  await assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", { ...wire(request), signal: controller.signal }), /user abort/)
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.equal(lane.reconcile, "manual")
  assert.deepEqual(lane.leases, [], "nothing was sent, so nothing is quarantined")
  assert.match(lane.completed.at(-1).outcome, /pre-generation/)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 1, "the charged attempt stays charged")
})

test("workers on main's unpinned server leave main the two of six openings it reserves, and main still never waits", { timeout: 10000 }, async (t) => {
  const card = { reference: "card/main", provider: { baseURL: "http://card.invalid:8001/v1" }, model: { id: "fixture-model" },
    policy: { concurrency: 6, prefillLimit: 0, reconcile: "trust-disconnect" }, main: true, reserve: 2 }
  const { scheduler, directory, worker } = await fixture(t, { configuredLanes: [card] })
  const overflow = (name) => worker(name, { slot: null, baseURL: card.provider.baseURL, concurrency: 6, reconcile: "trust-disconnect" })
  const granted = []
  for (const name of ["w1", "w2", "w3", "w4"]) granted.push(await scheduler.acquire(await overflow(name)))
  const fifth = scheduler.acquire(await overflow("w5"))
  await until(async () => (await scheduler.inspect("card.invalid:8001")).queue.length === 1)
  const request = { actor: { sessionID: "ses_main", directory }, modelReference: card.reference, signal: t.signal }
  const mainTicket = await scheduler.acquire(request)
  assert.equal((await scheduler.inspect("card.invalid:8001")).leases.length, 5, "main is granted beside four workers")
  await scheduler.finish(granted[0], { outcome: "not-dispatched" })
  const late = await fifth
  assert.equal((await scheduler.inspect("card.invalid:8001")).leases.filter((lease) => !lease.main).length, 4, "a freed worker opening goes to the queue, never main's two")
  assert.equal((await scheduler.inspect("card.invalid:8001")).mainReserve, 2, "the lane records the reserve, so processes whose main runs elsewhere keep it too")
  await Promise.all([mainTicket, late, ...granted.slice(1)].map((ticket) => scheduler.finish(ticket, { outcome: "not-dispatched" })))
})

test("without a reserve, workers sharing main's single server keep every opening", { timeout: 10000 }, async (t) => {
  const card = { reference: "card/main", provider: { baseURL: "http://card.invalid:8001/v1" }, model: { id: "fixture-model" },
    policy: { concurrency: 4, prefillLimit: 0, reconcile: "trust-disconnect" }, main: true }
  const { scheduler, worker } = await fixture(t, { configuredLanes: [card] })
  const granted = []
  for (const name of ["s1", "s2", "s3", "s4"]) granted.push(await scheduler.acquire(await worker(name, { slot: null, baseURL: card.provider.baseURL, concurrency: 4, reconcile: "trust-disconnect" })))
  const lane = await scheduler.inspect("card.invalid:8001")
  assert.deepEqual([lane.leases.length, lane.mainReserve], [4, undefined])
  await Promise.all(granted.map((ticket) => scheduler.finish(ticket, { outcome: "not-dispatched" })))
})

test("pinned main never waits or quarantines and its slot stays unavailable to workers", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, worker } = await fixture(t)
  const request = { actor: { sessionID: "ses_main", directory }, modelReference: "lan/main", signal: t.signal }
  const first = await scheduler.acquire(request)
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "cancelled" })
  assert.equal((await scheduler.inspect("fixture.invalid:8090#0")).leases.length, 0)
  const next = await scheduler.acquire(request)
  await scheduler.dispatch(next)
  await scheduler.finish(next, { outcome: "completed", finishReason: "stop" })
  await assert.rejects(scheduler.acquire(await worker("forbidden-main", { slot: 0 })), /main|coordinator/i)
})

test("shared non-slot main abort holds worker occupancy while the next main proceeds", { timeout: 10000 }, async (t) => {
  const shared = { reference: "ollama/main", provider: { baseURL: "http://ollama.invalid:11434/v1" }, model: { id: "fixture-model" }, policy: { concurrency: 1, prefillLimit: 0, reconcile: "manual" }, main: true }
  const { scheduler, directory, worker } = await fixture(t, { configuredLanes: [shared] })
  const request = { actor: { sessionID: "ses_main", directory }, modelReference: shared.reference, signal: t.signal }
  const first = await scheduler.acquire(request)
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "cancelled" })
  const pending = scheduler.acquire(await worker("shared-worker", { slot: null, baseURL: shared.provider.baseURL }))
  await until(async () => (await scheduler.inspect("ollama.invalid:11434")).queue.length === 1)
  const next = await scheduler.acquire(request)
  await scheduler.dispatch(next)
  await scheduler.finish(next, { outcome: "completed", finishReason: "stop" })
  const state = await scheduler.inspect("ollama.invalid:11434")
  assert.equal(state.leases.length, 1)
  assert.equal(state.leases[0].token, first.token)
  assert.equal(state.leases[0].state, "unknown")
  assert.equal(state.queue.length, 1)
  await scheduler.reconcile(first, { manual: true, by: "user" })
  await scheduler.finish(await pending, { outcome: "not-dispatched" })
})

test("main arriving during worker prefill proceeds immediately and later workers yield to it", { timeout: 10000 }, async (t) => {
  const configured = { ...main, policy: { concurrency: 1, prefillLimit: 1, reconcile: "manual" } }
  const { scheduler, directory, worker } = await fixture(t, { configuredLanes: [configured] })
  const first = await scheduler.acquire(await worker("first-prefill", { prefillLimit: 1 }))
  await scheduler.dispatch(first)
  const request = { actor: { sessionID: "ses_main", directory }, modelReference: "lan/main", signal: t.signal }
  const coordinator = await scheduler.acquire(request)
  await scheduler.dispatch(coordinator)
  const pending = scheduler.acquire(await worker("next-prefill", { slot: 2, prefillLimit: 1 }))
  await until(async () => (await scheduler.inspect("fixture.invalid:8090#2")).queue.length === 1)
  await scheduler.firstOutput(first)
  assert.equal((await scheduler.inspect("fixture.invalid:8090#2")).leases.length, 0)
  await scheduler.firstOutput(coordinator)
  await scheduler.finish(await pending, { outcome: "not-dispatched" })
  await scheduler.finish(first, { outcome: "completed", finishReason: "stop" })
  await scheduler.finish(coordinator, { outcome: "completed", finishReason: "stop" })
})

test("queued waiters back off without starving concurrent task metadata", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const request = await worker("held-long")
  const held = await scheduler.acquire(request)
  const controller = new AbortController()
  const pending = []
  try {
    for (const name of ["wait-a", "wait-b", "wait-c"]) {
      const queued = scheduler.acquire({ ...await worker(name), signal: AbortSignal.any([controller.signal, t.signal]) }).then(async (ticket) => {
        await scheduler.finish(ticket, { outcome: "not-dispatched" })
        return ticket
      })
      queued.catch(() => {})
      pending.push(queued)
    }
    await until(async () => (await scheduler.inspect(held.lane)).queue.length === 3)
    await setTimeout(100)
    const generations = async () => Math.max(...(await readdir(path.join(store.directory, "locks"))).filter((name) => /^store\.lock\.\d+$/.test(name)).map((name) => Number(name.split(".").at(-1))))
    const before = await generations()
    await setTimeout(350)
    assert.ok(await generations() - before < 35, "stable waiters must not continuously acquire the global lock")
    const task = await store.task(request.taskID)
    const started = performance.now()
    await store.transition(task.id, { revision: task.revision, state: task.state, counters: { toolCalls: 1 } })
    assert.ok(performance.now() - started < 1000, "metadata remains responsive while workers wait")
    await scheduler.finish(held, { outcome: "not-dispatched" })
    await Promise.all(pending)
  } finally {
    controller.abort()
    await Promise.allSettled(pending)
  }
})

test("CR-only and fragmented CRLF completion streams release the generation lease", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const { teamFetch } = await import(moduleURL)
  for (const separator of ["\r", "\r\n"]) {
    const request = await worker(separator === "\r" ? "cr-only" : "crlf")
    const text = `data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}${separator}${separator}`
    const transport = teamFetch(async () => events([...text]), scheduler, { directory: request.actor.directory })
    assert.equal(await (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).text(), text)
    assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0)
  }
})

test("known HTTP admission rejections release, while proxy and unknown failures remain held", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const { teamFetch } = await import(moduleURL)
  for (const status of [400, 401, 403, 404, 405, 413, 415, 422, 429, 500, 502, 504, 503]) {
    const request = await worker(`http-${status}`)
    const body = { error: { message: status === 400 ? "context overflow" : "unrecognized failure" } }
    const transport = teamFetch(async (_url, init) => { assert.equal(init.redirect, "error"); return Response.json(body, { status }) }, scheduler, { directory: request.actor.directory })
    assert.deepEqual(await (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).json(), body)
    const lane = await scheduler.inspect("fixture.invalid:8090#1")
    if ([500, 502, 504, 503].includes(status)) {
      assert.equal(lane.leases[0].state, "unknown")
      await scheduler.reconcile({ lane: lane.key, token: lane.leases[0].token }, { manual: true, by: "user" })
    } else assert.equal(lane.leases.length, 0)
  }
  const request = await worker("loading")
  const loading = teamFetch(async () => Response.json({ error: { code: 503, type: "unavailable_error", message: "Loading model" } }, { status: 503 }), scheduler, { directory: request.actor.directory })
  await (await loading("http://fixture.invalid:8090/v1/chat/completions", wire(request))).json()
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0)
  const next = await scheduler.acquire(request)
  await scheduler.finish(next, { outcome: "not-dispatched" })
})

test("a destination can override otherwise known rejection to keep remote work quarantined", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("untrusted-error")
  const { teamFetch } = await import(moduleURL)
  const transport = teamFetch(async () => Response.json({ error: { message: "proxy says bad request" } }, { status: 400 }), scheduler, { directory: request.actor.directory, isPreGenerationRejection: () => false })
  await (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).json()
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases[0].state, "unknown")
})

test("precise connect-phase errors release, but reset and post-connection errors quarantine", { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const { teamFetch } = await import(moduleURL)
  for (const code of ["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "ConnectionClosed", "ECONNRESET", "UND_ERR_SOCKET", "ETIMEDOUT"]) {
    const request = await worker(`connect-${code.toLowerCase().replaceAll("_", "-")}`)
    const error = new TypeError("fetch failed", { cause: Object.assign(new Error("connect failure"), { code }) })
    const transport = teamFetch(async () => { throw error }, scheduler, { directory: request.actor.directory })
    await assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", wire(request)), (caught) => caught === error)
    const lane = await scheduler.inspect("fixture.invalid:8090#1")
    if (["ConnectionClosed", "ECONNRESET", "UND_ERR_SOCKET", "ETIMEDOUT"].includes(code)) {
      assert.equal(lane.leases[0].state, "unknown")
      await scheduler.reconcile({ lane: lane.key, token: lane.leases[0].token }, { manual: true, by: "user" })
    } else assert.equal(lane.leases.length, 0, `${code} cannot have dispatched HTTP bytes`)
  }
})

test("a slots lane automatically reconciles unknown work before the next worker request", { timeout: 3000 }, async (t) => {
  const context = { store: null, calls: 0 }
  const { scheduler, worker, store } = await fixture(t, { reconciliationEvidence: async () => {
    context.calls++
    // Evidence is queried outside the metadata lock, so mail/task operations can proceed.
    await context.store.withStoreLock(() => true)
    return { nativeSettled: true, serverIdle: true }
  } })
  context.store = store
  const first = await scheduler.acquire(await worker("unknown-auto", { reconcile: "slots" }))
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "HTTP 502; remote completion unproven" })
  const next = await scheduler.acquire(await worker("next-auto", { reconcile: "slots" }))
  assert.equal(context.calls, 1)
  assert.equal((await scheduler.inspect(first.lane)).leases[0].token, next.token)
  await scheduler.finish(next, { outcome: "not-dispatched" })
})

test("the same actor can reconcile its own unknown generation before acquiring another permit", { timeout: 3000 }, async (t) => {
  const evidence = []
  const { scheduler, worker, store } = await fixture(t, { reconciliationEvidence: async ({ lease }) => {
    await store.withStoreLock(() => true)
    evidence.push(lease.token)
    return { nativeSettled: true, serverIdle: true }
  } })
  const request = await worker("same-unknown", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.dispatch(original, { userID: "msg_user", assistantID: "msg_old" })
  await scheduler.finish(original, { outcome: "cancelled" })
  const resumed = await scheduler.acquire(request)
  assert.notEqual(resumed.token, original.token)
  assert.deepEqual(evidence, [original.token])
  assert.deepEqual((await scheduler.inspect(original.lane)).leases.map((lease) => lease.token), [resumed.token])
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 1, "reconciliation and the undispatched new permit spend no request budget")
  await scheduler.finish(resumed, { outcome: "not-dispatched" })
})

test("own unknown work remains refused without both proofs and is never duplicated in the queue", { timeout: 3000 }, async (t) => {
  const context = { calls: 0 }
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => {
    context.calls++
    return { nativeSettled: false, serverIdle: true }
  } })
  const request = await worker("same-unsettled", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.dispatch(original)
  await scheduler.finish(original, { outcome: "cancelled" })
  await assert.rejects(scheduler.acquire(request), /ended without a confirmed stop \(cancelled\), so it sends no other request there/)
  assert.equal(context.calls, 1)
  await assert.rejects(scheduler.acquire(request), /ended without a confirmed stop \(cancelled\), so it sends no other request there/)
  assert.equal(context.calls, 1, "the durable five-second probe rate limit also covers the original actor")
  const lane = await scheduler.inspect(original.lane)
  assert.equal(lane.queue.length, 0)
  assert.equal(lane.leases.length, 1)
  assert.equal(lane.leases[0].state, "unknown")
})

test("pre-prompt actor reconciliation only frees unknown work with verified original settlement", { timeout: 3000 }, async (t) => {
  const evidence = []
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async ({ lease }) => {
    evidence.push(lease.token)
    return { nativeSettled: true, serverIdle: true }
  } })
  const request = await worker("pre-prompt", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.reconcileActor(request)
  assert.deepEqual(evidence, [], "a granted permit cannot be reconciled")
  await scheduler.dispatch(original)
  await scheduler.reconcileActor(request)
  assert.deepEqual(evidence, [], "an active dispatch cannot be reconciled")
  await scheduler.finish(original, { outcome: "cancelled" })
  await scheduler.reconcileActor(request)
  const lane = await scheduler.inspect(original.lane)
  assert.deepEqual(evidence, [original.token])
  assert.equal(lane.leases.length, 0)
  assert.equal(lane.queue.length, 0)
})

test("pre-prompt busy evidence returns quarantine status without rejecting the next native input", async (t) => {
  const { scheduler, worker, store } = await fixture(t, { reconciliationEvidence: async () => ({ nativeSettled: false, serverIdle: true }) })
  const request = await worker("busy-proof", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.dispatch(original)
  await scheduler.finish(original, { outcome: "cancelled" })
  const task = await store.task(request.taskID)
  const lane = await scheduler.reconcileActor(request)
  assert.equal(lane.leases[0].token, original.token)
  assert.equal(lane.leases[0].state, "unknown")
  assert.match(lane.blockedReason, /has not settled or server slot remains busy/)
  assert.deepEqual(await store.task(request.taskID), task)
})

test("concurrent pre-prompt proofs accept an already reconciled token without granting another permit", async (t) => {
  const rendezvous = { calls: 0, release: null }
  const gate = new Promise((resolve) => { rendezvous.release = resolve })
  const { scheduler, worker, store } = await fixture(t, { reconciliationEvidence: async () => {
    if (++rendezvous.calls === 2) rendezvous.release()
    await gate
    return { nativeSettled: true, serverIdle: true }
  } })
  const request = await worker("raced-proof", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.dispatch(original)
  await scheduler.finish(original, { outcome: "cancelled" })
  const task = await store.task(request.taskID)
  const outcomes = await Promise.all([scheduler.reconcileActor(request), scheduler.reconcileActor(request)])
  assert.ok(outcomes.every((lane) => lane.leases.length === 0 && lane.queue.length === 0))
  const lane = await scheduler.inspect(original.lane)
  assert.equal(lane.completed.filter((entry) => entry.token === original.token).length, 1)
  assert.deepEqual(await store.task(request.taskID), task)
})

test("pre-prompt lookup errors retain the original token and report why it is blocked", async (t) => {
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => { throw new Error("Original native engine unavailable") } })
  const request = await worker("failed-proof", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.dispatch(original)
  await scheduler.finish(original, { outcome: "cancelled" })
  const lane = await scheduler.reconcileActor(request)
  assert.equal(lane.leases[0].token, original.token)
  assert.equal(lane.leases[0].state, "unknown")
  assert.match(lane.blockedReason, /Original native engine unavailable/)
})

test("aborting a pre-prompt proof preserves quarantine even when its lookup returns idle", async (t) => {
  const controller = new AbortController()
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => {
    controller.abort(new Error("Input withdrawn"))
    return { nativeSettled: true, serverIdle: true }
  } })
  const request = await worker("aborted-proof", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.dispatch(original)
  await scheduler.finish(original, { outcome: "cancelled" })
  await assert.rejects(scheduler.reconcileActor({ ...request, signal: controller.signal }), /Input withdrawn/)
  const lane = await scheduler.inspect(original.lane)
  assert.equal(lane.leases[0].token, original.token)
  assert.equal(lane.leases[0].state, "unknown")
})

test("explicit pre-prompt proof can observe a final completed since the last failed automatic probe", { timeout: 3000 }, async (t) => {
  const context = { calls: 0, nativeSettled: false }
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => {
    context.calls++
    return { nativeSettled: context.nativeSettled, serverIdle: true }
  } })
  const request = await worker("fresh-final", { reconcile: "slots" })
  const original = await scheduler.acquire(request)
  await scheduler.dispatch(original)
  await scheduler.finish(original, { outcome: "cancelled" })
  await assert.rejects(scheduler.acquire(request), /ended without a confirmed stop/)
  assert.equal(context.calls, 1)
  context.nativeSettled = true
  await scheduler.reconcileActor(request)
  assert.equal(context.calls, 2, "a native admission is an explicit proof boundary, not an automatic waiter poll")
  assert.equal((await scheduler.inspect(original.lane)).leases.length, 0)
})

// An operator-managed (manual) lane is asked only for its request's own stored reply finished by the
// provider: native idle and a server slot that says idle never free it there.
test("same-actor recovery never replaces granted, dispatching or operator-managed work", { timeout: 3000 }, async (t) => {
  const context = { calls: 0 }
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => {
    context.calls++
    return { nativeSettled: true, serverIdle: true }
  } })
  const request = await worker("manual-actor")
  const original = await scheduler.acquire(request)
  await assert.rejects(scheduler.acquire(request), /active or queued/)
  await scheduler.dispatch(original)
  await assert.rejects(scheduler.acquire(request), /active or queued/)
  assert.equal(context.calls, 0, "granted and dispatching work is never put to proof")
  await scheduler.finish(original, { outcome: "cancelled" })
  await assert.rejects(scheduler.acquire(request), /ended without a confirmed stop \(cancelled\), so it sends no other request there: NurelCode cannot check that server/)
  await scheduler.reconcileActor(request)
  const lane = await scheduler.inspect(original.lane)
  assert.equal(context.calls, 2)
  assert.equal(lane.leases[0].token, original.token)
  assert.equal(lane.leases[0].state, "unknown")
  assert.equal(lane.queue.length, 0)
})

test("manual unknown work stays held with an actionable status", { timeout: 3000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const first = await scheduler.acquire(await worker("unknown-manual"))
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "HTTP 504; remote completion unproven" })
  const controller = new AbortController()
  const pending = scheduler.acquire({ ...await worker("next-manual"), signal: controller.signal })
  const rejected = assert.rejects(pending, /abort/i)
  try {
    await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
    const state = await scheduler.inspect(first.lane)
    assert.match(state.blockedReason, /fixture\.invalid:8090#1.*manual.*reconcil/i)
    assert.equal(state.leases[0].token, first.token)
  } finally { controller.abort(); await rejected }
})

test("automatic slot probes are rate-limited across waiters and cannot free busy work", { timeout: 3000 }, async (t) => {
  const context = { calls: 0 }
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => { context.calls++; return { nativeSettled: true, serverIdle: false } } })
  const first = await scheduler.acquire(await worker("unknown-busy", { reconcile: "slots" }))
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "cancelled" })
  const controller = new AbortController()
  const pending = []
  try {
    for (const name of ["probe-a", "probe-b", "probe-c"]) {
      const queued = scheduler.acquire({ ...await worker(name, { reconcile: "slots" }), signal: AbortSignal.any([controller.signal, t.signal]) })
      queued.catch(() => {})
      pending.push(queued)
    }
    await until(async () => (await scheduler.inspect(first.lane)).queue.length === 3)
    await setTimeout(180)
    assert.equal(context.calls, 1, "one durable probe claim covers all waiters within five seconds")
    assert.equal((await scheduler.inspect(first.lane)).leases[0].state, "unknown")
  } finally { controller.abort(); await Promise.allSettled(pending) }
})

test("unknown work holding another slot's prefill gate is reconciled automatically", { timeout: 3000 }, async (t) => {
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => ({ nativeSettled: true, serverIdle: true }) })
  const first = await scheduler.acquire(await worker("prefill-unknown", { reconcile: "slots", prefillLimit: 1 }))
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "cancelled before first output" })
  const next = await scheduler.acquire(await worker("other-prefill-slot", { slot: 2, reconcile: "slots", prefillLimit: 1 }))
  assert.equal((await scheduler.inspect(first.lane)).leases.length, 0)
  await scheduler.finish(next, { outcome: "not-dispatched" })
})

test("invalid evidence never frees a slot during automatic reconciliation", { timeout: 3000 }, async (t) => {
  const { scheduler, worker } = await fixture(t, { reconciliationEvidence: async () => "server unavailable" })
  const first = await scheduler.acquire(await worker("invalid-auto", { reconcile: "slots" }))
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "cancelled" })
  const controller = new AbortController()
  const pending = scheduler.acquire({ ...await worker("next-invalid-auto", { reconcile: "slots" }), signal: controller.signal })
  const rejected = assert.rejects(pending, /abort/i)
  try {
    await until(async () => (await scheduler.inspect(first.lane)).lastReconcileAttemptAt !== undefined)
    assert.equal((await scheduler.inspect(first.lane)).leases[0].state, "unknown")
  } finally { controller.abort(); await rejected }
})

test("a lane whose owner was killed mid-reply frees itself for the next request once its matching unfinished reply and exact server slot prove it stopped", { timeout: 15000 }, async (t) => {
  const native = await nativeServer(t)
  const { scheduler, worker, store, directory } = await fixture(t, { reconciliationEvidence: laneSettled(native.client, { timeoutMs: 2000 }) })
  const killed = await worker("killed", { baseURL: native.baseURL, reconcile: "slots" })
  const identity = { userID: "msg_killed_user", assistantID: "msg_killed_reply" }
  const ticket = await killedOwner(t, directory, killed, identity)
  native.replies.set(killed.actor.sessionID, [unfinished(killed.actor.sessionID, identity)])
  native.slots.set(1, false)
  const [dead] = (await scheduler.inspect(ticket.lane)).leases
  assert.deepEqual([dead.token, dead.state, dead.outcome], [ticket.token, "unknown", "owner exited"])
  assert.throws(() => process.kill(dead.pid, 0), { code: "ESRCH" })
  const next = await scheduler.acquire({ ...await worker("next", { baseURL: native.baseURL, reconcile: "slots" }), signal: AbortSignal.timeout(5000) })
  const lane = await scheduler.inspect(ticket.lane)
  assert.deepEqual(lane.leases.map((lease) => lease.token), [next.token], "the next request is admitted on the freed lane")
  assert.match(lane.completed.find((entry) => entry.token === ticket.token).outcome, /owner ended mid-reply/)
  const task = await store.task(killed.taskID)
  assert.deepEqual([task.state, task.counters.modelRequests], ["running", 1], "the interrupted request is neither refunded nor counted answered; its task recovers as after any restart")
  const notes = (await readTeamLog(store.directory)).filter((entry) => entry.type === "note" && entry.task === killed.taskID)
  assert.equal(notes.length, 1)
  assert.match(notes[0].detail, new RegExp(`lane ${native.lane}#1: NurelCode process ${dead.pid}, which sent task ${killed.taskID}'s request, ended mid-reply`))
  await scheduler.finish(next, { outcome: "not-dispatched" })
})

// A lane NurelCode cannot check (no llama.cpp slots: manual reconcile) kept an ambiguously ended
// request unknown, and its actor was refused every later request without saying what frees it. A
// stopped owner or a quiet server proves nothing there, so only the exact stored reply of that request,
// finished by its provider, settles it; anything less keeps it held, never another machine's request,
// and the refusal names the lane, the task, what it means and the reset only the user can make.
test("a manual lane settles an unknown request only from its stored reply finished by the provider; otherwise the refusal names the lane, task and the user's reset", { timeout: 15000 }, async (t) => {
  const native = await nativeServer(t)
  const { scheduler, worker, store, directory } = await fixture(t, { reconciliationEvidence: laneSettled(native.client, { timeoutMs: 2000 }) })
  const killed = await worker("manual", { baseURL: native.baseURL })
  const identity = { userID: "msg_manual_user", assistantID: "msg_manual_reply" }
  const ticket = await killedOwner(t, directory, killed, identity)
  const reply = unfinished(killed.actor.sessionID, identity)
  const held = async (info) => {
    native.replies.set(killed.actor.sessionID, [{ info: { ...reply.info, ...info } }])
    await scheduler.reconcileActor(killed)
    return (await scheduler.inspect(ticket.lane)).leases.find((lease) => lease.token === ticket.token)?.state
  }
  // Its owner is dead and the server says nothing: no proof that the server stopped generating.
  assert.equal(await held({}), "unknown")
  const refused = await scheduler.acquire(killed).catch((error) => error)
  assert.equal(refused.message, `Task ${killed.taskID}'s model request on ${ticket.lane} ended without a confirmed stop (owner exited), so it sends no other request there: NurelCode cannot check that server, and the request's stored reply does not show the provider finished it. Once the user has made sure nothing still generates it there, \`nurelcode team reconcile --lane='${ticket.lane}' --token ${ticket.token} --assume-stopped\` frees it.`)
  // A reply that ended in an error, or completed without a provider finish, proves nothing either.
  assert.equal(await held({ time: { created: Date.now(), completed: Date.now() }, error: { name: "MessageAbortedError", data: { message: "Aborted" } } }), "unknown")
  assert.equal(await held({ time: { created: Date.now(), completed: Date.now() } }), "unknown")
  // Another machine's request is never settled from here, whatever this runtime shows.
  const finished = { time: { created: Date.now(), completed: Date.now() }, finish: "stop" }
  const { laneFile, readLane } = await import(moduleURL)
  const own = await store.withStoreLock((transaction) => readLane(transaction, ticket.lane))
  await store.withStoreLock((transaction) => transaction.writeRecord(laneFile(ticket.lane), { ...own, leases: own.leases.map((lease) => ({ ...lease, host: "other-machine", machine: "0123456789abcdef0123456789abcdef" })) }))
  assert.equal(await held(finished), "unknown")
  await store.withStoreLock((transaction) => transaction.writeRecord(laneFile(ticket.lane), own))
  // The provider finished it: the reply its request asked for carries the provider's finish reason.
  assert.equal(await held(finished), undefined)
  assert.match((await scheduler.inspect(ticket.lane)).completed.find((entry) => entry.token === ticket.token).outcome, /^automatic: its stored reply shows the provider finished it/)
  const next = await scheduler.acquire(killed)
  assert.equal(next.taskID, killed.taskID)
  await scheduler.finish(next, { outcome: "not-dispatched" })
})

test("a killed owner's lane stays unknown, saying why, while its slot is busy or unreadable, its reply differs, its session is busy or its owner lives; the coder's own recovery then frees it", { timeout: 15000 }, async (t) => {
  const native = await nativeServer(t)
  const { scheduler, worker, store, directory } = await fixture(t, { reconciliationEvidence: laneSettled(native.client, { timeoutMs: 2000 }) })
  const killed = await worker("resumed", { baseURL: native.baseURL, reconcile: "slots" })
  const identity = { userID: "msg_resumed_user", assistantID: "msg_resumed_reply" }
  const ticket = await killedOwner(t, directory, killed, identity)
  const reply = unfinished(killed.actor.sessionID, identity)
  // The coder's resumed session asks before its prompt starts (src/team-plugin.js recover).
  const blocked = async () => (await scheduler.reconcileActor(killed)).blockedReason
  native.replies.set(killed.actor.sessionID, [reply])
  native.slots.set(1, true)
  assert.match(await blocked(), /server slot 1 is busy or not reported$/)
  const { quarantinedLanes } = await import("../src/team-lane-command.js")
  assert.equal((await quarantinedLanes(store)).find((entry) => entry.lane === ticket.lane).lastCheck, "server slot 1 is busy or not reported", "team reconcile --lanes shows why")
  native.unreadable = true
  assert.match(await blocked(), /server slot 1 state could not be read$/)
  native.unreadable = false
  native.slots.set(1, false)
  for (const change of [{ parentID: "msg_other_user" }, { sessionID: "ses_other" }, { id: "msg_other_reply" }]) {
    native.replies.set(killed.actor.sessionID, [{ info: { ...reply.info, ...change } }])
    assert.match(await blocked(), /no stored native reply matches its assistant, session and parent$/, JSON.stringify(change))
  }
  native.replies.set(killed.actor.sessionID, [reply])
  native.status[killed.actor.sessionID] = { type: "busy" }
  assert.match(await blocked(), /its native session is still busy$/)
  delete native.status[killed.actor.sessionID]
  // A live owner: this process's own request, ended ambiguously, on the server's next slot.
  const live = await worker("live", { baseURL: native.baseURL, slot: 2, reconcile: "slots" })
  const own = await scheduler.acquire(live)
  const liveIdentity = { userID: "msg_live_user", assistantID: "msg_live_reply" }
  await scheduler.dispatch(own, liveIdentity)
  await scheduler.finish(own, { outcome: "cancelled" })
  native.replies.set(live.actor.sessionID, [unfinished(live.actor.sessionID, liveIdentity)])
  native.slots.set(2, false)
  assert.match((await scheduler.reconcileActor(live)).blockedReason, new RegExp(`its native reply is unfinished and its owner process ${process.pid} is still running$`))
  assert.equal((await scheduler.inspect(own.lane)).leases[0].state, "unknown")
  assert.equal(await blocked(), null)
  const freed = await scheduler.inspect(ticket.lane)
  assert.deepEqual([freed.leases, freed.lastReconcileError], [[], undefined])
  assert.match(freed.completed.find((entry) => entry.token === ticket.token).outcome, /owner ended mid-reply/)
})

test("queued native evidence is rechecked before dispatch without charging or sending a stale request", async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const blocked = await worker("native-blocker")
  const request = await worker("native-stale")
  const permit = await scheduler.acquire(blocked)
  const { teamFetch } = await import(moduleURL)
  const init = wire(request)
  init.headers["x-nurel-team-user"] = "msg_bound_user"
  let evidence = 0
  let sent = 0
  const transport = teamFetch(async () => { sent++; return Response.json({}) }, scheduler, {
    directory: request.actor.directory, requireNativeIdentity: true,
    nativeRequest: async () => {
      evidence++
      if (evidence === 2) throw new Error("Native assistant already completed")
      return { userID: "msg_bound_user", assistantID: "msg_assistant" }
    },
  })
  const pending = assert.rejects(transport("http://fixture.invalid:8090/v1/chat/completions", init), /already completed/)
  while (!(await scheduler.inspect("fixture.invalid:8090#1")).queue.length) await setTimeout(5)
  await scheduler.finish(permit, { outcome: "not-dispatched" })
  await pending
  assert.equal(evidence, 2)
  assert.equal(sent, 0)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 0)
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.equal(lane.leases.length, 0)
  assert.equal(lane.queue.length, 0)
})

test("a native-bound dispatch cannot be repeated with missing or substituted identity", async (t) => {
  const { scheduler, worker, store } = await fixture(t)
  const request = await worker("native-repeat")
  const ticket = await scheduler.acquire(request)
  const identity = { userID: "msg_user", assistantID: "msg_assistant" }
  await scheduler.dispatch(ticket, identity)
  await assert.rejects(scheduler.dispatch(ticket), /native request/i)
  await assert.rejects(scheduler.dispatch(ticket, { ...identity, assistantID: "msg_other" }), /native request/i)
  await scheduler.dispatch(ticket, identity)
  assert.equal((await store.task(request.taskID)).counters.modelRequests, 1)
  await scheduler.finish(ticket, { outcome: "stop", finishReason: "stop" })
})

// Main on its own unpinned server, where council members forked from main share its lane.
const councilMain = { reference: "sg/main", provider: { baseURL: "http://fixture.invalid:8001/v1" }, model: {}, main: true, policy: { concurrency: 2, prefillLimit: 0, reconcile: "manual" } }
const workerServer = { slot: null, concurrency: 1, baseURL: "http://fixture.invalid:8002/v1" }

// Registers a member of one live consultation and admits its turn; the request is that turn's.
async function councilMember(store, directory, name, { rank = 1, concurrency = 2, server = "fixture.invalid:8001", reference = "sg/main", requests = 3, deadlineMs = 60000 } = {}) {
  const alias = reference.split("/")[1]
  const model = { reference, providerID: reference.split("/")[0], alias, upstreamID: alias, lane: server,
    provider: { baseURL: `http://${server}/v1`, models: { [alias]: { id: alias, tools: true } } } }
  await store.withStoreLock((transaction) => transaction.writeRecord("council/council-0a1b2c3d/consultation.json", { version: 1, id: "council-0a1b2c3d", phase: "discussion" }))
  await store.registerCouncil({ sessionID: `ses_${name}`, directory, snapshot: councilSnapshot({ member: name, rank, model,
    team: { concurrency, prefillLimit: 0, reconcile: "manual" }, bounds: { modelRequests: requests, timeoutMs: 600000 } }) })
  await store.admitCouncilJob({ sessionID: `ses_${name}`, messageID: `msg_${name}`, deadlineAt: Date.now() + deadlineMs })
  return { actor: { sessionID: `ses_${name}`, directory }, modelReference: reference, messageID: `msg_${name}` }
}

// A council member on the slotless worker server, where main keeps no opening.
const besideWorkers = (store, directory, name, rank) => councilMember(store, directory, name, { rank, concurrency: 1, server: "fixture.invalid:8002", reference: "lan/advisor" })

// Queues the named requests in order behind a held lease, releases it and returns the grant order.
async function grantOrder(scheduler, held, requests) {
  const order = []
  const pending = []
  for (const [name, request] of requests) {
    pending.push(scheduler.acquire(request).then((ticket) => { order.push(name); return scheduler.finish(ticket, { outcome: "not-dispatched" }) }))
    await until(async () => (await scheduler.inspect(held.lane)).queue.length === pending.length)
  }
  await scheduler.finish(held, { outcome: "not-dispatched" })
  await Promise.all(pending)
  return order
}

test("council requests on main's server keep main's opening: two forks serialize at capacity 2 and never take main's bypass", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [councilMain] })
  const a = await councilMember(store, directory, "a")
  const b = await councilMember(store, directory, "b")
  const first = await scheduler.acquire(a)
  const lane = await scheduler.inspect("fixture.invalid:8001")
  assert.equal(lane.leases[0].main, false, "a fork prompted as main's agent is still council class")
  assert.deepEqual([lane.leases[0].rank, lane.leases[0].reserve], [1, 1])
  const waiting = scheduler.acquire(b)
  await until(async () => (await scheduler.inspect("fixture.invalid:8001")).queue.length === 1)
  await setTimeout(50)
  assert.equal((await scheduler.inspect("fixture.invalid:8001")).leases.length, 1, "the second council request waits: one opening stays main's")
  const mainTicket = await scheduler.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: "sg/main" })
  assert.equal((await scheduler.inspect("fixture.invalid:8001")).leases.length, 2, "main is admitted at once beside one council request")
  await scheduler.finish(first, { outcome: "not-dispatched" })
  await scheduler.finish(mainTicket, { outcome: "not-dispatched" })
  const second = await waiting
  assert.equal(second.sessionID, "ses_b")
  await scheduler.finish(second, { outcome: "not-dispatched" })
})

test("urgent council requests go ahead of team work, normal ones after it and background ones last", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store, worker } = await fixture(t)
  const held = await scheduler.acquire(await worker("holder", workerServer))
  const order = await grantOrder(scheduler, held, [
    ["background", await besideWorkers(store, directory, "background", 2)],
    ["team", await worker("team", workerServer)],
    ["urgent", await besideWorkers(store, directory, "urgent", 0)],
    ["normal", await besideWorkers(store, directory, "normal", 1)],
  ])
  assert.deepEqual(order, ["urgent", "team", "normal", "background"])
})

test("a normal council request yields to team work whichever arrives first", { timeout: 10000 }, async (t) => {
  for (const councilFirst of [true, false]) {
    const { scheduler, directory, store, worker } = await fixture(t)
    const held = await scheduler.acquire(await worker("holder", workerServer))
    const council = ["council", await besideWorkers(store, directory, "normal", 1)]
    const team = ["team", await worker("team", workerServer)]
    assert.deepEqual(await grantOrder(scheduler, held, councilFirst ? [council, team] : [team, council]), ["team", "council"])
  }
})

test("a council request cannot run on main's server when its capacity leaves no opening for main", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [{ ...councilMain, policy: { concurrency: 1, prefillLimit: 0, reconcile: "manual" } }] })
  const member = await councilMember(store, directory, "solo", { concurrency: 1 })
  await assert.rejects(scheduler.acquire(member), /cannot run beside main/)
  assert.equal((await scheduler.inspect("fixture.invalid:8001")).queue.length, 0)
})

test("main's leases, an unknown one included, fill the lane for a council request even with its opening free", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [councilMain] })
  const mainRequest = { actor: { sessionID: "ses_main", directory }, modelReference: "sg/main" }
  const aborted = await scheduler.acquire(mainRequest)
  await scheduler.dispatch(aborted)
  await scheduler.finish(aborted, { outcome: "cancelled" })
  const current = await scheduler.acquire(mainRequest)
  const lane = await scheduler.inspect("fixture.invalid:8001")
  assert.deepEqual(lane.leases.map((lease) => [lease.main, lease.state]), [[true, "unknown"], [true, "granted"]])
  const waiting = scheduler.acquire(await councilMember(store, directory, "third"))
  await until(async () => (await scheduler.inspect("fixture.invalid:8001")).queue.length === 1)
  await setTimeout(50)
  assert.equal((await scheduler.inspect("fixture.invalid:8001")).leases.length, 2, "two main leases at capacity 2 leave no room for a council request")
  await scheduler.finish(current, { outcome: "not-dispatched" })
  const granted = await waiting
  assert.equal(granted.sessionID, "ses_third", "the unknown main lease alone leaves one opening")
  await scheduler.finish(granted, { outcome: "not-dispatched" })
})

test("an unknown council lease holds its opening until it is reconciled", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [councilMain] })
  const first = await scheduler.acquire(await councilMember(store, directory, "a"))
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "cancelled" })
  assert.equal((await scheduler.inspect(first.lane)).leases[0].state, "unknown")
  const waiting = scheduler.acquire(await councilMember(store, directory, "b"))
  await until(async () => (await scheduler.inspect(first.lane)).queue.length === 1)
  await setTimeout(50)
  assert.equal((await scheduler.inspect(first.lane)).queue.length, 1, "unknown remote work still occupies the council opening")
  const mainTicket = await scheduler.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: "sg/main" })
  await scheduler.reconcile(first, { manual: true, by: "user" })
  const second = await waiting
  assert.equal(second.sessionID, "ses_b")
  await scheduler.finish(second, { outcome: "not-dispatched" })
  await scheduler.finish(mainTicket, { outcome: "not-dispatched" })
})

test("a council turn is charged to its own job, stops at its per-turn bound and ends with its consultation", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [councilMain] })
  const member = await councilMember(store, directory, "a", { requests: 1 })
  const first = await scheduler.acquire(member)
  await scheduler.dispatch(first)
  await scheduler.finish(first, { outcome: "completed", finishReason: "stop" })
  const second = await scheduler.acquire(member)
  await assert.rejects(scheduler.dispatch(second), /bound or deadline exceeded/)
  assert.equal((await scheduler.inspect(first.lane)).leases.length, 0)
  const other = await councilMember(store, directory, "b")
  await store.withStoreLock((transaction) => transaction.writeRecord("council/council-0a1b2c3d/consultation.json", { version: 1, id: "council-0a1b2c3d", phase: "reported" }))
  await assert.rejects(scheduler.acquire(other), /consultation has ended/)
  await rm(path.join(store.directory, "council", "council-0a1b2c3d", "consultation.json"))
  await assert.rejects(scheduler.acquire(other), /consultation has ended/)
  assert.equal((await scheduler.inspect(first.lane)).queue.length, 0)
})

test("a council job's consultation is the one its digest-checked snapshot names, never the record's unchecked copy", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [councilMain] })
  const ticket = await scheduler.acquire(await councilMember(store, directory, "a"))
  const file = `actors/${createHash("sha256").update("ses_a").digest("hex")}.json`
  await store.withStoreLock(async (transaction) => {
    await transaction.writeRecord("council/council-0a1b2c3d/consultation.json", { version: 1, id: "council-0a1b2c3d", phase: "reported" })
    await transaction.writeRecord("council/council-ffffffff/consultation.json", { version: 1, id: "council-ffffffff", phase: "discussion" })
    await transaction.writeRecord(file, { ...await transaction.readRecord(file), consultation: "council-ffffffff" })
  })
  await assert.rejects(scheduler.dispatch(ticket), /Invalid generation job record/)
  assert.equal((await scheduler.inspect(ticket.lane)).leases.length, 0, "the refused generation holds no lease")
})

test("a council request must be its member's admitted turn on its frozen model", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [councilMain] })
  const member = await councilMember(store, directory, "a")
  await assert.rejects(scheduler.acquire({ ...member, modelReference: "lan/other" }), /frozen council member/)
  await assert.rejects(scheduler.acquire({ ...member, messageID: undefined }), /admitted turn message/)
  await assert.rejects(scheduler.acquire({ ...member, messageID: "msg_unadmitted" }), /no admitted job for this turn/)
  assert.equal((await scheduler.inspect("fixture.invalid:8001")).leases.length, 0)
})

test("lane records keep rank and reserve to council entries", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store, worker } = await fixture(t, { configuredLanes: [councilMain] })
  const { laneFile } = await import(moduleURL)
  const council = await scheduler.acquire(await councilMember(store, directory, "a"))
  const coder = await scheduler.acquire(await worker("coder", { slot: null, concurrency: 2, baseURL: councilMain.provider.baseURL }))
  const file = laneFile(council.lane)
  const original = await store.withStoreLock((transaction) => transaction.readRecord(file))
  const damaged = [
    (record) => { record.leases[0].rank = 3 },
    (record) => { record.leases[0].reserve = 2 },
    (record) => { delete record.leases[0].rank },
    (record) => { record.leases[1].rank = 1 },
    (record) => { record.leases[1].reserve = 0 },
    (record) => { record.hostsMain = "yes" },
  ]
  for (const damage of damaged) {
    const record = structuredClone(original)
    damage(record)
    await store.withStoreLock((transaction) => transaction.writeRecord(file, record))
    await assert.rejects(scheduler.inspect(council.lane), /Invalid generation lane record/)
  }
  await store.withStoreLock((transaction) => transaction.writeRecord(file, original))
  await scheduler.finish(council, { outcome: "not-dispatched" })
  await scheduler.finish(coder, { outcome: "not-dispatched" })
})

test("a background council request waits behind a queued normal one and leaves main its opening though its process records no reserve", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store, createTeamScheduler } = await fixture(t, { configuredLanes: [councilMain] })
  // A process started while main ran elsewhere queues its members on this server without a reserve.
  const elsewhere = await createTeamScheduler({ workspace: directory, configuredLanes: [main], pollMs: 5 })
  const held = await scheduler.acquire(await councilMember(store, directory, "held"))
  const normal = scheduler.acquire(await councilMember(store, directory, "normal"))
  await until(async () => (await scheduler.inspect(held.lane)).queue.length === 1)
  const background = elsewhere.acquire(await councilMember(store, directory, "background", { rank: 2 }))
  await until(async () => (await scheduler.inspect(held.lane)).queue.length === 2)
  await setTimeout(50)
  const lane = await scheduler.inspect(held.lane)
  assert.deepEqual(lane.queue.map((entry) => [entry.sessionID, entry.reserve]), [["ses_normal", 1], ["ses_background", 0]])
  assert.equal(lane.leases.length, 1, "the free opening is not given to background work while normal work is queued")
  await scheduler.finish(held, { outcome: "not-dispatched" })
  const granted = await normal
  assert.equal(granted.sessionID, "ses_normal")
  await setTimeout(50)
  assert.deepEqual((await scheduler.inspect(held.lane)).leases.map((lease) => lease.sessionID), ["ses_normal"], "main's opening on the lane stays free")
  await scheduler.finish(granted, { outcome: "not-dispatched" })
  const last = await background
  assert.equal(last.sessionID, "ses_background")
  await elsewhere.finish(last, { outcome: "not-dispatched" })
})

test("main's opening belongs to the shared lane: a process whose main runs elsewhere cannot fill it before main arrives", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store, createTeamScheduler } = await fixture(t, { configuredLanes: [councilMain] })
  const elsewhere = await createTeamScheduler({ workspace: directory, configuredLanes: [main], pollMs: 5 })
  const first = await scheduler.acquire(await councilMember(store, directory, "a"))
  const waiting = elsewhere.acquire(await councilMember(store, directory, "b"))
  await until(async () => { const lane = await scheduler.inspect(first.lane); return lane.queue.length + lane.leases.length === 2 })
  await setTimeout(50)
  const mainTicket = await scheduler.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: "sg/main" })
  const lane = await scheduler.inspect(first.lane)
  assert.deepEqual(lane.leases.map((lease) => [lease.sessionID, lease.main]), [["ses_a", false], ["ses_main", true]], "one council lease and main at capacity 2, never three")
  assert.deepEqual(lane.queue.map((entry) => [entry.sessionID, entry.reserve]), [["ses_b", 0]], "the other process's member waits though it recorded no reserve")
  assert.equal(lane.hostsMain, true, "the process hosting main marked the lane when it started")
  await scheduler.finish(first, { outcome: "not-dispatched" })
  const second = await waiting
  assert.equal(second.sessionID, "ses_b")
  await elsewhere.finish(second, { outcome: "not-dispatched" })
  await scheduler.finish(mainTicket, { outcome: "not-dispatched" })
  // Its capacity check reads the lane too, so a member that could never run beside main is refused.
  await assert.rejects(elsewhere.acquire(await councilMember(store, directory, "solo", { concurrency: 1 })), /cannot run beside main/)
  assert.equal((await scheduler.inspect(first.lane)).queue.length, 0)
})

test("a lane main never ran on keeps no opening for it in any process, and a pinned main slot carries no mark", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store, createTeamScheduler } = await fixture(t, { configuredLanes: [councilMain] })
  const elsewhere = await createTeamScheduler({ workspace: directory, configuredLanes: [main], pollMs: 5 })
  const dedicated = { server: "fixture.invalid:8002", reference: "lan/advisor" }
  const first = await scheduler.acquire(await councilMember(store, directory, "a", dedicated))
  const second = await elsewhere.acquire(await councilMember(store, directory, "b", dedicated))
  const lane = await scheduler.inspect(first.lane)
  assert.deepEqual([lane.leases.length, lane.hostsMain], [2, undefined], "both members fill capacity 2 on a server main does not use")
  const pinned = await elsewhere.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: main.reference })
  assert.equal((await elsewhere.inspect(pinned.lane)).hostsMain, undefined)
  await scheduler.finish(first, { outcome: "not-dispatched" })
  await elsewhere.finish(second, { outcome: "not-dispatched" })
  await elsewhere.finish(pinned, { outcome: "not-dispatched" })
})

test("a main lease marks its slotless lane again when the lane record lost the mark", { timeout: 10000 }, async (t) => {
  const { scheduler, directory, store } = await fixture(t, { configuredLanes: [councilMain] })
  const { laneFile } = await import(moduleURL)
  const file = laneFile("fixture.invalid:8001")
  const record = await store.withStoreLock((transaction) => transaction.readRecord(file))
  delete record.hostsMain
  await store.withStoreLock((transaction) => transaction.writeRecord(file, record))
  const ticket = await scheduler.acquire({ actor: { sessionID: "ses_main", directory }, modelReference: "sg/main" })
  assert.equal((await scheduler.inspect(ticket.lane)).hostsMain, true)
  await scheduler.finish(ticket, { outcome: "not-dispatched" })
})

test("an exited owner's generation frees its lane place on a trust-disconnect lane and waits for a person elsewhere", async () => {
  const { sweepLane } = await import(moduleURL)
  const child = spawn(process.execPath, ["-e", ""])
  await new Promise((resolve) => child.on("exit", resolve))
  const lane = (reconcile) => ({ reconcile, slot: null, queue: [], completed: [], leases: [
    { token: "dispatching", sessionID: "ses_a", pid: child.pid, state: "dispatching" },
    { token: "unknown", sessionID: "ses_b", pid: child.pid, state: "unknown", outcome: "owner exited" },
    { token: "live", sessionID: "ses_c", pid: process.pid, state: "dispatching" },
    // Its pid is a live process's now (pid 1 always runs), and the lease is of another boot of this machine.
    ...processMark().boot ? [{ token: "reused", sessionID: "ses_d", pid: 1, state: "granted", boot: "00000000-0000-4000-8000-000000000000", machine: processMark().machine },
      // An older NurelCode's lease names no machine, so its boot proves nothing (src/lock.js provenHere): its live pid holds.
      { token: "older", sessionID: "ses_e", pid: 1, state: "granted", boot: "00000000-0000-4000-8000-000000000000" }] : []] })
  const older = processMark().boot && processMark().machine ? ["older"] : []
  const trusted = sweepLane(lane("trust-disconnect"))
  assert.deepEqual(trusted.leases.map((entry) => entry.token), ["live", ...older])
  assert.deepEqual(trusted.completed.map((entry) => [entry.token, entry.outcome]), [["dispatching", "operator-assumed cancellation after owner exited"], ["unknown", "operator-assumed cancellation after owner exited"]])
  const manual = sweepLane(lane("manual"))
  assert.deepEqual(manual.leases.map((entry) => [entry.token, entry.state]), [["dispatching", "unknown"], ["unknown", "unknown"], ["live", "dispatching"], ...older.map((token) => [token, "granted"])])
  assert.deepEqual(manual.completed, [])
})

test("another machine's lane places end once this process has seen their beat stand still for five minutes, so a machine that crashed on a shared workspace frees them; an older NurelCode's, without a beat, stay", async (t) => {
  const { sweepLane } = await import(moduleURL)
  const now = Date.now()
  // That machine's clock is an hour behind this one's: its beats look an hour old, and only whether they move counts.
  const behind = now - 3600000
  const entry = (token, extra) => ({ token, sessionID: `ses_${token}`, pid: 4242, host: "crashed-machine", createdAt: now - 3600000, deadlineAt: now + 3600000, ...extra })
  const lane = (reconcile, beat) => ({ reconcile, slot: null, completed: [],
    queue: [entry(`${reconcile}-queued-stale`, { beatAt: behind }), entry(`${reconcile}-queued-fresh`, { beatAt: behind + beat })],
    leases: [entry(`${reconcile}-granted-stale`, { state: "granted", beatAt: behind }), entry(`${reconcile}-dispatching-stale`, { state: "dispatching", beatAt: behind }),
      entry(`${reconcile}-fresh`, { state: "dispatching", beatAt: behind + beat }), entry(`${reconcile}-older`, { state: "dispatching" })] })
  const tokens = (items, reconcile) => items.map((item) => item.token.slice(reconcile.length + 1))
  // The first look, and one four minutes later, see every place as running, however old its beat reads.
  const at = 1000
  for (const reconcile of ["manual", "trust-disconnect"]) {
    assert.deepEqual(tokens(sweepLane(lane(reconcile, 0), at).leases, reconcile), ["granted-stale", "dispatching-stale", "fresh", "older"])
    assert.deepEqual(tokens(sweepLane(lane(reconcile, 4 * 60000), at + 4 * 60000).queue, reconcile), ["queued-stale", "queued-fresh"])
  }
  // Six minutes on, the places whose beat stood still have ended; the ones whose beat moved run.
  const manual = sweepLane(lane("manual", 6 * 60000), at + 6 * 60000)
  assert.deepEqual(tokens(manual.queue, "manual"), ["queued-fresh"])
  assert.deepEqual(manual.leases.map((item) => [item.token.slice(7), item.state]), [["dispatching-stale", "unknown"], ["fresh", "dispatching"], ["older", "dispatching"]],
    "a request it had sent may still run on a server nobody checks: it waits for a person, as a local owner's does")
  const trusted = sweepLane(lane("trust-disconnect", 6 * 60000), at + 6 * 60000)
  assert.deepEqual(tokens(trusted.leases, "trust-disconnect"), ["fresh", "older"])
  assert.deepEqual(tokens(trusted.completed, "trust-disconnect"), ["dispatching-stale"])
  // This process's own entries carry their beat from the start.
  const { scheduler, worker } = await fixture(t)
  const ticket = await scheduler.acquire(await worker("beating"))
  const held = (await scheduler.inspect(ticket.lane)).leases.find((item) => item.token === ticket.token)
  assert.ok(Number.isSafeInteger(held.beatAt) && Date.now() - held.beatAt < 60000, JSON.stringify(held))
  await scheduler.finish(ticket, { outcome: "not-dispatched" })
})

for (const prefillLimit of [0, 1]) test(`a coder's output and finish reach the runtime without waiting for the lane's store lock, and its next request waits for those records (prefill limit ${prefillLimit})`, { timeout: 10000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("unblocked", { prefillLimit })
  const { teamFetch } = await import(moduleURL)
  // The lane's records wait on a held store lock, as they do behind a busy team.
  const held = Promise.withResolvers()
  const recorded = []
  const slow = { ...scheduler,
    async firstOutput(ticket) { await held.promise; recorded.push("first output"); return scheduler.firstOutput(ticket) },
    async finish(ticket, result) { await held.promise; recorded.push("finish"); return scheduler.finish(ticket, result) } }
  const sent = []
  const transport = teamFetch(async () => {
    sent.push(Date.now())
    return events(['data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n', "data: [DONE]\n\n"])
  }, slow, { directory: request.actor.directory })
  const url = "http://fixture.invalid:8090/v1/chat/completions"
  const reader = (await transport(url, wire(request))).body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /"finish_reason":"tool_calls"/)
  assert.deepEqual(recorded, [], "the output and its tool call went on before either record")
  const next = transport(url, wire(request))
  await setTimeout(50)
  assert.equal(sent.length, 1, "the session's next request waits for the previous one's lane records")
  held.resolve()
  assert.equal((await reader.read()).done, false)
  assert.equal((await reader.read()).done, true)
  // The first output is recorded only where a prefill limit reads it.
  assert.deepEqual(recorded, prefillLimit ? ["first output", "finish"] : ["finish"])
  const second = await next
  assert.equal(sent.length, 2)
  await second.body.cancel()
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.match(lane.completed[0].outcome, /tool_calls/)
})

test("a delayed first-output record failure reaches the consumer even while EOF waits for settlement", { timeout: 6000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("late-output", { prefillLimit: 1 })
  const { teamFetch } = await import(moduleURL)
  const entered = Promise.withResolvers()
  const write = Promise.withResolvers()
  const reason = new Error("owned first-output record failed")
  t.after(() => write.reject(reason))
  const slow = { ...scheduler, async firstOutput() { entered.resolve(); await write.promise } }
  const transport = teamFetch(async () => events([
    'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ]), slow, { directory: request.actor.directory })
  const reader = (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).body.getReader()
  const first = reader.read().then((value) => ({ value }), (error) => ({ error }))
  await entered.promise
  const early = await Promise.race([first, setTimeout(20, null)])
  // Before background recording, the first read waited for this same write and failed there.
  if (!early) {
    write.reject(reason)
    assert.equal((await first).error, reason)
    return
  }
  assert.equal(early.value.done, false)
  await reader.read()
  const ended = reader.read().then((value) => ({ value }), (error) => ({ error }))
  await new Promise((resolve) => setImmediate(resolve))
  write.reject(reason)
  assert.equal((await ended).error, reason, "EOF cannot hide a record failure that arrived while it awaited settlement")
})

test("a delayed first-output record failure reaches a read already waiting for the next provider chunk", { timeout: 6000 }, async (t) => {
  const { scheduler, worker } = await fixture(t)
  const request = await worker("pending-output", { prefillLimit: 1 })
  const { teamFetch } = await import(moduleURL)
  const source = Promise.withResolvers()
  const write = Promise.withResolvers()
  const reason = new Error("owned pending record failed")
  t.after(() => write.reject(reason))
  const slow = { ...scheduler, async firstOutput() { await write.promise } }
  const transport = teamFetch(async () => new Response(new ReadableStream({
    start(output) { source.resolve(output) },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }), slow, { directory: request.actor.directory })
  const reader = (await transport("http://fixture.invalid:8090/v1/chat/completions", wire(request))).body.getReader()
  const output = await source.promise
  const encoder = new TextEncoder()
  output.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'))
  assert.equal((await reader.read()).done, false)
  const pending = reader.read().then((value) => ({ value }), (error) => ({ error }))
  await new Promise((resolve) => setImmediate(resolve))
  write.reject(reason)
  await new Promise((resolve) => setImmediate(resolve))
  output.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"second"}}]}\n\n'))
  assert.equal((await pending).error, reason, "a pending provider read must observe the background failure before sending another chunk")
})
