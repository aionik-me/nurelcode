import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { connectFetch } from "../src/nurel-leases.js"
import { generationFetch } from "../src/generation-runtime.js"
import { sendTimeouts } from "../src/engine/index.js"
import { modelFetch } from "../src/model-sync.js"
import { createTeamScheduler, teamFetch } from "../src/team-transport.js"
import { teamStore } from "../src/team-store.js"
import { loadRequestTiming, timingStore } from "../src/request-timing.js"
import { missionAgents, workLine } from "../src/ui/mission-model.js"
import { requestWaiting, watchRequestWait } from "../src/reply-lifetime.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { snapshot } from "./fixtures/team-snapshot.js"

async function setup(t, seconds, { teamRole, requestObject = false } = {}) {
  const gateway = await nurelGateway()
  t.after(() => gateway.close())
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-gateway-wait-")))
  // Timing diagnostics can still finish a rename after the response; let removal retry that overlap.
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const registry = path.join(directory, "workflow.json")
  const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "TEST_KEY", models: { main: { id: "@main" } } }
  await writeFile(registry, JSON.stringify({ providers: { gw: provider } }))
  const connection = connectFetch(fetch, { registry, provider: "gw", env: { TEST_KEY: gateway.key } })
  t.after(() => connection.release())
  const transport = await (async () => {
    if (!teamRole) return connection
    const store = await teamStore(directory)
    await store.registerCoordinator({ sessionID: "ses_main", directory })
    const frozen = snapshot(teamRole === "reviewer" ? "code-review" : "coder")
    frozen.role = teamRole
    frozen.model = { reference: "gw/main", providerID: "gw", alias: "main", upstreamID: "@main",
      destination: gateway.url, lane: new URL(gateway.url).host, provider }
    const actor = await (async () => {
      if (teamRole === "reviewer") {
        await store.registerReviewer({ sessionID: "ses_wait", directory, agent: frozen.agent, snapshot: frozen })
        await store.admitReviewerJob({ sessionID: "ses_wait", messageID: "msg_wait" })
        return directory
      }
      const task = await store.createTask({ snapshot: frozen, coordinator: { sessionID: "ses_main", directory },
        title: "Wait test", prompt: "Review the fixture", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
      await mkdir(task.worktree, { recursive: true })
      const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_wait" })
      await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
      return task.worktree
    })()
    const scheduler = await createTeamScheduler({ workspace: directory, configuredLanes: [
      { main: true, reference: "main/main", provider: { baseURL: "http://main.invalid/v1" }, model: { id: "main" } },
    ], pollMs: 5 })
    const routed = modelFetch(connection, { registry, provider: "gw", models: provider.models })
    const sending = teamFetch(sendTimeouts({ timeout: 5000 })(routed), scheduler, { directory: actor, requireNativeIdentity: true,
      nativeRequest: async () => ({ userID: "msg_wait", assistantID: "msg_wait_assistant" }) })
    t.after(() => sending.dispose())
    return sending
  })()
  gateway.reply((_entry, _response, refuse) => refuse(503, "queue_capacity", { headers: { "retry-after": String(seconds) } }))
  const waiting = Promise.withResolvers()
  const live = []
  const save = timingStore(directory)
  const send = generationFetch(transport, { "gw/main": { repetitionGuard: false } }, { onTiming: save,
    onLive: async (record) => { live.push(record); await save(record); if (record.live?.waiting) waiting.resolve(record) } })
  const cancel = new AbortController()
  t.after(() => cancel.abort())
  const init = { method: "POST", signal: cancel.signal,
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-generation": "gw/main", "x-nurel-agent": "nurel", "x-session-affinity": "ses_wait" },
    body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "ok" }] }) }
  if (teamRole) Object.assign(init.headers, { "x-nurel-agent": teamRole === "reviewer" ? "code-review" : "coder",
    "x-nurel-team-session": "ses_wait", "x-nurel-team-model": "gw/main", "x-nurel-team-user": "msg_wait" })
  const response = requestObject ? send(new Request(`${gateway.url}/v1/chat/completions`, init)) : send(`${gateway.url}/v1/chat/completions`, init)
  // Catch immediately too: an assertion may fail while cancellation tears down the held request.
  void response.catch(() => {})
  return { gateway, directory, waiting, response, cancel, send, init, live }
}

