import { test } from "node:test"
import assert from "node:assert/strict"
import { EngineError, sessionStates } from "../src/engine/index.js"

test("server states are owned strings for the selected IDs, including validated omissions", async () => {
  const data = { ses_busy: { type: "busy", internal: {} }, ses_retry: { type: "retry", attempt: 3 }, ses_idle: { type: "idle" } }
  const result = await sessionStates({ session: { status: async () => ({ data }) } }, ["ses_busy", "ses_retry", "ses_idle", "ses_absent", "__proto__"])
  assert.deepEqual(Object.entries(result), [["ses_busy", "busy"], ["ses_retry", "retry"], ["ses_idle", "idle"], ["ses_absent", "idle"], ["__proto__", "idle"]])
  assert.equal(Object.getPrototypeOf(result), Object.prototype)
  assert.ok(Object.isFrozen(result))
  data.ses_busy.type = "idle"
  assert.equal(result.ses_busy, "busy")
  assert.throws(() => { result.ses_busy = "idle" }, TypeError)
})

test("server state requests capture IDs, directory and cancellation before IO, without caching answers", async () => {
  const pending = Promise.withResolvers()
  const calls = []
  const ids = ["ses_main", "ses_main"]
  const options = { directory: "/first", signal: new AbortController().signal }
  const client = { session: { status: async (request) => { calls.push(request); return pending.promise } } }
  const result = sessionStates(client, ids, options)
  ids.push("ses_later")
  options.directory = "/later"
  const signal = options.signal
  options.signal = new AbortController().signal
  pending.resolve({ data: {} })
  assert.deepEqual(await result, { ses_main: "idle" })
  assert.deepEqual(calls[0], { query: { directory: "/first" }, signal })
  await sessionStates(client, ["ses_main"], options)
  assert.equal(calls.length, 2)
})

test("invalid server state requests and empty selections do not issue an SDK read", async () => {
  const client = { session: { status: () => assert.fail("no request is allowed") } }
  for (const ids of [undefined, "ses_main", [null], [""], ["ses\0main"], Array(1)])
    await assert.rejects(sessionStates(client, ids), { name: "EngineError", operation: "session.states", code: "invalid_input" })
  for (const directory of [0, "bad\0directory"])
    await assert.rejects(sessionStates(client, ["ses_main"], { directory }), { code: "invalid_input" })
  assert.deepEqual(await sessionStates(client, []), {})
  await assert.rejects(sessionStates({}, ["ses_main"]), { code: "unsupported_operation" })
})

test("failed and malformed server state responses never establish idle", async () => {
  for (const reply of [undefined, {}, { error: { message: "unavailable" } }, { data: {}, response: { status: 503 } },
    ...[null, [], "unavailable", { ses_main: null }, { ses_main: {} }, { ses_other: { type: "unavailable" } }].map((data) => ({ data }))])
    await assert.rejects(sessionStates({ session: { status: async () => reply } }, ["ses_main"]),
      (error) => error instanceof EngineError && error.operation === "session.states" && ["invalid_response", "request_failed"].includes(error.code))
  const cause = new Error("private dependency failure")
  await assert.rejects(sessionStates({ session: { status() { throw cause } } }, ["ses_main"]),
    (error) => error.code === "request_failed" && error.cause === cause)
})

test("cancellation wins before a server read starts and after an SDK answer arrives", async () => {
  const stopped = new AbortController()
  const reason = new Error("caller stopped")
  stopped.abort(reason)
  await assert.rejects(sessionStates({ session: { status: () => assert.fail("a pre-aborted read cannot start") } }, ["ses_main"], { signal: stopped.signal }),
    (error) => error.code === "aborted" && error.cause === reason)
  const controller = new AbortController()
  const pending = Promise.withResolvers()
  const result = sessionStates({ session: { status: () => pending.promise } }, ["ses_main"], { signal: controller.signal })
  controller.abort(reason)
  pending.resolve({ data: {} })
  await assert.rejects(result, (error) => error.code === "aborted" && error.cause === reason)
})
