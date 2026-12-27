import { test } from "node:test"
import assert from "node:assert/strict"
import timers from "node:timers/promises"
import { CAPABILITIES, EVENTS, EXPECTATIONS, event, watchSessions } from "../src/engine/index.js"

// An injected SDK stream, backed by the real Web Streams implementation. No server,
// fetch replacement, runtime process or host event bus is involved in these contracts.
function stream(signal) {
  const state = { closed: false, controller: undefined }
  const close = () => {
    if (state.closed) return
    state.closed = true
    state.controller.close()
    signal.removeEventListener("abort", close)
  }
  const readable = new ReadableStream({ start(controller) { state.controller = controller } })
  signal.addEventListener("abort", close, { once: true })
  if (signal.aborted) close()
  return { stream: readable, push: (value) => state.controller.enqueue(value), close }
}

async function within(promise) {
  const controller = new AbortController()
  try {
    return await Promise.race([promise, timers.setTimeout(2000, undefined, { signal: controller.signal }).then(() => { throw new Error("Observer did not settle") })])
  } finally { controller.abort() }
}

const idle = (id) => ({ type: "session.idle", properties: { sessionID: id } })
const envelope = (directory, payload) => ({ directory, payload })

test("a stream watcher becomes ready after its first frame, before the selected session starts", async () => {
  const state = { feed: undefined }
  const watcher = watchSessions({ global: { event: async ({ signal }) => {
    state.feed = stream(signal)
    return state.feed
  } } }, new Set(), () => {}, undefined, { eventScope: "directory" })
  try {
    assert.equal(await Promise.race([watcher.ready, timers.setTimeout(0, "pending")]), "pending")
    state.feed.push(envelope("global", { type: "server.connected", properties: {} }))
    assert.equal(await within(watcher.ready), true)
  } finally { await watcher.dispose() }
})

test("disposal before the stream opens settles readiness as false", async () => {
  const watcher = watchSessions({ global: { event: () => new Promise(() => {}) } }, new Set(), () => {}, undefined, { eventScope: "directory" })
  await within(watcher.dispose())
  assert.equal(await within(watcher.ready), false)
})

test("session events normalize plugin, TUI and global envelopes without confusing message and session ids", () => {
  assert.equal(event({ event: idle("coder") }).kind, EVENTS.idle)
  assert.equal(event(idle("coder")).sessionID, "coder")
  const created = event(envelope("/worktrees/coder", { type: "session.created", properties: { info: { id: "coder", parentID: "main" } } }))
  assert.equal(created.sessionID, "coder")
  assert.equal(created.parentID, "main")
  assert.equal(created.directory, "/worktrees/coder")
  assert.equal(event({ type: "message.updated", properties: { info: { id: "message", sessionID: "coder" } } }).sessionID, "coder")
  assert.equal(event({ type: "message.part.updated", properties: { part: { id: "part", sessionID: "coder" } } }).sessionID, "coder")
  assert.deepEqual(event({ type: "session.status", properties: { sessionID: "coder", status: { type: "busy" } } }).status, { type: "busy" })
  for (const raw of [null, {}, { type: "toString" }, { type: "server.heartbeat" }, { type: {} }]) assert.equal(event(raw), undefined)
  assert.ok(EXPECTATIONS.events.includes("session.idle"))
  assert.equal(EXPECTATIONS.events.includes(EVENTS.disposed), CAPABILITIES.disposedEvent, "hooks() reads the disposed event where the runtime sends one")
  assert.ok(!EXPECTATIONS.eventStream.events.includes(EVENTS.disposed), "Instance teardown belongs to hooks, not session observers")
  assert.equal(EXPECTATIONS.eventStream.method, "global.event")
})

test("an explicitly global host bus filters sessions and unsubscribes on abort", async () => {
  const lifetime = new AbortController()
  const listeners = new Map()
  const seen = []
  const watcher = watchSessions({ global: { event() { assert.fail("Pinned hooks need no second stream") } } }, new Set(["main"]), (value) => seen.push(value.kind), lifetime.signal, {
    eventScope: "global",
    subscribe(type, listener) { listeners.set(type, listener); return () => listeners.delete(type) },
  })
  assert.deepEqual([...listeners.keys()], EXPECTATIONS.eventStream.events)
  assert.equal(listeners.has(EVENTS.disposed), false)
  await listeners.get("session.idle")(idle("other"))
  await listeners.get("session.idle")(idle("main"))
  assert.deepEqual(seen, [EVENTS.idle])
  lifetime.abort()
  assert.equal(listeners.size, 0)
  await watcher.event(idle("main"))
  assert.equal(seen.length, 1)
  await watcher.dispose()
  await watcher.dispose()
})

