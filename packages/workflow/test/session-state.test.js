import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, getEventListeners } from "node:events"
import { createHook } from "node:async_hooks"
import { open } from "node:fs/promises"
import { runtimeBytes } from "./test-runtime.js"
import { EngineError, tuiRuntime, TUI_EXPECTATIONS, TUI_PROFILES } from "../src/engine/ui.js"
import { interruptionStep, workflowStatus } from "../src/status.js"
import { restartPlan } from "../src/ui/restart-model.js"
import { watchState } from "../src/ui/watch-model.js"
import { RUNTIME_SESSION_STATE, nativeReadiness, nativeTuiState } from "./fixtures/runtime-session-state.js"

function fixture(status = () => ({ data: {} })) {
  const sync = { ready: false, path: { directory: "/project" }, data: { config: { model: "fx/local" }, session: [{ id: "chat", directory: "/project" }], session_status: {} } }
  sync.session = { get: (id) => sync.data.session.find((session) => session.id === id) }
  const calls = []
  const events = new EventEmitter()
  const api = { app: { version: "1.19.4" }, keymap: {}, renderer: new EventEmitter(), state: nativeTuiState(sync),
    event: { on: (name, listener) => { events.on(name, listener); return () => events.off(name, listener) } },
    client: { session: { status(input, options) { calls.push({ input, options }); return status(input, options) } } } }
  return { sync, api, calls, events, rt: tuiRuntime(api) }
}

function observe(t, current) {
  const changed = Promise.withResolvers()
  const changes = []
  const stop = current.rt.sessions.observe((error) => { changes.push(error); changed.resolve(error) })
  t.after(stop)
  return { changed: changed.promise, changes, stop }
}

const PINNED = runtimeBytes()
test("the runtime admission contract probes the startup status reader", () => {
  const current = fixture()
  const profile = TUI_PROFILES["1.19"]
  assert.ok(TUI_EXPECTATIONS.members(profile).includes("client.session.status"))
  assert.ok(!TUI_EXPECTATIONS.missing(current.api, profile).includes("client.session.status"))
  delete current.api.client.session.status
  assert.ok(TUI_EXPECTATIONS.missing(current.api, profile).includes("client.session.status"))
})

test("the session-state fixture is the exact pinned status service and TUI state facade", { skip: !PINNED && "the pinned runtime is not installed (./setup.sh)" }, async () => {
  assert.ok(RUNTIME_SESSION_STATE, `no pinned runtime windows for ${process.platform}-${process.arch}`)
  const binary = await open(PINNED)
  try {
    for (const window of RUNTIME_SESSION_STATE) {
      const bytes = Buffer.alloc(Buffer.byteLength(window.source))
      await binary.read(bytes, 0, bytes.length, window.offset)
      assert.equal(bytes.toString(), window.source, window.name)
    }
  } finally { await binary.close() }
})

test("live session state is lazy, detached, owned, and follows status and host replacements", () => {
  const current = fixture()
  const seen = { reads: 0, host: current.api.state }
  Object.defineProperty(current.api, "state", { get: () => { seen.reads++; return seen.host } })
  const rt = tuiRuntime(current.api)
  assert.equal(seen.reads, 0)
  const state = rt.sessions.state
  const raw = { type: "retry", attempt: 4, next: 123, message: "native metadata", extra: {} }
  current.sync.data.session_status.chat = raw
  const previous = state("chat")
  assert.equal(previous, "retry")
  assert.equal(typeof previous, "string", "no native record or nested object escapes")
  raw.type = "busy"
  assert.equal(state("chat"), "busy")
  assert.equal(previous, "retry")
  const replacement = fixture()
  replacement.sync.data.session_status.chat = { type: "idle" }
  seen.host = replacement.api.state
  assert.equal(state("chat"), "idle")
  assert.equal(seen.reads, 3, "one current host snapshot per read, with no cached status")
})

for (const state of ["busy", "retry", "idle"]) test(`an explicit native ${state} state does not require bootstrap or a local metadata record`, () => {
  const current = fixture()
  current.sync.data.session = []
  current.sync.data.session_status.chat = { type: state }
  assert.equal(current.rt.sessions.state("chat"), state)
})

