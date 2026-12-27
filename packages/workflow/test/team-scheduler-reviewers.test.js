import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { wrapUpText } from "../src/team-budget.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { requestLifetime } from "../src/reply-lifetime.js"
import { EXTEND_CONTRACT } from "./fixtures/nurel-lease-gateway.js"
import { removeLast } from "./fixtures/remove-last.js"

const baseURL = "http://fixture.invalid:8090/v1"
const main = { reference: "lan/main", provider: { baseURL }, model: { slot: 0, id: "main-model" }, main: true }
const summarizer = { reference: "lan/summarizer", provider: { baseURL, contextSource: "llama.cpp" }, model: { slot: 3, id: "summary-model" }, policy: { concurrency: 1, prefillLimit: 0, reconcile: "manual" } }

function reviewerSnapshot(agent, { slot = 1, requests = 2, timeoutMs = 60000, steps = 32 } = {}) {
  return { version: 1, rosterDigest: "1".repeat(16), agent, role: "reviewer", steps,
    model: { reference: `lan/${agent}`, providerID: "lan", alias: agent, upstreamID: `${agent}-model`,
      provider: { kind: "openai-compatible", baseURL, contextSource: "llama.cpp", models: { [agent]: { id: `${agent}-model`, slot } } },
      destination: "http://fixture.invalid:8090", lane: `fixture.invalid:8090#${slot}` },
    bounds: { modelRequests: requests, timeoutMs }, team: { concurrency: 1, prefillLimit: 0, reconcile: "manual" } }
}

async function fixture(t, lanes = [main]) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-lanes-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const scheduler = await createTeamScheduler({ workspace: directory, configuredLanes: lanes, pollMs: 5 })
  const reviewer = async (agent, options) => {
    await store.registerReviewer({ sessionID: `ses_${agent}`, directory, agent, snapshot: reviewerSnapshot(agent, options) })
    return (messageID) => ({ actor: { sessionID: `ses_${agent}`, directory }, modelReference: `lan/${agent}`, messageID, signal: t.signal })
  }
  return { directory, store, scheduler, reviewer }
}

const job = (store, agent, messageID) => store.admitReviewerJob({ sessionID: `ses_${agent}`, messageID })

for (const granted of [false, true]) test(`pause dispatch: reviewer ${granted ? "grant retires" : "admission waits"} without charging its admitted job`, async (t) => {
  const { createPauseController, pauseTeam, resumeTeam } = await import("../src/team-pause.js")
  const { store, scheduler, reviewer, directory } = await fixture(t)
  const request = (await reviewer("code-review"))("msg_pause_review")
  await job(store, "code-review", request.messageID)
  const ticket = granted ? await scheduler.acquire(request) : undefined
  await pauseTeam(store)
  await createPauseController({ store, directory }).step()
  const held = granted ? await scheduler.dispatch(ticket) : await scheduler.acquire(request)
  assert.equal(held.held, true)
  const controller = new AbortController()
  const cancelled = assert.rejects(held.wait(controller.signal), { name: "AbortError" })
  controller.abort()
  await cancelled
  const lane = await scheduler.inspect("fixture.invalid:8090#1")
  assert.deepEqual([lane.queue.length, lane.leases.length], [0, 0])
  assert.equal((await job(store, "code-review", request.messageID)).counters.modelRequests, 0)
  await resumeTeam(store)
  const resumed = await scheduler.acquire(request)
  await scheduler.dispatch(resumed)
  assert.equal((await job(store, "code-review", request.messageID)).counters.modelRequests, 1)
  await scheduler.finish(resumed, { finishReason: "stop" })
})

// A reviewer read until the runtime took its tools away, and then wrote its verdict as text, which
// records nothing: 98% of verdict reminders. Its last request of its budget asks for the verdict.
test("a reviewer job's request that reaches its steps asks for the verdict, unless the runtime's own step limit speaks for it", async (t) => {
  const { store, scheduler, reviewer } = await fixture(t)
  const request = await reviewer("code-review", { requests: 8, steps: 2 })
  await job(store, "code-review", "msg_1")
  const dispatched = []
  for (const runtimeNotice of [false, false, true, false]) {
    const ticket = await scheduler.acquire(request("msg_1"))
    dispatched.push(await scheduler.dispatch(ticket, undefined, { runtimeNotice }))
    await scheduler.finish(ticket, { finishReason: "stop" })
  }
  assert.deepEqual(dispatched, [undefined, { wrapUp: "review" }, undefined, { wrapUp: "review" }])
  assert.equal(wrapUpText("review"), "[NurelCode] Your review budget is spent: publish workflow_review_verdict now with what you found; say in findings what you could not check.")
})

