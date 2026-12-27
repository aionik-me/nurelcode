import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fetchInit, sendTimeouts } from "../src/engine/index.js"
import { generationFetch } from "../src/generation-runtime.js"
import { summaryPrefixStore } from "../src/summary-prefix-store.js"
import { removeLast } from "./fixtures/remove-last.js"

async function server(t) {
  const requests = []
  const http = createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", () => {
      requests.push({ method: request.method, headers: request.headers, body: Buffer.concat(chunks) })
      http.emit("seen")
      if (request.url !== "/wait") response.end("ok")
    })
  })
  http.listen(0, "127.0.0.1")
  await once(http, "listening")
  t.after(() => { http.closeAllConnections(); http.close() })
  return { http, requests, url: `http://127.0.0.1:${http.address().port}` }
}

test("Request init overrides reach the server with the effective method, headers and JSON body", async (t) => {
  const endpoint = await server(t)
  const input = new Request(`${endpoint.url}/v1/chat/completions`, { method: "PUT", headers: { "x-original": "discard", authorization: "Bearer original" }, body: "original" })
  const init = await fetchInit(input, { method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
    body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "界" }] }), redirect: "error" })
  assert.equal(await (await fetch(input, init)).text(), "ok")
  assert.equal(endpoint.requests[0].method, "POST")
  assert.equal(endpoint.requests[0].headers.authorization, "Bearer fixture")
  assert.equal(endpoint.requests[0].headers["x-original"], undefined, "explicit headers replace inherited ones")
  assert.deepEqual(JSON.parse(endpoint.requests[0].body), { model: "fixture", messages: [{ role: "user", content: "界" }] })
})

test("inner wrappers reuse complete Request options and still observe cancellation", async () => {
  const controller = new AbortController()
  const input = new Request("http://fixture.invalid/v1/chat/completions", { method: "POST", body: '{"model":"fixture"}', signal: controller.signal })
  const init = await fetchInit(input)
  assert.equal(await fetchInit(input, init), init, "normalization does not copy the body again")
  controller.abort()
  await assert.rejects(fetchInit(input, init), { name: "AbortError" })
})

test("a non-inference Request forwards its byte stream without decoding it as text", async (t) => {
  const endpoint = await server(t)
  const bytes = Uint8Array.of(0, 255, 128, 13, 10, 0, 254)
  const input = new Request(`${endpoint.url}/upload`, { method: "POST", headers: { "content-type": "application/octet-stream", "x-fixture": "inherited" }, body: bytes })
  assert.equal(await (await fetch(input, await fetchInit(input))).text(), "ok")
  assert.equal(endpoint.requests[0].headers["x-fixture"], "inherited")
  assert.deepEqual(endpoint.requests[0].body, Buffer.from(bytes))
})

for (const bounded of [false, true]) for (const override of [false, true]) test(`Request cancellation follows the ${override ? "override" : "inherited"} signal ${bounded ? "through provider bounds" : "after normalization"}`, { timeout: 5000 }, async (t) => {
  const endpoint = await server(t)
  const inherited = new AbortController()
  const controller = override ? new AbortController() : inherited
  const input = new Request(`${endpoint.url}/wait`, { method: "POST", body: "private fixture", signal: inherited.signal })
  const initial = override ? { signal: controller.signal } : undefined
  const init = bounded ? initial : await fetchInit(input, initial)
  const seen = once(endpoint.http, "seen")
  const pending = (bounded ? sendTimeouts({ timeout: 10000 })(fetch) : fetch)(input, init).then((response) => ({ response }), (error) => ({ error }))
  await seen
  if (override) {
    inherited.abort()
    assert.equal(init.signal.aborted, false, "the replaced signal has no effect")
  }
  controller.abort()
  assert.equal((await pending).error?.name, "AbortError")
  assert.equal(endpoint.requests.length, 1)
})

test("an aborted inference body stops normalization and cancels its unfinished producer", { timeout: 2000 }, async () => {
  const controller = new AbortController()
  const cancelled = Promise.withResolvers()
  const input = new Request("http://fixture.invalid/v1/chat/completions", { method: "POST", signal: controller.signal, duplex: "half",
    body: new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{"model":')) }, cancel(reason) { cancelled.resolve(reason) } }) })
  const pending = fetchInit(input).then((init) => ({ init }), (error) => ({ error }))
  controller.abort()
  assert.equal((await pending).error?.name, "AbortError")
  assert.equal((await cancelled.promise).name, "AbortError")
})

test("a Request body aborted before dispatch discards its native generation frame", async () => {
  const controller = new AbortController()
  const forgotten = []
  const send = generationFetch(async () => assert.fail("an aborted body must never dispatch"), { "fixture/model": { context: 65536 } },
    { currentFrame: () => true, forgetFrame: (frame) => forgotten.push(frame) })
  const input = new Request("http://fixture.invalid/v1/chat/completions", { method: "POST", signal: controller.signal, duplex: "half",
    headers: { "x-nurel-generation": "fixture/model", "x-nurel-agent": "nurel", "x-session-affinity": "ses_aborted_body", "x-nurel-frame": "fixture-frame" },
    body: new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{"model":')) } }) })
  const pending = send(input).then((response) => ({ response }), (error) => ({ error }))
  controller.abort()
  assert.equal((await pending).error?.name, "AbortError")
  assert.deepEqual(forgotten, ["fixture-frame"])
})

for (const churn of [0, 65]) test(`an older Request body cannot replace newer cache state after ${churn} other sessions`, { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-fetch-order-"))
  removeLast(t, directory)
  const store = summaryPrefixStore(directory)
  const send = generationFetch(async () => Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
    { "fixture/model": { context: 65536 } }, { prefixStore: store })
  const url = "http://fixture.invalid/v1/chat/completions"
  const headers = (session) => ({ "x-nurel-generation": "fixture/model", "x-nurel-agent": "nurel", "x-session-affinity": session })
  const body = (text) => JSON.stringify({ model: "fixture", stream: false, messages: [{ role: "system", content: text }, { role: "user", content: "Reply ok." }] })
  const source = {}
  t.after(() => source.stream?.close())
  const older = send(new Request(url, { method: "POST", headers: headers("ses_delayed"), duplex: "half",
    body: new ReadableStream({ start(stream) { source.stream = stream } }) }))
  await (await send(url, { method: "POST", headers: headers("ses_delayed"), body: body("newer") })).text()
  const key = JSON.stringify([url, "fixture", undefined, "ses_delayed"])
  assert.equal((await store.load(key)).system[0].content, "newer")
  for (let index = 0; index < churn; index++) await (await send(url, { method: "POST", headers: headers(`ses_other_${index}`), body: body("other") })).text()
  const retained = await store.load(key)
  source.stream.enqueue(new TextEncoder().encode(body("older")))
  source.stream.close()
  delete source.stream
  await (await older).text()
  assert.deepEqual(await store.load(key), retained, "a delayed body cannot resurrect or overwrite its retired prefix")
})
