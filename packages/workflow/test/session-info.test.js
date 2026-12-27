import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { EngineError, tuiRuntime } from "../src/engine/ui.js"

function fixture(get) {
  const api = { app: { version: "1.19.4" }, keymap: {}, renderer: new EventEmitter(), client: { session: { get } } }
  return { api, rt: tuiRuntime(api) }
}

test("concurrent session metadata reads share only an in-flight immutable owned snapshot", async () => {
  const pending = Promise.withResolvers()
  const calls = []
  const context = fixture(function (input, options) {
    assert.equal(this, context.api.client.session)
    calls.push([input, options])
    return pending.promise
  })
  assert.deepEqual(calls, [], "constructing the adapter must not start a metadata read")
  const info = context.rt.sessions.info
  const first = info("chat-a")
  assert.equal(calls.length, 1, "metadata lookup must start without an extra microtask delay")
  assert.equal(info("chat-a"), first)
  await Promise.resolve()
  assert.deepEqual(calls, [[{ sessionID: "chat-a" }, undefined]])
  const native = { id: "chat-a", title: "First title", parentID: "chat-root", time: { created: 1, updated: 2 }, extra: { marker: true } }
  pending.resolve({ data: native })
  const value = await first
  assert.deepEqual(value, { id: "chat-a", title: "First title", parentID: "chat-root", updatedAt: 2 })
  assert.ok(Object.isFrozen(value))
  assert.throws(() => { value.title = "changed" }, TypeError)
  native.title = "New title"
  native.time.updated = 9
  assert.equal(value.title, "First title")
  assert.equal(value.updatedAt, 2)
  assert.deepEqual(await info("chat-a"), { id: "chat-a", title: "New title", parentID: "chat-root", updatedAt: 9 })
  assert.equal(calls.length, 2, "a settled read must never become a metadata cache")
  assert.equal((await import("../src/engine/index.js")).EngineError, EngineError)
})

test("metadata coalescing keeps directory scopes and empty directory values distinct", async () => {
  const calls = []
  const context = fixture((input) => {
    const pending = Promise.withResolvers()
    calls.push({ input, pending })
    return pending.promise
  })
  const reads = [undefined, "", "left", "right"].map((directory) => context.rt.sessions.info("chat-a", { directory }))
  assert.equal(context.rt.sessions.info("chat-a", { directory: "left" }), reads[2])
  await Promise.resolve()
  assert.deepEqual(calls.map((call) => call.input), [{ sessionID: "chat-a" }, { sessionID: "chat-a", directory: "" },
    { sessionID: "chat-a", directory: "left" }, { sessionID: "chat-a", directory: "right" }])
  calls.forEach((call) => call.pending.resolve({ data: { id: "chat-a", title: call.input.directory } }))
  await Promise.all(reads)
})

for (const [name, data] of [
  ["missing", undefined], ["wrong identity", { id: "chat-b" }], ["array", []], ["title", { id: "chat-a", title: 1 }],
  ["parent", { id: "chat-a", parentID: 1 }], ["time", { id: "chat-a", time: null }],
  ["nonfinite update", { id: "chat-a", time: { updated: Infinity } }], ["negative update", { id: "chat-a", time: { updated: -1 } }],
]) test(`session metadata rejects a malformed ${name} response`, async () => {
  const context = fixture(() => ({ data }))
  await assert.rejects(context.rt.sessions.info("chat-a"), (error) => error instanceof EngineError
    && error.code === "invalid_response" && error.operation === "session.info" && error.sessionID === "chat-a")
})

test("SDK failures stay typed with their opaque cause, and a failed shared read can be retried", async () => {
  const cause = { name: "FixtureFailure" }
  const calls = []
  const context = fixture((input) => {
    calls.push(input)
    return calls.length === 1 ? { error: cause, response: { status: 503 } } : { data: { id: "chat-a", parentID: null } }
  })
  const first = context.rt.sessions.info("chat-a")
  assert.equal(context.rt.sessions.info("chat-a"), first)
  await assert.rejects(first, (error) => error instanceof EngineError && error.code === "request_failed"
    && error.status === 503 && error.cause === cause)
  assert.deepEqual(await context.rt.sessions.info("chat-a"), { id: "chat-a", title: undefined, parentID: undefined, updatedAt: undefined })
  assert.equal(calls.length, 2)
})