test("a reviewer job runs on its own frozen slot and is charged per job, never the coordinator's lane", async (t) => {
  const { store, scheduler, reviewer } = await fixture(t)
  const request = await reviewer("code-review", { requests: 2 })
  await job(store, "code-review", "msg_1")
  const first = await scheduler.acquire(request("msg_1"))
  assert.equal(first.lane, "fixture.invalid:8090#1")
  const mainTicket = await scheduler.acquire({ actor: { sessionID: "ses_main", directory: store.workspace }, modelReference: "lan/main", messageID: "msg_main", signal: t.signal })
  assert.equal(mainTicket.lane, "fixture.invalid:8090#0", "main is granted at once beside a running reviewer")
  await scheduler.dispatch(first)
  await assert.rejects(scheduler.acquire(request("msg_1")), /already has an active or queued generation/)
  await scheduler.finish(first, { finishReason: "stop" })
  assert.equal((await job(store, "code-review", "msg_1")).counters.modelRequests, 1)
  const second = await scheduler.acquire(request("msg_1"))
  await scheduler.dispatch(second)
  await scheduler.finish(second, { finishReason: "stop" })
  const third = await scheduler.acquire(request("msg_1"))
  await assert.rejects(scheduler.dispatch(third), /request bound or deadline exceeded/)
  assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0, "an over-budget lease is never left behind")
  await job(store, "code-review", "msg_2")
  const fresh = await scheduler.acquire(request("msg_2"))
  await scheduler.dispatch(fresh)
  assert.equal((await job(store, "code-review", "msg_2")).counters.modelRequests, 1, "a new job starts its own budget")
})

test("a damaged job record fails closed before any permit is charged", async (t) => {
  const { store, scheduler, reviewer } = await fixture(t)
  const request = await reviewer("code-review")
  await job(store, "code-review", "msg_1")
  const ticket = await scheduler.acquire(request("msg_1"))
  const { createHash } = await import("node:crypto")
  const jobs = store.records(`reviewer-jobs/${createHash("sha256").update("ses_code-review").digest("hex")}`)
  const name = `${createHash("sha256").update("msg_1").digest("hex")}.json`
  await store.withStoreLock(async () => jobs.write(name, { ...await jobs.read(name), messageID: "msg_other" }))
  await assert.rejects(scheduler.dispatch(ticket), /Invalid generation job record/)
  await assert.rejects(scheduler.acquire(request("msg_1")), /Invalid generation job record|already has an active/)
})

test("job records cannot widen their frozen bounds: limits and deadlines must match the reviewer snapshot or the summary constants", async (t) => {
  const { createHash } = await import("node:crypto")
  const sha = (value) => createHash("sha256").update(value).digest("hex")
  const { store, scheduler, reviewer } = await fixture(t, [main, summarizer])
  const request = await reviewer("code-review", { requests: 2 })
  const jobs = store.records(`reviewer-jobs/${sha("ses_code-review")}`)
  for (const [index, widen] of [(record) => ({ ...record, limit: 999 }), (record) => ({ ...record, deadlineAt: record.deadlineAt + 3600000 })].entries()) {
    const messageID = `msg_widen_${index}`
    await job(store, "code-review", messageID)
    const name = `${sha(messageID)}.json`
    const ticket = await scheduler.acquire(request(messageID))
    await store.withStoreLock(async () => jobs.write(name, widen(await jobs.read(name))))
    await assert.rejects(scheduler.dispatch(ticket), /Invalid generation job record/, `dispatch ${index}`)
    await assert.rejects(scheduler.acquire(request(messageID)), /Invalid generation job record/, `acquire ${index}`)
  }
  const coordinator = (assistantID) => ({ actor: { sessionID: "ses_main", directory: store.workspace }, modelReference: "lan/summarizer", messageID: "msg_c", native: { userID: "msg_c", assistantID, purpose: "compaction" }, signal: t.signal })
  const auxiliary = store.records("auxiliary")
  for (const [index, widen] of [(record) => ({ ...record, limit: 999 }), (record) => ({ ...record, deadlineAt: record.deadlineAt + 3600000 }), (record) => ({ ...record, purpose: "title" })].entries()) {
    const assistantID = `msg_summary_${index}`
    const ticket = await scheduler.acquire(coordinator(assistantID))
    const name = `${sha(assistantID)}.json`
    await store.withStoreLock(async () => auxiliary.write(name, widen(await auxiliary.read(name))))
    await assert.rejects(scheduler.dispatch(ticket, { userID: "msg_c", assistantID }), /Invalid generation job record/, `auxiliary dispatch ${index}`)
  }
})