async function waitRecord(waiting) {
  const timer = { id: undefined }
  return Promise.race([waiting.promise, new Promise((resolve) => { timer.id = setTimeout(resolve, 1500) })]).finally(() => clearTimeout(timer.id))
}

async function cleared(directory, agent = "nurel") {
  const end = Date.now() + 1500
  while (Date.now() < end) {
    const record = await loadRequestTiming(directory, "ses_wait", agent, "gw/main")
    if (record && !record.live?.waiting) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

test("a capacity refusal reaches the visible agent card while it waits, then clears on success", { timeout: 6000 }, async (t) => {
  const run = await setup(t, 1)
  assert.ok(await waitRecord(run.waiting), "the request publishes a waiting snapshot before it is retried")
  const timing = await loadRequestTiming(run.directory, "ses_wait", "nurel", "gw/main")
  const [card] = missionAgents({ status: { main: { id: "nurel", enabled: true, status: "running" }, specialists: [] }, timings: { nurel: timing } })
  assert.equal(card.activity, "waiting")
  assert.match(workLine(card).text, /gateway.*full.*waiting/i)
  assert.match(workLine({ ...card, notice: "Earlier connection notice" }).text, /gateway.*full.*waiting/i)
  assert.equal(card.tps, undefined)
  const response = await run.response
  assert.equal(response.status, 200)
  await response.text()
  assert.ok(await cleared(run.directory), "the persisted wait clears after success")
  assert.equal(run.gateway.chats().length, 2)
})

test("Esc clears a full-gateway wait immediately and submits no retry", { timeout: 6000 }, async (t) => {
  const run = await setup(t, 60)
  assert.ok(await waitRecord(run.waiting), "the long wait is observable")
  run.cancel.abort(new DOMException("Esc", "AbortError"))
  await assert.rejects(run.response, (error) => error.name === "AbortError")
  assert.ok(await cleared(run.directory), "the persisted wait clears after cancellation")
  assert.equal(run.gateway.chats().length, 1)
})

for (const teamRole of ["coder", "reviewer"]) for (const cancelled of [false, true]) test(`${teamRole} waits survive team, timeout, model and Request wrappers and clear on ${cancelled ? "Esc" : "success"}`, { timeout: 8000 }, async (t) => {
  const run = await setup(t, cancelled ? 60 : 1, { teamRole, requestObject: true })
  assert.ok(await waitRecord(run.waiting), "the full agent transport publishes its wait")
  const agent = teamRole === "reviewer" ? "code-review" : "coder"
  const timing = await loadRequestTiming(run.directory, "ses_wait", agent, "gw/main")
  const card = missionAgents({ status: { main: { id: "nurel", status: "idle" },
    specialists: [{ id: agent, kind: "agent", role: teamRole, enabled: true, status: "running" }] },
    tasks: [{ id: "task_wait", agent: teamRole === "coder" ? agent : "another-coder", title: "Wait fixture",
      state: teamRole === "reviewer" ? "reviewing" : "running", ...(teamRole === "reviewer" ? { review: { agent, round: 1 } } : {}) }],
    timings: { [agent]: timing } }).find((card) => card.id === agent)
  assert.match(workLine(card).text, /gateway.*full.*waiting/i)
  if (cancelled) {
    run.cancel.abort(new DOMException("Esc", "AbortError"))
    await assert.rejects(run.response, { name: "AbortError" })
  }
  if (!cancelled) {
    const response = await run.response
    assert.equal(response.status, 200)
    await response.text()
  }
  assert.ok(await cleared(run.directory, agent))
  assert.equal(run.gateway.chats().length, cancelled ? 1 : 2)
})

test("cancelling a displayed wait clears it while a newer epoch is still reading its body", { timeout: 6000 }, async (t) => {
  const run = await setup(t, 60)
  assert.ok(await waitRecord(run.waiting))
  const cancel = new AbortController()
  t.after(() => cancel.abort())
  const newer = run.send(new Request(`${run.gateway.url}/v1/chat/completions`, { ...run.init, signal: cancel.signal,
    body: new ReadableStream(), duplex: "half" }))
  void newer.catch(() => {})
  run.cancel.abort(new DOMException("Esc", "AbortError"))
  await assert.rejects(run.response, { name: "AbortError" })
  assert.ok(await cleared(run.directory), "starting a newer epoch does not strand the previous request's waiting label")
  cancel.abort(new DOMException("Esc", "AbortError"))
  await assert.rejects(newer, { name: "AbortError" })
  assert.equal(run.gateway.chats().length, 1)
})

test("cancelling an older wait does not clear the newer request's displayed wait", { timeout: 6000 }, async (t) => {
  const run = await setup(t, 60)
  assert.ok(await waitRecord(run.waiting))
  const previous = (await loadRequestTiming(run.directory, "ses_wait", "nurel", "gw/main")).live.waiting
  run.gateway.reply((_entry, _response, refuse) => refuse(503, "queue_capacity", { headers: { "retry-after": "60" } }))
  const cancel = new AbortController()
  t.after(() => cancel.abort())
  const newer = run.send(`${run.gateway.url}/v1/chat/completions`, { ...run.init, signal: cancel.signal })
  void newer.catch(() => {})
  const end = Date.now() + 1500
  let current
  while (Date.now() < end) {
    current = (await loadRequestTiming(run.directory, "ses_wait", "nurel", "gw/main"))?.live?.waiting
    if (current?.since > previous.since) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(current?.since > previous.since, "the newer request has published its own waiting state")
  run.cancel.abort(new DOMException("Esc", "AbortError"))
  await assert.rejects(run.response, { name: "AbortError" })
  assert.deepEqual((await loadRequestTiming(run.directory, "ses_wait", "nurel", "gw/main")).live.waiting, current)
  cancel.abort(new DOMException("Esc", "AbortError"))
  await assert.rejects(newer, { name: "AbortError" })
  assert.ok(await cleared(run.directory))
})

test("cancelling an older wait does not overwrite the newer stream's live state", { timeout: 6000 }, async (t) => {
  const run = await setup(t, 60)
  assert.ok(await waitRecord(run.waiting))
  run.gateway.reply((entry, response) => run.gateway.extend(entry, response, {
    paceMs: 5, folds: [{ memory: "Keep these facts.", after: "Continue the review.", tokens: 100 }],
  }))
  const cancel = new AbortController()
  t.after(() => cancel.abort())
  const newer = await run.send(`${run.gateway.url}/v1/chat/completions`, { ...run.init, signal: cancel.signal })
  await newer.text()
  assert.equal(run.live.at(-1).live.waiting, undefined)
  const count = run.live.length
  run.cancel.abort(new DOMException("Esc", "AbortError"))
  await assert.rejects(run.response, { name: "AbortError" })
  assert.equal(run.live.length, count, "the retired request publishes no clear over the newer stream")
})

test("capacity notices belong to one request and a stopped observer hears nothing", () => {
  const first = {}
  const second = {}
  const seen = []
  const stop = watchRequestWait(first, (state) => seen.push(state))
  requestWaiting(second, { code: "queue_capacity" })
  assert.deepEqual(seen, [])
  requestWaiting(first, { code: "queue_capacity" })
  stop()
  requestWaiting(first, undefined)
  assert.deepEqual(seen, [{ code: "queue_capacity" }])
})

test("an expired wait snapshot does not leave the agent looking queued after a crash", () => {
  const [card] = missionAgents({ status: { main: { id: "nurel", enabled: true, status: "running" }, specialists: [] },
    timings: { nurel: { live: { at: Date.now() - 60000, waiting: { code: "queue_capacity", until: Date.now() - 3000 } } } } })
  assert.notEqual(card.activity, "waiting")
  assert.doesNotMatch(workLine(card).text, /gateway.*full/i)
})