test("an omitted idle entry needs a completed status sample for a known session in the same directory", async (t) => {
  const current = fixture()
  assert.equal(current.rt.sessions.state("chat"), "unknown", "without a completed sample nothing proves idle")
  current.sync.ready = true
  assert.equal(current.rt.sessions.state("chat"), "unknown", "native ready is not sample completion")
  assert.equal(current.calls.length, 0, "an unobserved state read starts no request")
  const watch = observe(t, current)
  assert.equal(current.rt.sessions.state("chat"), "unknown")
  assert.equal(await watch.changed, undefined)
  assert.equal(current.rt.sessions.state("chat"), "idle", "native active-map snapshots omit idle sessions")
  assert.deepEqual(current.calls.map((call) => call.input), [{ directory: "/project" }])
  assert.equal(current.rt.sessions.state("unloaded"), "unknown", "an unknown session is not proved idle")
  current.sync.data.session[0].directory = "/other-worktree"
  assert.equal(current.rt.sessions.state("chat"), "unknown", "local status absence cannot stop another directory's session")
  current.sync.data.session[0].directory = undefined
  current.sync.path.directory = undefined
  assert.equal(current.rt.sessions.state("chat"), "unknown", "two absent scope fields cannot prove matching scope")
})

for (const [name, options, status] of [["partial bootstrap", {}, "partial"], ["fast startup", { skipInitialLoading: true }, "loading"]])
  test(`${name}: the native ready flag cannot prove that the active-status snapshot is complete`, async (t) => {
    const response = Promise.withResolvers()
    const current = fixture(() => response.promise)
    const watch = observe(t, current)
    const readiness = nativeReadiness(options, { status })
    Object.defineProperty(current.sync, "ready", { get: () => readiness.ready })
    assert.equal(current.api.state.ready, true, "the exact native getter says ready before the status request completes")
    assert.equal(current.rt.sessions.state("chat"), "unknown", "an in-flight active-status snapshot cannot prove an existing session is idle")
    response.resolve({ data: {} })
    await watch.changed
    assert.equal(current.rt.sessions.state("chat"), "idle", "the completed response supplies the missing authority")
  })

for (const value of [null, [], "idle", { type: "future-state" }, { type: null }]) test(`a malformed or future native status ${JSON.stringify(value)} stays unknown`, () => {
  const current = fixture()
  current.sync.ready = true
  current.sync.data.session_status.chat = value
  assert.equal(current.rt.sessions.state("chat"), "unknown", "only an absent entry has the native idle inference")
})

test("missing session states share one status read, own its values, and never poll per render", async (t) => {
  const result = Promise.withResolvers()
  const current = fixture(() => result.promise)
  current.sync.data.session.push({ id: "child", directory: "/project" })
  const watch = observe(t, current)
  for (let n = 0; n < 100; n++) {
    assert.equal(current.rt.sessions.state("chat"), "unknown")
    assert.equal(current.rt.sessions.state("child"), "unknown")
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.calls.length, 1)
  const data = { child: { type: "retry", attempt: 2, next: 456, message: "native detail", extra: {} } }
  result.resolve({ data })
  await watch.changed
  data.child.type = "busy"
  for (let n = 0; n < 100; n++) {
    assert.equal(current.rt.sessions.state("chat"), "idle")
    assert.equal(current.rt.sessions.state("child"), "retry", "a mutable SDK record cannot change the owned result")
  }
  assert.equal(current.calls.length, 1)
  current.sync.data.session_status.chat = { type: "busy" }
  assert.equal(current.rt.sessions.state("chat"), "busy", "a newer native event overrides the sample")
  current.sync.data.session_status.chat = { type: "idle" }
  assert.equal(current.rt.sessions.state("chat"), "idle")
})

test("a loaded view larger than 512 sessions settles without evicting itself into repeated status reads", async (t) => {
  const current = fixture()
  current.sync.data.session = Array.from({ length: 513 }, (_, at) => ({ id: `chat-${at}`, directory: "/project" }))
  const complete = Promise.withResolvers()
  const observed = { renders: 0 }
  const render = () => {
    const states = current.sync.data.session.map((session) => current.rt.sessions.state(session.id))
    observed.renders++
    if (states.every((state) => state === "idle") || observed.renders === 20) { stop(); complete.resolve(states) }
  }
  const stop = current.rt.sessions.observe(render)
  t.after(stop)
  render()
  assert.deepEqual(await complete.promise, Array.from({ length: 513 }, () => "idle"))
  assert.equal(current.calls.length, 9, "64 newly needed sessions share each bounded batch")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.calls.length, 9)
})