test("a reviewer request needs its admitted job, its own model, and a live job deadline", async (t) => {
  const { store, scheduler, reviewer } = await fixture(t)
  const request = await reviewer("quick-review", { slot: 2, timeoutMs: 30 })
  await assert.rejects(scheduler.acquire(request("msg_unadmitted")), /no admitted job/)
  await assert.rejects(scheduler.acquire({ ...request("msg_unadmitted"), modelReference: "lan/main" }), /differs from the frozen reviewer/)
  await job(store, "quick-review", "msg_1")
  await delay(40)
  await assert.rejects(scheduler.acquire(request("msg_1")), /job deadline/)
})

test("coordinator compaction on another configured lane is worker class and needs native summary evidence", async (t) => {
  const { store, scheduler } = await fixture(t, [main, summarizer])
  const coordinator = (native, modelReference = "lan/summarizer") => ({ actor: { sessionID: "ses_main", directory: store.workspace }, modelReference, messageID: "msg_c", native, signal: t.signal })
  await assert.rejects(scheduler.acquire(coordinator(undefined)), /neither main.s .* nor a coordinator lane/)
  await assert.rejects(scheduler.acquire(coordinator({ userID: "msg_c", assistantID: "msg_s", purpose: "title" })), /neither main.s .* nor a coordinator lane/)
  const summary = await scheduler.acquire(coordinator({ userID: "msg_c", assistantID: "msg_s", purpose: "compaction" }))
  assert.equal(summary.lane, "fixture.invalid:8090#3")
  await scheduler.dispatch(summary, { userID: "msg_c", assistantID: "msg_s" })
  assert.equal((await scheduler.inspect("fixture.invalid:8090#3")).leases[0].main, false, "never main priority")
  await scheduler.finish(summary, { finishReason: "stop" })
  const onMain = await scheduler.acquire(coordinator({ userID: "msg_c", assistantID: "msg_s2", purpose: "compaction" }, "lan/main"))
  assert.equal(onMain.lane, "fixture.invalid:8090#0", "compaction on the main model stays on main")
  await assert.rejects(createTeamScheduler({ workspace: store.workspace, configuredLanes: [main, { ...summarizer, model: { slot: 0, id: "x" } }] }), /cannot borrow the coordinator main slot/)
})

const stream = () => new Response(new ReadableStream({ start(output) { output.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')); output.close() } }), { headers: { "content-type": "text/event-stream" } })
const wire = (sessionID, modelReference, user, body) => ({ method: "POST", headers: { "content-type": "application/json", "x-nurel-team-session": sessionID, "x-nurel-team-model": modelReference, "x-nurel-team-user": user },
  body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "go" }], ...body }) })

test("native evidence comes first, so a summary or a compaction continuation is scheduled by what it proves", async (t) => {
  const { teamFetch } = await import("../src/team-transport.js")
  const { store, scheduler, reviewer } = await fixture(t, [main, summarizer])
  await reviewer("code-review")
  await job(store, "code-review", "msg_u")
  // A reviewer's synthetic continuation K: the header names K, the evidence proves job U.
  const reviewerFetch = teamFetch(async () => stream(), scheduler, { directory: store.workspace, requireNativeIdentity: true,
    nativeRequest: async () => ({ userID: "msg_k", assistantID: "msg_a", jobMessageID: "msg_u", purpose: "turn" }) })
  await (await reviewerFetch("http://fixture.invalid:8090/v1/chat/completions", wire("ses_code-review", "lan/code-review", "msg_k", { model: "code-review-model", id_slot: 1 }))).text()
  assert.equal((await job(store, "code-review", "msg_u")).counters.modelRequests, 1, "charged to the admitted job")
  // A coordinator summary on its own lane validates only once evidence proves the purpose.
  const summaryFetch = teamFetch(async () => stream(), scheduler, { directory: store.workspace, requireNativeIdentity: true,
    nativeRequest: async () => ({ userID: "msg_c", assistantID: "msg_s", purpose: "compaction" }) })
  await (await summaryFetch("http://fixture.invalid:8090/v1/chat/completions", wire("ses_main", "lan/summarizer", "msg_c", { model: "summary-model", id_slot: 3 }))).text()
  assert.equal((await scheduler.inspect("fixture.invalid:8090#3")).completed.length, 1)
  // Evidence that changes its job or purpose while queued is refused before dispatch.
  let calls = 0
  const shifting = teamFetch(async () => stream(), scheduler, { directory: store.workspace, requireNativeIdentity: true,
    nativeRequest: async () => ({ userID: "msg_k", assistantID: "msg_a2", jobMessageID: calls++ === 0 ? "msg_u" : "msg_other", purpose: "turn" }) })
  await assert.rejects(shifting("http://fixture.invalid:8090/v1/chat/completions", wire("ses_code-review", "lan/code-review", "msg_k", { model: "code-review-model", id_slot: 1 })), /changed while waiting/)
})