test("missing sessions and synchronous SDK throws use the same owned error contract", async () => {
  const missing = fixture(() => ({ response: { status: 404 } }))
  await assert.rejects(missing.rt.sessions.info("chat-a"), (error) => error instanceof EngineError && error.code === "not_found" && error.status === 404)
  const cause = new Error("fixture SDK throw")
  const broken = fixture(() => { throw cause })
  await assert.rejects(broken.rt.sessions.info("chat-a"), (error) => error instanceof EngineError && error.code === "request_failed" && error.cause === cause)
  const wrapped = new Error("fixture wrapped missing", { cause: { status: 404, body: { name: "NotFoundError" } } })
  const strict = fixture(() => { throw wrapped })
  await assert.rejects(strict.rt.sessions.info("chat-a"), (error) => error instanceof EngineError
    && error.code === "not_found" && error.status === 404 && error.cause === wrapped)
})

test("invalid metadata requests reject before calling the SDK", async () => {
  const calls = []
  const context = fixture((input) => { calls.push(input) })
  for (const [id, options] of [[undefined], [null], [""], [42], ["chat-a", { directory: 4 }]])
    await assert.rejects(context.rt.sessions.info(id, options), (error) => error instanceof EngineError && error.code === "invalid_input")
  assert.deepEqual(calls, [])
})

test("a caller's cancellation cannot stop a shared signal-less metadata read", async () => {
  const calls = []
  const context = fixture((input, options) => {
    const pending = Promise.withResolvers()
    const abort = () => pending.reject(options.signal.reason)
    options?.signal.addEventListener("abort", abort, { once: true })
    calls.push({ input, options, pending })
    return pending.promise.finally(() => options?.signal.removeEventListener("abort", abort))
  })
  const controller = new AbortController()
  const first = context.rt.sessions.info("chat-a")
  assert.equal(context.rt.sessions.info("chat-a"), first)
  const independent = context.rt.sessions.info("chat-a", { signal: controller.signal })
  assert.notEqual(independent, first)
  await Promise.resolve()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].options.signal, controller.signal)
  const reason = new Error("fixture cancel")
  const rejected = assert.rejects(independent, (error) => error instanceof EngineError && error.code === "aborted" && error.cause === reason)
  controller.abort(reason)
  calls[0].pending.resolve({ data: { id: "chat-a" } })
  await rejected
  assert.equal((await first).id, "chat-a")
})

test("pre-aborted and abort-ignoring SDK reads never return metadata to the cancelled caller", async () => {
  const calls = []
  const pending = Promise.withResolvers()
  const context = fixture((input) => { calls.push(input); return pending.promise })
  const early = new AbortController()
  const reason = new Error("fixture early cancellation")
  early.abort(reason)
  await assert.rejects(context.rt.sessions.info("chat-a", { signal: early.signal }), (error) => error instanceof EngineError && error.code === "aborted" && error.cause === reason)
  assert.deepEqual(calls, [])
  const late = new AbortController()
  const request = context.rt.sessions.info("chat-a", { signal: late.signal })
  await Promise.resolve()
  late.abort(reason)
  pending.resolve({ data: { id: "chat-a" } })
  await assert.rejects(request, (error) => error instanceof EngineError && error.code === "aborted" && error.cause === reason)
})

test("metadata reads capture their caller's scope before an options object changes", async () => {
  const pending = Promise.withResolvers()
  const calls = []
  const context = fixture((input, options) => { calls.push([input, options]); return pending.promise })
  const original = new AbortController()
  const replacement = new AbortController()
  const options = { directory: "first", signal: original.signal }
  const request = context.rt.sessions.info("chat-a", options)
  options.directory = "second"
  options.signal = replacement.signal
  replacement.abort()
  pending.resolve({ data: { id: "chat-a" } })
  assert.equal((await request).id, "chat-a")
  assert.deepEqual(calls, [[{ sessionID: "chat-a", directory: "first" }, { signal: original.signal }]])
})

test("coalescing bookkeeping is bounded while excess requests still execute", async () => {
  const calls = []
  const context = fixture((input) => {
    const pending = Promise.withResolvers()
    calls.push({ input, pending })
    return pending.promise
  })
  const reads = Array.from({ length: 65 }, (_, index) => context.rt.sessions.info(`chat-${index}`))
  assert.equal(context.rt.sessions.info("chat-0"), reads[0])
  const overflow = context.rt.sessions.info("chat-64")
  assert.notEqual(overflow, reads[64])
  await Promise.resolve()
  assert.equal(calls.length, 66)
  calls.forEach((call) => call.pending.resolve({ data: { id: call.input.sessionID } }))
  await Promise.all([...reads, overflow])
})