test("a replaced metadata object cannot inherit its earlier object's pending sample", async (t) => {
  const first = Promise.withResolvers()
  const requests = { count: 0 }
  const current = fixture(() => ++requests.count === 1 ? first.promise : { data: {} })
  const watch = observe(t, current)
  current.rt.sessions.state("chat")
  await new Promise((resolve) => setImmediate(resolve))
  current.sync.data.session[0] = { id: "chat", directory: "/project" }
  first.resolve({ data: { chat: { type: "busy" } } })
  await watch.changed
  assert.equal(current.rt.sessions.state("chat"), "unknown")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.rt.sessions.state("chat"), "idle")
  assert.equal(current.calls.length, 2)
})

for (const [name, reply, code] of [
  ["HTTP failure", { error: { message: "private native error" }, response: { status: 503 } }, "request_failed"],
  ["missing data", {}, "invalid_response"],
  ["array", { data: [] }, "invalid_response"],
  ["wrong envelope", { data: { message: "not a status map" } }, "invalid_response"],
  ["future status", { data: { other: { type: "future-state" } } }, "invalid_response"],
]) test(`a ${name} cannot make omitted sessions idle or create a request loop`, async (t) => {
  const current = fixture(() => reply)
  const watch = observe(t, current)
  current.rt.sessions.state("chat")
  const error = await watch.changed
  assert.ok(error instanceof EngineError)
  assert.equal(error.code, code)
  assert.equal(error.operation, "session.state")
  for (let n = 0; n < 100; n++) assert.equal(current.rt.sessions.state("chat"), "unknown")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.calls.length, 1)
})

for (const failure of [{ status: 503 }, { response: { status: 503 } }, { cause: { status: 503 } }])
  test(`a throwing status client preserves its HTTP status from ${Object.keys(failure)[0]}`, async (t) => {
    const current = fixture(() => Promise.reject(Object.assign(new Error("owned unavailable"), failure)))
    const watch = observe(t, current)
    current.rt.sessions.state("chat")
    const error = await watch.changed
    assert.ok(error instanceof EngineError)
    assert.equal(error.code, "request_failed")
    assert.equal(error.status, 503)
    assert.equal(current.rt.sessions.state("chat"), "unknown")
    assert.equal(current.calls.length, 1)
  })

test("sampling waits for the harness's answered boundary rather than the native fast-ready flag", async (t) => {
  const current = fixture()
  current.sync.data.config = {}
  current.sync.ready = true
  const watch = observe(t, current)
  assert.equal(current.rt.sessions.state("chat"), "unknown")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.calls.length, 0)
  current.sync.data.config = { model: "fx/local" }
  current.rt.sessions.state("chat")
  await watch.changed
  assert.equal(current.rt.sessions.state("chat"), "idle")
})

