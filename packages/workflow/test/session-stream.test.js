import { test } from "node:test"
import assert from "node:assert/strict"
import timers from "node:timers/promises"
import { watchSessions } from "../src/engine/index.js"

function transport(get) {
  return {
    _client: { getConfig: () => ({ fetch() { throw new Error("The SDK owns its configured fetch") } }), get },
    global: { event() { throw new Error("The legacy SSE helper must not replace the configured transport") } },
  }
}

function body() {
  const state = { controller: undefined, cancelled: 0 }
  return {
    state,
    readable: new ReadableStream({ start(controller) { state.controller = controller }, cancel() { state.cancelled++ } }),
    push(value) { state.controller.enqueue(new TextEncoder().encode(value)) },
  }
}

async function within(operation) {
  const controller = new AbortController()
  try {
    return await Promise.race([operation, timers.setTimeout(2000, undefined, { signal: controller.signal }).then(() => { throw new Error("The stream did not settle") })])
  } finally { controller.abort() }
}

test("the configured SDK transport carries chunked UTF-8 and multiline global SSE across directories", async (t) => {
  const feed = body()
  const requests = []
  const seen = []
  const received = Promise.withResolvers()
  const watcher = watchSessions(transport(async options => {
    requests.push(options)
    return { data: feed.readable }
  }), new Set(["coder"]), value => { seen.push(value); received.resolve() })
  t.after(() => watcher.dispose())
  await timers.setImmediate()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, "/global/event")
  assert.equal(requests[0].parseAs, "stream")
  assert.equal(requests[0].throwOnError, true)
  const bytes = new TextEncoder().encode(': heartbeat\r\n\r\ndata: {"directory":"/other","payload":{"type":"session.idle","properties":{"sessionID":"other"}}}\r\n\r\ndata: {"directory":"/coders/🦉",\r\ndata: "payload":{"type":"session.idle","properties":{"sessionID":"coder"}}}\r\n\r\n')
  for (let offset = 0; offset < bytes.length; offset += 7) feed.state.controller.enqueue(bytes.slice(offset, offset + 7))
  await within(received.promise)
  assert.equal(await within(watcher.ready), true)
  assert.deepEqual(seen.map(value => [value.sessionID, value.kind, value.directory]), [["coder", "idle", "/coders/🦉"]])
  await watcher.event({ type: "session.idle", properties: { sessionID: "coder" } })
  assert.equal(seen.length, 1, "The Instance hook cannot duplicate the global stream")
  await within(watcher.dispose())
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(feed.state.cancelled, 1)
})

test("malformed global SSE cancels its body and reconnects through the same configured transport", async (t) => {
  const feeds = []
  const errors = []
  const received = Promise.withResolvers()
  const watcher = watchSessions(transport(async () => {
    const feed = body()
    feeds.push(feed)
    feed.push(feeds.length === 1 ? "data: {broken}\n\n" : 'data: {"directory":"/coder","payload":{"type":"session.idle","properties":{"sessionID":"coder"}}}\n\n')
    return { data: feed.readable }
  }), new Set(["coder"]), value => received.resolve(value), undefined, { retryMs: 1, onError: error => errors.push(error) })
  t.after(() => watcher.dispose())
  assert.equal((await within(received.promise)).directory, "/coder")
  assert.equal(feeds.length, 2)
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof SyntaxError)
  assert.equal(feeds[0].state.cancelled, 1)
  await within(watcher.dispose())
  assert.equal(feeds[1].state.cancelled, 1)
})

test("disposal cancels a configured transport response that arrives after its request was aborted", async () => {
  const pending = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const feed = body()
  const watcher = watchSessions(transport(options => {
    entered.resolve(options)
    return pending.promise
  }), new Set(["coder"]), () => assert.fail("No event after disposal"))
  const request = await within(entered.promise)
  await within(watcher.dispose())
  assert.equal(request.signal.aborted, true)
  assert.equal(await within(watcher.ready), false)
  pending.resolve({ data: feed.readable })
  await timers.setImmediate()
  assert.equal(feed.state.cancelled, 1)
})