test("a lease's job belongs to the lease's own session and frozen reviewer lane; a mismatched lease charges nobody", async (t) => {
  const { createHash } = await import("node:crypto")
  const sha = (value) => createHash("sha256").update(value).digest("hex")
  const { store, scheduler, reviewer } = await fixture(t)
  const first = await reviewer("code-review")
  await reviewer("other-review")
  await job(store, "code-review", "msg_1")
  await job(store, "other-review", "msg_1")
  const ticket = await scheduler.acquire(first("msg_1"))
  const lanes = store.records("lanes")
  const name = `${sha("fixture.invalid:8090#1")}.json`
  await store.withStoreLock(async () => {
    const lane = await lanes.read(name)
    lane.leases[0].job.sessionID = "ses_other-review"
    await lanes.write(name, lane)
  })
  await assert.rejects(scheduler.dispatch(ticket), /Invalid generation lane record/)
  assert.deepEqual([(await job(store, "code-review", "msg_1")).counters.modelRequests, (await job(store, "other-review", "msg_1")).counters.modelRequests], [0, 0])
})

test("a reviewer lease whose model or directory no longer matches the frozen reviewer is refused at dispatch and removed", async (t) => {
  const { createHash } = await import("node:crypto")
  const sha = (value) => createHash("sha256").update(value).digest("hex")
  for (const [field, value] of [["modelReference", "lan/other-model"], ["directory", "/tmp/elsewhere"]]) {
    const { store, scheduler, reviewer } = await fixture(t)
    const request = await reviewer("code-review")
    await job(store, "code-review", "msg_1")
    const ticket = await scheduler.acquire(request("msg_1"))
    const lanes = store.records("lanes")
    const name = `${sha("fixture.invalid:8090#1")}.json`
    await store.withStoreLock(async () => {
      const lane = await lanes.read(name)
      lane.leases[0][field] = value
      await lanes.write(name, lane)
    })
    await assert.rejects(scheduler.dispatch(ticket), /Invalid generation job record/, field)
    assert.equal((await job(store, "code-review", "msg_1")).counters.modelRequests, 0, field)
    assert.equal((await scheduler.inspect("fixture.invalid:8090#1")).leases.length, 0, `${field}: the refused lease is not left behind`)
  }
})