test("on a directory-scoped runtime a caller's own bus feeds it alone, with no global stream beside it", async () => {
  // The terminal UI's team view: a global stream would bring every agent's tokens into its thread.
  const listeners = new Map()
  const seen = []
  const watcher = watchSessions({ global: { event() { assert.fail("A caller with its own bus opens no global stream") } } }, new Set(["main"]), (value) => seen.push(value.sessionID), undefined, {
    eventScope: "directory",
    subscribe(type, listener) { listeners.set(type, listener); return () => listeners.delete(type) },
  })
  assert.equal(await within(watcher.ready), true)
  assert.deepEqual([...listeners.keys()], EXPECTATIONS.eventStream.events)
  await listeners.get("message.part.updated")({ type: "message.part.updated", properties: { part: { sessionID: "coder", type: "text" } } })
  await listeners.get("session.idle")(idle("main"))
  assert.deepEqual(seen, ["main"])
  await within(watcher.dispose())
  assert.equal(listeners.size, 0)
})

test("a failed local subscription releases subscriptions already installed", () => {
  const installed = new Set()
  assert.throws(() => watchSessions(undefined, new Set(), () => {}, undefined, { eventScope: "global", subscribe(type) {
    if (installed.size === 2) throw new Error("Host subscription unavailable")
    installed.add(type)
    return () => installed.delete(type)
  } }), /Host subscription unavailable/)
  assert.equal(installed.size, 0)
})

test("one failing host unsubscriber cannot prevent the other subscriptions closing", async () => {
  const released = []
  const lifetime = new AbortController()
  const watcher = watchSessions(undefined, new Set(), () => {}, lifetime.signal, { eventScope: "global", subscribe(type) { return () => {
    released.push(type)
    if (released.length === 1) throw new Error("Host bus already closed")
  } } })
  lifetime.abort()
  await watcher.dispose()
  assert.deepEqual(released, EXPECTATIONS.eventStream.events)
  assert.match(watcher.error.message, /Host bus already closed/)
})

test("directory-scoped hooks observe coder and reviewer worktrees through one filtered global stream", async (t) => {
  const connected = Promise.withResolvers()
  const observed = Promise.withResolvers()
  const seen = []
  const client = { global: { async event(options) {
    assert.equal(options.sseMaxRetryAttempts, 1)
    const connection = stream(options.signal)
    connected.resolve(connection)
    return connection
  } } }
  const watcher = watchSessions(client, new Set(["main", "coder", "reviewer"]), (value) => {
    seen.push([value.sessionID, value.kind, value.directory])
    if (seen.length === 2) observed.resolve()
  }, undefined, { eventScope: "directory", kinds: [EVENTS.idle, EVENTS.status] })
  t.after(() => watcher.dispose())
  const connection = await within(connected.promise)
  await watcher.event({ event: idle("coder") })
  assert.deepEqual(seen, [], "The directory hook cannot duplicate the global delivery")
  connection.push(envelope("/another-project", idle("stranger")))
  connection.push(envelope("/worktrees/coder", idle("coder")))
  connection.push(envelope("/reviews/reviewer", { type: "session.status", properties: { sessionID: "reviewer", status: { type: "idle" } } }))
  await within(observed.promise)
  assert.deepEqual(seen, [["coder", EVENTS.idle, "/worktrees/coder"], ["reviewer", EVENTS.status, "/reviews/reviewer"]])
})

test("a dynamic selection drops old sessions and includes a newly created child of the selected parent", async (t) => {
  const ids = new Set(["first"])
  const seen = []
  const watcher = watchSessions(undefined, async () => ids, (value) => seen.push(value.sessionID), undefined, { eventScope: "global" })
  t.after(() => watcher.dispose())
  await watcher.event(idle("first"))
  ids.delete("first")
  ids.add("second")
  await watcher.event(idle("first"))
  await watcher.event({ type: "session.created", properties: { info: { id: "child", parentID: "second" } } })
  await watcher.event(idle("second"))
  assert.deepEqual(seen, ["first", "child", "second"])
})

