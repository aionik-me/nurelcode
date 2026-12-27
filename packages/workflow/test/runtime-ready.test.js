import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { runtimeReady } from "./fixtures/runtime-process.js"

test("runtime readiness retries a connection that accepts but never sends headers", { timeout: 3000 }, async (t) => {
  const seen = { requests: 0 }
  const server = await listening(t, (_request, response) => {
    seen.requests++
    if (seen.requests > 1) response.end("ready")
  })
  assert.equal(await runtimeReady(server.url, server.exited, { timeout: 800, attempt: 50, interval: 5 }), null)
  assert.equal(seen.requests, 2)
})

test("runtime readiness reports a server that exits while a request is pending", { timeout: 3000 }, async (t) => {
  const server = await listening(t, () => {
    server.web.closeAllConnections()
    server.web.close()
  })
  const failure = await runtimeReady(server.url, server.exited, { timeout: 800, attempt: 2000, interval: 5 })
  assert.match(failure.message, /server exited before it answered/)
})

test("runtime readiness retains the overall deadline when every connection stalls", { timeout: 3000 }, async (t) => {
  const server = await listening(t, () => {})
  const failure = await runtimeReady(server.url, server.exited, { timeout: 80, attempt: 2000, interval: 5 })
  assert.match(failure.message, /did not answer within 0\.08 s/)
})

async function listening(t, handler) {
  const web = createServer(handler)
  web.listen(0, "127.0.0.1")
  await once(web, "listening")
  const exited = once(web, "close")
  t.after(async () => {
    web.closeAllConnections()
    if (web.listening) web.close()
    await exited
  })
  return { web, exited, url: `http://127.0.0.1:${web.address().port}` }
}
