import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { gatewayOutage } from "../src/gateway-outage.js"
import { connectFetch } from "../src/nurel-leases.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

// T02 (evidence/release-attribution/extend-clock-review/probe-v2.mjs): a completed non-inference response
// and a final unknown-dispatch response left the request's whole-request timer armed, and it aborted the
// finished request later. Real loopback HTTP and real timers; recording a request's signal changes nothing.
// A reply whose terminal [DONE] a client stopped reading at is finished too: no late abort after it.

// Long enough for a loopback answer on a loaded machine (300 ms was not); each case waits past it once.
const WHOLE = 1000

for (const kind of ["inference EOF", "inference cancel", "non-inference EOF", "transport exception", "[DONE] without EOF"]) test(`a request's whole bound ends with its answer: ${kind}`, { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-lifetime-"))
  const gateway = await nurelGateway()
  t.after(async () => {
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
  })
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_LIFETIME_KEY",
    models: { main: { id: "@main", context: 524288, tools: true } } } } }))
  const seen = []
  const transport = async (url, init) => {
    seen.push({ signal: init.signal, at: performance.now() })
    return fetch(url, init)
  }
  const send = connectFetch(transport, { registry, provider: "gw", env: { NUREL_LIFETIME_KEY: gateway.key }, whole: WHOLE })
  t.after(() => send.release())
  if (kind === "transport exception") gateway.reply((_entry, response) => response.destroy())
  // The reply is finished at its [DONE], and the server keeps the connection open after it.
  if (kind === "[DONE] without EOF") gateway.reply((_entry, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "pennyroyal" })
    response.write(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
  })
  const target = kind === "non-inference EOF" ? "/nurel/v1/connect" : "/v1/chat/completions"
  const init = { headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json" },
    ...target.includes("chat") ? { method: "POST", body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "private fixture" }] }) } : {} }
  const response = await send(`${gateway.url}${target}`, init)
  if (kind === "transport exception") {
    assert.equal(response.status, 400, "an accepted socket loss is final, never replayed")
    assert.equal((await response.json()).error.code, "nurel_connection_unknown")
  }
  if (kind === "inference cancel") await response.body.cancel()
  if (kind === "inference EOF" || kind === "non-inference EOF") await response.text()
  if (kind === "[DONE] without EOF") {
    const reader = response.body.getReader()
    for (let text = ""; !text.includes("[DONE]"); text += new TextDecoder().decode((await reader.read()).value));
  }
  assert.equal(seen.length, 1)
  assert.equal(seen[0].signal.aborted, false, `the answer ended inside the whole bound (${Math.round(performance.now() - seen[0].at)} ms of ${WHOLE})`)
  await delay(WHOLE + 150)
  assert.equal(seen[0].signal.aborted, false, "an ended request leaves no whole-request timer to abort it later")
})

for (const mode of ["observe", "extend"]) test(`a reply whose gateway keeps the connection open after its [DONE] ends there, read to its end, its connection let go and nothing sent again: ${mode}`, { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-done-open-"))
  const gateway = await nurelGateway()
  t.after(async () => {
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
  })
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_LIFETIME_KEY", timeoutMs: 20000,
    models: { main: { id: "@main", context: 524288, tools: true } } } } }))
  const seen = []
  const send = connectFetch(async (url, init) => {
    seen.push({ signal: init.signal })
    return fetch(url, init)
  }, { registry, provider: "gw", env: { NUREL_LIFETIME_KEY: gateway.key }, whole: 700 })
  t.after(() => send.release())
  const data = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "done-control", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  const wire = data({ role: "assistant", content: "DONE-ANSWER" }) + data({}, "stop")
    + `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 } })}\n\ndata: [DONE]\n\n`
  const closed = {}
  gateway.reply((_entry, response) => {
    closed.connection = new Promise((resolve) => response.once("close", resolve))
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "pennyroyal", "x-nurel-thinking": mode,
      ...mode === "extend" ? { "x-nurel-thinking-contract": "v=2; mode=extend; scope=answer; budget=65536; folds=2; wall=1; answer=4096" } : {} })
    response.write(wire)
  })
  const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "Answer with the control marker." }] }) })
  assert.equal(await Promise.race([response.text(), delay(1500).then(() => "still reading")]), wire, "read to its end, as the runtime's SDK reads it")
  assert.equal(seen[0].signal.aborted, false, "ended at [DONE], before the whole bound could end the read")
  assert.equal(await Promise.race([closed.connection.then(() => "closed"), delay(1000).then(() => "open")]), "closed", "the gateway's connection is let go")
  // Past the whole bound and an extend reply's 1 s wall: nothing aborts the finished request, and nothing sends it again.
  await delay(1200)
  assert.deepEqual([seen.length, seen[0].signal.aborted, gateway.chats().length], [1, false, 1])
})

