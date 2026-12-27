import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import timers from "node:timers/promises"
import { loopbackAnswers } from "../src/app-view.js"
import { previewTransport } from "./fixtures/preview-transport.js"

test("loopback diagnostics read both HTTP status lines and release finite responses", async (t) => {
  const transport = previewTransport(t)
  const calls = []
  const result = await loopbackAnswers("http://localhost:45678/play?mode=preview", (options, callback) => {
    calls.push(options)
    return transport.get(options, callback)
  })
  assert.match(result, /127\.0\.0\.1:45678 gave HTTP 200; \[::1\]:45678 gave HTTP 200/)
  assert.deepEqual(calls.map((call) => [call.host, call.port, call.path]), [
    ["127.0.0.1", 45678, "/play?mode=preview"], ["::1", 45678, "/play?mode=preview"],
  ])
  assert.equal(transport.requests.every((request) => request.destroyed), true)
  assert.equal(transport.sockets.every((socket) => socket.destroyed), true)
})

for (const mode of ["silent", "partial", "connecting"]) test(`loopback diagnostic deadlines remain bounded for ${mode} responses`, { timeout: 5000 }, async (t) => {
  const transport = previewTransport(t, mode)
  const state = { settled: false }
  const pending = loopbackAnswers("http://localhost:45678/", transport.get).then((result) => { state.settled = true; return result })
  if (mode === "connecting") assert.equal(transport.sockets.every((socket) => socket.connecting), true)
  await timers.setTimeout(3500)
  const withinDeadline = state.settled
  await transport.dispose()
  const result = await pending
  assert.equal(withinDeadline, true, "activity cannot reset the total three-second deadline")
  assert.deepEqual(transport.sockets.map((socket) => socket.idleMs), [3000, 3000])
  if (mode === "partial") assert.equal(transport.sockets.every((socket) => socket.heartbeatCount > 0), true)
  assert.match(result, /127\.0\.0\.1:45678 gave no HTTP answer within 3 s; \[::1\]:45678 gave no HTTP answer within 3 s/)
  assert.equal(transport.requests.every((request) => request.destroyed), true)
  assert.equal(transport.sockets.every((socket) => socket.destroyed), true)
})

test("status-only loopback diagnostics release an unfinished response body", async (t) => {
  const transport = previewTransport(t, "stream")
  const result = await loopbackAnswers("http://localhost:45678/", transport.get)
  assert.match(result, /gave HTTP 200/)
  assert.equal(transport.requests.every((request) => request.destroyed), true)
  assert.equal(transport.sockets.every((socket) => socket.destroyed), true)
})

test("connection errors release diagnostic requests and preserve each loopback error", async (t) => {
  const transport = previewTransport(t, "error")
  const result = await loopbackAnswers("http://localhost:45678/", transport.get)
  assert.match(result, /127\.0\.0\.1:45678 gave ECONNREFUSED; \[::1\]:45678 gave ECONNREFUSED/)
  assert.equal(transport.requests.every((request) => request.destroyed), true)
  assert.equal(transport.sockets.every((socket) => socket.destroyed), true)
})

test("a failed diagnostic setup still settles and releases its other probe", { timeout: 5000 }, async (t) => {
  const transport = previewTransport(t, "silent")
  const result = await loopbackAnswers("http://localhost:45678/", (options, callback) => {
    if (options.host === "127.0.0.1") return transport.get(options, callback)
    const error = new Error("Private diagnostic setup failed")
    error.code = "EIO"
    throw error
  })
  assert.match(result, /127\.0\.0\.1:45678 gave no HTTP answer within 3 s; \[::1\]:45678 gave EIO/)
  assert.equal(transport.requests.length, 1)
  assert.equal(transport.requests[0].destroyed, true)
  assert.equal(transport.sockets[0].destroyed, true)
})

test("non-HTTP diagnostics give guidance without opening an HTTP request", async () => {
  assert.match(await loopbackAnswers("https://localhost/", () => assert.fail("no HTTP request for HTTPS")), /Check that the app is running/)
})

for (const mode of ["complete", "error"]) test(`finished ${mode} diagnostics leave no timer keeping an owned process alive`, async () => {
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { loopbackAnswers } from ${JSON.stringify(new URL("../src/app-view.js", import.meta.url).href)};
    import { previewTransport } from ${JSON.stringify(new URL("./fixtures/preview-transport.js", import.meta.url).href)};
    const cleanups = [];
    const transport = previewTransport({ after: callback => cleanups.push(callback) }, ${JSON.stringify(mode)});
    process.stdout.write(await loopbackAnswers("http://localhost:45678/", transport.get));
    for (const cleanup of cleanups) await cleanup();
  `], { timeout: 2000 })
  assert.match(result.stdout, mode === "complete" ? /HTTP 200/ : /ECONNREFUSED/)
})