test("a selection lookup finishing after disposal cannot deliver a stale event", async () => {
  const selection = Promise.withResolvers()
  const started = Promise.withResolvers()
  const watcher = watchSessions(undefined, () => { started.resolve(); return selection.promise }, () => assert.fail("No late event after disposal"), undefined, { eventScope: "global" })
  const pending = watcher.event(idle("coder"))
  await within(started.promise)
  await within(watcher.dispose())
  selection.resolve(new Set(["coder"]))
  await within(pending)
})

test("global stream EOF reconnects and abort stops the active read and further reconnects", async () => {
  const lifetime = new AbortController()
  const received = Promise.withResolvers()
  const seen = []
  const calls = []
  const client = { global: { async event(options) {
    const connection = stream(options.signal)
    calls.push(options)
    connection.push(envelope("/coder", idle("coder")))
    if (calls.length === 1) connection.close()
    return connection
  } } }
  const watcher = watchSessions(client, new Set(["coder"]), (value) => {
    seen.push(value.sessionID)
    if (seen.length === 2) received.resolve()
  }, lifetime.signal, { eventScope: "directory", retryMs: 1 })
  await within(received.promise)
  lifetime.abort()
  await within(watcher.dispose())
  assert.deepEqual(seen, ["coder", "coder"])
  assert.equal(calls.length, 2)
  assert.ok(calls.every((options) => options.signal.aborted))
})

test("a failed global connection and an observer failure recover without abandoning later events", async (t) => {
  const recovered = Promise.withResolvers()
  const errors = []
  const seen = []
  const calls = []
  const client = { global: { async event(options) {
    calls.push(options)
    if (calls.length === 1) throw new Error("Connection lost")
    const connection = stream(options.signal)
    connection.push(idle("coder"))
    connection.push(idle("coder"))
    return connection
  } } }
  const watcher = watchSessions(client, new Set(["coder"]), () => {
    seen.push("coder")
    if (seen.length === 1) throw new Error("Observer failed once")
    recovered.resolve()
  }, undefined, { eventScope: "directory", retryMs: 1, onError: (error) => errors.push(error.message) })
  t.after(() => watcher.dispose())
  await within(recovered.promise)
  assert.equal(calls.length, 2)
  assert.deepEqual(seen, ["coder", "coder"])
  assert.deepEqual(errors, ["Connection lost", "Observer failed once"])
  assert.equal(watcher.error, undefined, "Receiving a later frame clears the stale stream error")
})

test("an already aborted watcher never subscribes or opens the SDK stream", async () => {
  const lifetime = new AbortController()
  lifetime.abort()
  for (const eventScope of ["global", "directory"]) {
    const watcher = watchSessions({ global: { event() { assert.fail("No stream after abort") } } }, new Set(), () => assert.fail("No delivery after abort"), lifetime.signal,
      { eventScope, subscribe() { assert.fail("No subscription after abort") } })
    await watcher.dispose()
  }
})

test("disposal remains bounded when a custom transport ignores cancellation during open or read", async () => {
  const opening = Promise.withResolvers()
  const opened = Promise.withResolvers()
  const watcher = watchSessions({ global: { event() { opening.resolve(); return opened.promise } } }, new Set(["coder"]), () => assert.fail("No late delivery"), undefined, { eventScope: "directory" })
  await within(opening.promise)
  await within(watcher.dispose())
  opened.resolve({ stream: { [Symbol.asyncIterator]() { assert.fail("No late stream subscription") } } })
  await timers.setImmediate()

  const reading = Promise.withResolvers()
  const state = { returned: false }
  const reader = watchSessions({ global: { event() { return { stream: { [Symbol.asyncIterator]() { return {
    next() { reading.resolve(); return new Promise(() => {}) },
    return() { state.returned = true; return new Promise(() => {}) },
  } } } } } } }, new Set(), () => assert.fail("No late read"), undefined, { eventScope: "directory" })
  await within(reading.promise)
  await within(reader.dispose())
  assert.equal(state.returned, true)
})