test("a gateway reply that stops partway through a tool call ends at its stall bound while only comments come, and the request sent again is answered", { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-stall-"))
  const gateway = await nurelGateway()
  const stream = { timer: undefined, closed: undefined }
  t.after(async () => {
    clearInterval(stream.timer)
    await gateway.close()
    await rm(directory, { recursive: true, force: true })
  })
  const registry = path.join(directory, "registry.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_LIFETIME_KEY", timeoutMs: 600,
    models: { main: { id: "@main", context: 524288, tools: true } } } } }))
  const send = connectFetch(fetch, { registry, provider: "gw", env: { NUREL_LIFETIME_KEY: gateway.key }, whole: 60000 })
  t.after(() => send.release())
  const data = (delta) => `data: ${JSON.stringify({ id: "stall", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  gateway.reply((_entry, response) => {
    stream.closed = new Promise((resolve) => response.once("close", resolve))
    response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "pennyroyal" })
    response.write(data({ role: "assistant", content: "" }) + data({ reasoning_content: "The plan needs one more milestone." })
      + data({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "workflow_plan_revise", arguments: "" } }] })
      + data({ tool_calls: [{ index: 0, function: { arguments: "{\"mil" } }] }))
    // Then only comments: a keepalive, and a progress report whose counts never rise.
    stream.timer = setInterval(() => response.write(': keepalive\n\n: nurel-thinking {"v":2,"event":"progress","folds":0,"reasoning_tokens":0}\n\n'), 100)
    response.once("close", () => clearInterval(stream.timer))
  })
  const request = () => send(`${gateway.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.key}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content: "Revise the plan." }] }) })
  const reader = (await request()).body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  const decoder = new TextDecoder()
  const seen = { text: "", outputAt: 0, comments: 0 }
  while (!seen.text.includes("{\\\"mil")) seen.text += decoder.decode((await reader.read()).value, { stream: true })
  seen.outputAt = performance.now()
  const ended = (async () => {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return "done"
      seen.comments += decoder.decode(chunk.value, { stream: true }).split(": keepalive").length - 1
    }
  })().catch((error) => gatewayOutage(error.message)?.code ?? error.message)
  // Comments come every 100 ms: a bound they moved would leave the reply streaming for the whole six seconds.
  assert.equal(await Promise.race([ended, delay(6000).then(() => "still streaming")]), "output_stall", "a stalled answer, which the turn goes on from")
  const waited = performance.now() - seen.outputAt
  assert.ok(waited >= 500 && waited < 3000, `ended at its 600 ms stall bound past the last output, not while comments came: ${Math.round(waited)} ms`)
  assert.ok(seen.comments >= 3, `comments kept coming meanwhile: ${seen.comments}`)
  assert.equal(await Promise.race([stream.closed.then(() => "closed"), delay(1000).then(() => "open")]), "closed", "the stalled stream's connection is let go")
  // The turn's next try, as model outage's continue sends it: answered in full.
  const again = await request()
  assert.match(await again.text(), /"content":"ok"[\s\S]*data: \[DONE\]/)
  assert.equal(gateway.chats().length, 2)
})
