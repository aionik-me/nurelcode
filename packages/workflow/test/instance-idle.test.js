import { test } from "node:test"
import assert from "node:assert/strict"
import { EngineError, instanceIdle, sessionStates } from "../src/engine/index.js"

test("instance idle requires a valid state map with no busy or retrying session", async () => {
  for (const [data, idle] of [[{}, true], [{ ses_main: { type: "idle" } }, true],
    [{ ses_main: { type: "busy" } }, false], [{ ses_main: { type: "retry" } }, false],
    [{ ses_main: { type: "idle" }, ses_other: { type: "busy" } }, false], [Object.create(null), true]])
    assert.equal(await instanceIdle({ session: { status: async () => ({ data }) } }), idle)
})

test("instance and selected-session reads share validation while retaining their own error operation", async () => {
  for (const [operation, read] of [["instance.idle", (client) => instanceIdle(client)], ["session.states", (client) => sessionStates(client, ["ses_main"])]]) {
    for (const data of [null, [], [{ type: "idle" }], 1, true, "unavailable", new Date(), new Map(),
      { "": { type: "idle" } }, { "ses\0main": { type: "idle" } }, { ses_main: null }, { ses_other: { type: "unavailable" } }])
      await assert.rejects(read({ session: { status: async () => ({ data }) } }),
        (error) => error instanceof EngineError && error.operation === operation && error.code === "invalid_response")
  }
  const cause = { name: "private dependency error" }
  await assert.rejects(instanceIdle({ session: { status: async () => ({ data: {}, error: cause, response: { status: 503 } }) } }),
    (error) => error.operation === "instance.idle" && error.code === "request_failed" && error.status === 503 && error.cause === cause)
  await assert.rejects(instanceIdle({}), { operation: "instance.idle", code: "unsupported_operation" })
})

test("instance idle captures scope and preserves cancellation before and after IO", async () => {
  const pending = Promise.withResolvers()
  const requests = []
  const controller = new AbortController()
  const reason = new Error("reload observer stopped")
  const options = { directory: "/original", signal: controller.signal }
  const result = instanceIdle({ session: { status: (request) => { requests.push(request); return pending.promise } } }, options)
  options.directory = "/changed"
  options.signal = undefined
  controller.abort(reason)
  pending.resolve({ data: {} })
  await assert.rejects(result, (error) => error.operation === "instance.idle" && error.code === "aborted" && error.cause === reason)
  assert.deepEqual(requests, [{ query: { directory: "/original" }, signal: controller.signal }])
  const client = { session: { status: () => assert.fail("the request must not start") } }
  await assert.rejects(instanceIdle(client, { signal: controller.signal }), (error) => error.code === "aborted" && error.cause === reason)
  await assert.rejects(instanceIdle(client, { directory: "bad\0path" }), { operation: "instance.idle", code: "invalid_input" })
})