test("a detached reviewer's generations stop when its review stops being the task's active review", async (t) => {
  const { activeReview, boundInput, endReview } = await import("./fixtures/team-review.js")
  const { store, folder, task, snapshot, reviewID } = await activeReview(t)
  const scheduler = await createTeamScheduler({ workspace: store.workspace, configuredLanes: [{ main: true, reference: "lan/glm", provider: snapshot.model.provider, model: { slot: 0, id: "/weights/glm.gguf" } }], pollMs: 5 })
  await store.registerReviewer({ sessionID: "ses_detached", directory: folder, agent: "code-review" })
  await boundInput(store, reviewID, "msg_1")
  await store.admitReviewerJob({ sessionID: "ses_detached", messageID: "msg_1" })
  const request = { actor: { sessionID: "ses_detached", directory: folder }, modelReference: snapshot.model.reference, messageID: "msg_1", signal: t.signal }
  const ticket = await scheduler.acquire(request)
  await endReview(store, task.id)
  await assert.rejects(scheduler.dispatch(ticket), /Invalid generation job record/)
  await assert.rejects(scheduler.acquire(request), /not its task's active review/)
})

test("a detached reviewer's job generates only as its review's bound input with that input's fixed deadline", async (t) => {
  const { activeReview, boundInput } = await import("./fixtures/team-review.js")
  const { store, folder, snapshot, reviewID } = await activeReview(t)
  const scheduler = await createTeamScheduler({ workspace: store.workspace, configuredLanes: [{ main: true, reference: "lan/glm", provider: snapshot.model.provider, model: { slot: 0, id: "/weights/glm.gguf" } }], pollMs: 5 })
  await store.registerReviewer({ sessionID: "ses_detached", directory: folder, agent: "code-review" })
  const input = await boundInput(store, reviewID, "msg_1")
  await store.admitReviewerJob({ sessionID: "ses_detached", messageID: "msg_1" })
  const request = { actor: { sessionID: "ses_detached", directory: folder }, modelReference: snapshot.model.reference, messageID: "msg_1", signal: t.signal }
  const jobs = store.records(`reviewer-jobs/${createHash("sha256").update("ses_detached").digest("hex")}`)
  const name = `${createHash("sha256").update("msg_1").digest("hex")}.json`
  const job = await jobs.read(name)
  for (const [label, change] of [
    ["an earlier job deadline", () => store.withStoreLock(() => jobs.write(name, { ...job, deadlineAt: job.deadlineAt - 1 }))],
    ["an input rebound to another user", () => boundInput(store, reviewID, "msg_2")],
  ]) {
    await change()
    const ticket = await scheduler.acquire(request).catch((error) => error)
    if (!(ticket instanceof Error)) await assert.rejects(scheduler.dispatch(ticket), /Invalid generation job record/, label)
    else assert.match(ticket.message, /Invalid generation job record|bound input/, label)
    await store.withStoreLock(() => jobs.write(name, job))
    await boundInput(store, reviewID, "msg_1", { createdAt: input.createdAt, dispatchedAt: input.dispatchedAt, deadlineAt: input.deadlineAt })
    assert.equal((await scheduler.inspect(snapshot.model.lane)).leases.length, 0, `${label}: no lease is left behind`)
  }
  const ticket = await scheduler.acquire(request)
  await scheduler.dispatch(ticket)
})

// The reviewer's gateway runs its reply in extend mode (the inference team's contract, section 3.4): one
// reply may think past the input's frozen deadline while it holds to its contract.
test("a detached reviewer's request after a long extend think is admitted past its input's frozen deadline, by the credit the think earned", async (t) => {
  const { activeReview, boundInput } = await import("./fixtures/team-review.js")
  const { store, folder, snapshot, reviewID } = await activeReview(t)
  const review = await store.records("reviews").read(`${reviewID}.json`)
  await store.withStoreLock(() => store.records("reviews").write(`${reviewID}.json`, { ...review, sessionID: "ses_detached" }))
  const scheduler = await createTeamScheduler({ workspace: store.workspace, configuredLanes: [{ main: true, reference: "lan/glm", provider: snapshot.model.provider, model: { slot: 0, id: "/weights/glm.gguf" } }], pollMs: 5 })
  await store.registerReviewer({ sessionID: "ses_detached", directory: folder, agent: "code-review" })
  // Dispatched so long ago that its frozen deadline comes 300 ms from now.
  const dispatchedAt = Date.now() - snapshot.bounds.timeoutMs + 300
  await boundInput(store, reviewID, "msg_1", { createdAt: dispatchedAt - 10, dispatchedAt, deadlineAt: Math.min(review.taskDeadlineAt, dispatchedAt + snapshot.bounds.timeoutMs), digest: "f".repeat(64) })
  await store.admitReviewerJob({ sessionID: "ses_detached", messageID: "msg_1" })
  const headers = { "content-type": "text/event-stream", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.push = (text) => controller.enqueue(new TextEncoder().encode(text)) } }, { highWaterMark: 0 })
  const life = requestLifetime()
  life.sent("ses_detached", providerBounds({ kind: "nurel" }))
  const reader = life.answer(new Response(body, { headers }), { net: extendNet(new Headers(headers)), gateway: true }).body.getReader()
  for (let beat = 0; beat < 8; beat++) {
    feed.push(": keepalive\n\n")
    await reader.read()
    await delay(100)
  }
  feed.push("data: [DONE]\n\n")
  await reader.read()
  const request = { actor: { sessionID: "ses_detached", directory: folder }, modelReference: snapshot.model.reference, messageID: "msg_1", signal: t.signal }
  const ticket = await scheduler.acquire(request)
  assert.equal(await scheduler.dispatch(ticket), undefined, "admitted past the frozen deadline")
  await scheduler.finish(ticket, { finishReason: "stop" })
  const credit = await store.records("review-credits").read(`${reviewID}.json`)
  assert.ok(credit.ms >= 500, `about the reply's 800 ms (${credit.ms})`)
})