test("a host/client replacement cancels its sample, and an abort-ignoring old answer cannot overwrite the new one", async (t) => {
  const response = Promise.withResolvers()
  const current = fixture(() => response.promise)
  const watch = observe(t, current)
  current.rt.sessions.state("chat")
  await new Promise((resolve) => setImmediate(resolve))
  const signal = current.calls[0].options.signal
  const replacement = fixture()
  current.api.state = replacement.api.state
  current.api.client = replacement.api.client
  current.rt.sessions.state("chat")
  assert.equal(signal.aborted, true)
  await watch.changed
  response.resolve({ data: { chat: { type: "busy" } } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.rt.sessions.state("chat"), "idle")
  assert.equal(watch.changes.length, 1, "only the current context publishes")
  assert.equal(getEventListeners(signal, "abort").length, 0)
})

test("a directory move cancels the old sample even when the new native state is already positive", async (t) => {
  const response = Promise.withResolvers()
  const current = fixture(() => response.promise)
  const watch = observe(t, current)
  current.rt.sessions.state("chat")
  await new Promise((resolve) => setImmediate(resolve))
  const signal = current.calls[0].options.signal
  current.sync.path.directory = "/other"
  current.sync.data.session_status.chat = { type: "busy" }
  assert.equal(current.rt.sessions.state("chat"), "busy")
  assert.equal(signal.aborted, true)
  response.resolve({ data: {} })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(watch.changes, [])
})

test("observers own cancellation independently and an unobserved queued sample never dispatches", async (t) => {
  const current = fixture()
  const callback = () => {}
  const first = current.rt.sessions.observe(callback)
  const second = observe(t, current)
  current.rt.sessions.state("chat")
  first()
  await second.changed
  assert.equal(current.calls.length, 1)
  second.stop()
  assert.equal(current.events.listenerCount("server.connected"), 0)
  const queued = fixture()
  const stop = queued.rt.sessions.observe(callback)
  queued.rt.sessions.state("chat")
  stop()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(queued.calls.length, 0)
  assert.equal(queued.rt.sessions.state("chat"), "unknown")
})

test("a runtime reconnect discards an old failed sample and permits one fresh metadata read", async (t) => {
  const response = { value: { error: new Error("fixture disconnected") } }
  const current = fixture(() => response.value)
  const watch = observe(t, current)
  current.rt.sessions.state("chat")
  await watch.changed
  assert.equal(current.rt.sessions.state("chat"), "unknown")
  assert.equal(current.events.listenerCount("server.connected"), 1)
  response.value = { data: {} }
  current.events.emit("server.connected", { type: "server.connected", properties: {} })
  assert.equal(current.rt.sessions.state("chat"), "unknown")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(current.rt.sessions.state("chat"), "idle")
  assert.equal(current.calls.length, 2)
  watch.stop()
  assert.equal(current.events.listenerCount("server.connected"), 0)
})

test("a client that ignores abort is still bounded and leaves no owned timer or abort listener", { timeout: 8000 }, async (t) => {
  const current = fixture(() => new Promise(() => {}))
  const watch = observe(t, current)
  const timers = new Set()
  const alive = setInterval(() => {}, 1000)
  const hook = createHook({ init(id, type) { if (type === "Timeout") timers.add(id) }, destroy(id) { timers.delete(id) } })
  t.after(() => { hook.disable(); clearInterval(alive) })
  hook.enable()
  current.rt.sessions.state("chat")
  const error = await watch.changed
  watch.stop()
  for (let n = 0; n < 3; n++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(error.cause.name, "TimeoutError")
  assert.equal(getEventListeners(current.calls[0].options.signal, "abort").length, 0)
  assert.equal(timers.size, 0)
  assert.equal(current.rt.sessions.state("chat"), "unknown")
})

test("invalid IDs and an unavailable host API stay unknown without a server request", () => {
  const current = fixture()
  for (const id of [undefined, null, "", 4]) assert.equal(current.rt.sessions.state(id), "unknown")
  current.api.state = { ready: true, path: { directory: "/project" }, session: { get: () => ({ id: "chat", directory: "/project" }) } }
  assert.equal(current.rt.sessions.state("chat"), "unknown", "a missing status API is no empty active-map snapshot")
})

test("main's turn a quit, a crash or a host's restart cut short is interrupted, with when and why; the user's own stop is not", () => {
  const roster = { main: { id: "nurel" }, specialists: [] }
  const at = new Date(2026, 10, 2, 14, 5).getTime()
  const asked = { info: { id: "msg_user", role: "user", agent: "nurel", time: { created: at - 60000 } }, parts: [{ type: "text", text: "Ship it" }] }
  const reply = (info, parts = []) => ({ info: { id: "msg_reply", role: "assistant", agent: "nurel", time: { created: at - 30000 }, ...info }, parts })
  const main = (recent, extra = {}) => workflowStatus(roster, { sessionID: "chat", sessionStatus: "idle", recent, ...extra }).main
  const stopped = main([asked, reply({ time: { created: at - 30000, completed: at }, error: { name: "MessageAbortedError", data: { message: "Aborted" } } })])
  assert.equal(stopped.status, "interrupted")
  assert.deepEqual(stopped.interrupted, { messageID: "msg_reply", at, kind: "stopped", clock: "14:05", why: "it was stopped while it ran" })
  assert.equal(stopped.detail, "Main's last turn was interrupted at 14:05 (it was stopped while it ran): it waits for you to resume it.")
  // Killed: no end recorded, the tool call it ran still running; when is its last part's time.
  const killed = main([asked, reply({}, [{ type: "tool", tool: "bash", state: { status: "running", time: { start: at } } }])])
  assert.deepEqual([killed.status, killed.interrupted.kind, killed.interrupted.clock, killed.interrupted.why], ["interrupted", "ended", "14:05", "NurelCode ended while it ran"])
  assert.equal(main([asked, reply({ time: { created: at - 30000, completed: at }, error: { name: "MessageAbortedError" } })], { seen: new Set(["msg_reply"]) }).status, "idle",
    "a stop this UI saw the server outlive was the user's own")
  assert.equal(main([asked, reply({ time: { created: at - 30000, completed: at }, finish: "stop" })]).status, "idle", "a finished turn")
  assert.equal(main([asked, reply({ time: { created: at - 30000, completed: at }, error: { name: "APIError", data: { message: "down" } } })]).status, "idle", "a failed one is no interruption")
  assert.equal(main([asked]).status, "idle", "a message without a reply started no turn")
  assert.equal(workflowStatus(roster, { sessionID: "chat", sessionStatus: "busy", recent: [asked, reply({})] }).main.status, "running", "a turn that runs")
})

test("a stop the UI watched happen is checked before anything tells or resumes it, even when interrupted turns resume by themselves", () => {
  const turn = { messageID: "msg_reply", at: 1, kind: "stopped", clock: "14:05", why: "it was stopped while it ran" }
  // Esc: the abort and the idle state arrive in one update, while the UI watched the turn run.
  assert.equal(interruptionStep({ before: "busy", now: "idle", turn, told: false, auto: true }), "watch")
  assert.equal(interruptionStep({ before: "retry", now: "idle", turn, told: false, auto: true }), "watch")
  // Checked: the user's own stop is held back from then on (src/status.js interruptedTurn's seen), so no turn.
  assert.equal(interruptionStep({ before: "idle", now: "idle", turn: undefined, told: false, auto: true }), undefined)
  // Found on attach, or after a stop the server did not outlive.
  assert.equal(interruptionStep({ before: undefined, now: "idle", turn, told: false, auto: true }), "resume")
  assert.equal(interruptionStep({ before: "idle", now: "idle", turn, told: false, auto: false }), "tell")
  assert.equal(interruptionStep({ before: "idle", now: "idle", turn, told: true, auto: true }), undefined, "once")
})

test("workflow status keeps unknown distinct from idle and preserves known main and child states", () => {
  const roster = { main: { id: "nurel" }, specialists: [{ id: "helper", enabled: true, kind: "agent" }] }
  assert.equal(workflowStatus(roster, {}).main.status, "idle", "no conversation is open")
  assert.equal(workflowStatus(roster, { sessionID: "chat" }).main.status, "status unknown")
  assert.equal(workflowStatus(roster, { sessionID: "chat", sessionStatus: "unknown" }).main.status, "status unknown")
  for (const [state, shown] of [["busy", "running"], ["retry", "retrying"], ["idle", "idle"]])
    assert.equal(workflowStatus(roster, { sessionID: "chat", sessionStatus: state }).main.status, shown)
  const part = { type: "tool", tool: "task", state: { status: "completed", input: { subagent_type: "helper" }, metadata: { sessionId: "child" } } }
  const view = (status, child) => workflowStatus(roster, { sessionStatus: "idle", parts: [{ ...part, state: { ...part.state, status } }], childStatuses: { child } }).specialists[0].status
  assert.equal(view("completed", "unknown"), "status unknown", "the launch call ending is not proof its child ended")
  assert.equal(view("running", "unknown"), "status unknown", "an idle parent cannot prove an unobserved child was interrupted")
  assert.equal(view("completed", "idle"), "done")
  assert.equal(view("running", "idle"), "interrupted")
  assert.equal(view("completed", "busy"), "running")
  assert.equal(view("completed", "retry"), "retrying")
})

test("a local unknown state cannot make a live view idle from an earlier completed reply", async (t) => {
  const current = fixture()
  const previous = [{ info: { role: "assistant", time: { completed: 5 } } }]
  assert.equal(watchState(previous, current.rt.sessions.state("chat")), "unknown")
  current.sync.ready = true
  const watch = observe(t, current)
  assert.equal(watchState(previous, current.rt.sessions.state("chat")), "unknown")
  await watch.changed
  assert.equal(watchState(previous, current.rt.sessions.state("chat")), "idle")
  assert.equal(watchState(previous, undefined), "idle", "a remote snapshot without a local state keeps its existing transcript fallback")
})

for (const kind of ["main", "chat", "helper"]) test(`restart with unknown ${kind} state remains available with its existing confirmation`, () => {
  const card = { id: "nurel", title: "Main" }
  const target = { kind, sessionID: "chat" }
  const plan = restartPlan({ card, target, busy: false, status: "unknown", owner: "nurel", leads: ["nurel"] })
  assert.equal(plan.abort, "chat")
  assert.match(plan.confirm, /cannot tell whether.*still running/i)
  assert.equal(plan.refusal, undefined, "missing status must not claim that the turn is stopped and ready")
  assert.match(restartPlan({ card, target, busy: false, status: "idle" }).refusal, /no turn running/)
  assert.match(restartPlan({ card, target: { kind }, status: "unknown" }).refusal, /no (?:chat|turn)/i)
})

test("a fresh server read releases a spoken turn despite stale busy and a working sibling", async t => {
  const { sendVoiceTurn, converse } = await import("../src/voice/conversation.js")
  for (const explicit of [false, true]) {
    const current = fixture(() => ({ data: { sibling: { type: "busy" }, ...(explicit && { chat: { type: "idle" } }) } }))
    const sessions = current.rt.sessions
    current.sync.data.message = { chat: [{ id: "previous", role: "assistant", finish: "stop", time: { completed: 10 } }] }
    current.sync.data.session_status = { chat: { type: "busy" }, sibling: { type: "busy" } }
    const watch = observe(t, current)
    const sent = []
    current.api.client.session.promptAsync = async request => { sent.push(request); return {} }
    const signal = AbortSignal.timeout(2000)
    const ready = () => true
    assert.equal(sessions.state("chat"), "busy")
    await converse({ signal, ready, show() {}, acknowledgments: false,
      audio: { listen: () => sent.length ? undefined : Buffer.alloc(44), play() {}, close() {} },
      speech: { transcribe: () => "Can you hear me?", reply: text => text },
      send: text => sendVoiceTurn({ signal, ready, sessions, owner: "chat", text, leadOf: () => ({ agent: "nurel" }),
        waiting: () => assert.fail("idle was held") }),
      answer: receipt => { assert.equal(receipt, sent[0].messageID); return "Yes." },
    })
    assert.equal(sent.length, 1)
    assert.equal(sessions.state("chat"), "idle")
    assert.equal(sessions.state("sibling"), "busy")
    assert.equal(watch.changes.length, 1)
    current.events.emit("session.status", { properties: { sessionID: "chat", status: { type: "busy" } } })
    assert.equal(sessions.state("chat"), "busy")
  }
})

test("a newer message, status event, reconnect or owner change invalidates an incoming idle read", async t => {
  for (const change of ["message", "status", "reconnect", "project", "cancel"]) {
    const response = Promise.withResolvers()
    const current = fixture(() => response.promise)
    current.sync.data.message = { chat: [] }
    current.sync.data.session_status.chat = { type: "busy" }
    observe(t, current)
    const stop = new AbortController()
    const read = current.rt.sessions.refreshState("chat", stop.signal)
    await new Promise(resolve => setImmediate(resolve))
    if (change === "message") current.sync.data.message.chat.push({ id: "new" })
    if (change === "status") current.events.emit("session.status", { properties: { sessionID: "chat" } })
    if (change === "reconnect") current.events.emit("server.connected")
    if (change === "project") current.sync.path.directory = "/another"
    if (change === "cancel") stop.abort()
    response.resolve({ data: {} })
    if (change === "cancel") await assert.rejects(read)
    else assert.equal(await read, "unknown", change)
    assert.equal(current.rt.sessions.state("chat"), "busy", change)
  }
})

test("auto-send waits through busy and retry, submits once and never sends on cancellation or unreadable status", async t => {
  const { sendVoiceTurn } = await import("../src/voice/conversation.js")
  const states = ["busy", "retry", "idle"]
  const current = fixture(() => ({ data: { chat: { type: states.shift() } } }))
  current.sync.data.message = { chat: [] }
  current.sync.data.session_status.chat = { type: "busy" }
  observe(t, current)
  const sent = []
  let notices = 0
  const options = { ready: () => true, sessions: current.rt.sessions, owner: "chat", text: "Is it ready?",
    leadOf: () => ({ agent: "nurel" }), waiting: () => { notices++ }, signal: AbortSignal.timeout(8000) }
  current.api.client.session.promptAsync = async request => { sent.push(request); return {} }
  const receipt = await sendVoiceTurn(options)
  assert.equal(receipt, sent[0].messageID)
  assert.equal(notices, 1)
  assert.equal(current.calls.length, 3)
  const cancel = new AbortController()
  states.push("busy", "unrecognized")
  await assert.rejects(sendVoiceTurn({ ...options, signal: cancel.signal, waiting: () => cancel.abort() }), { name: "AbortError" })
  await assert.rejects(sendVoiceTurn(options), /Nothing sent/)
  assert.equal(sent.length, 1)
})
