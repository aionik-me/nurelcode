import { test } from "node:test"
import assert from "node:assert/strict"
import { generationFetch } from "../src/generation-runtime.js"
import generationPlugin from "../src/generation-plugin.js"
import { useRuntime } from "../src/engine/index.js"
import { retriedAfter } from "./fixtures/runtime-retry.js"

const event = (delta, finish = null, extra = {}) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\r\n\r\n`
const done = "data: [DONE]\r\n\r\n"
const request = { method: "POST", headers: { "x-nurel-generation": "p/m", "x-nurel-agent": "compaction" }, body: '{"stream":true}' }
const response = (wire, fragment = 0) => {
  const bytes = new TextEncoder().encode(wire)
  let offset = 0
  return new Response(new ReadableStream({ pull(controller) {
    if (offset === bytes.length) { controller.close(); return }
    const end = fragment ? Math.min(bytes.length, offset + fragment) : bytes.length
    controller.enqueue(bytes.slice(offset, end)); offset = end
  } }), { headers: { "content-type": "text/event-stream; charset=utf-8", "x-request-id": "kept", "content-length": String(bytes.length) } })
}

test("compaction rejects clipped, empty, reasoning-only, filtered, tool and unterminated summaries", async () => {
  for (const wire of [
    event({ content: "Clipped answer" }, "length") + done,
    event({ reasoning_content: "Private reasoning" }, "stop") + done,
    event({ content: " \n\t\u200b" }, "stop") + done,
    event({}, "stop") + done,
    event({ content: "Filtered answer" }, "content_filter") + done,
    event({ tool_calls: [{ index: 0, function: { name: "read", arguments: "{}" } }] }, "tool_calls") + done,
    event({ content: "Answer before a tool", tool_calls: [{ index: 0, function: { name: "read", arguments: "{}" } }] }, "stop") + done,
    event({ content: "Text but no terminal reason" }) + done,
    event({ content: "Text but disconnected before finish" }),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }, { index: 1, delta: { content: "Other choice cannot authorize choice zero" }, finish_reason: "stop" }] })}\n\n${done}`,
  ]) {
    const fetcher = generationFetch(async () => response(wire, 7), { "p/m": { repetitionGuard: false } })
    await assert.rejects((await fetcher("http://fixture.invalid/v1/chat/completions", request)).text(), /NurelCode compaction/)
  }
})

test("complete visible summaries preserve fragmented UTF-8 SSE, usage and response headers", async () => {
  const wire = `: heartbeat\r\n\r\n${event({ reasoning_content: "Useful private thought" })}${event({ content: "Résumé: 保留目标." })}${event({}, "stop")}${event({}, null, { usage: { prompt_tokens: 100, completion_tokens: 30 } })}${done}`
  for (const fragment of [0, 1, 11]) {
    const fetcher = generationFetch(async (_url, init) => {
      const headers = new Headers(init.headers)
      // The agent name goes on to the innermost fetch, which removes it for this server (src/nurel-leases.js).
      assert.equal(headers.get("x-nurel-agent"), "compaction")
      assert.equal(headers.has("x-nurel-generation"), false)
      return response(wire, fragment)
    }, { "p/m": {} })
    const checked = await fetcher("http://fixture.invalid/v1/chat/completions", request)
    assert.equal(checked.headers.get("x-request-id"), "kept")
    assert.equal(checked.headers.has("content-length"), false)
    assert.equal(await checked.text(), wire)
  }
  const withoutDone = event({ content: "Complete answer on a server that closes after stop" }, "stop")
  assert.equal(await (await generationFetch(async () => response(withoutDone), { "p/m": {} })("http://fixture.invalid/v1/chat/completions", request)).text(), withoutDone)
})

test("compaction failure cancels upstream once, carries no successful finish frame and never retries", async () => {
  let calls = 0
  let cancelled = 0
  let signal
  let step = 0
  const fetcher = generationFetch(async (_url, init) => {
    calls++; signal = init.signal
    return new Response(new ReadableStream({ pull(controller) {
      controller.enqueue(new TextEncoder().encode(step++ === 0 ? event({ content: "A partial summary" }) : event({}, "length")))
    }, cancel() { cancelled++ } }), { headers: { "content-type": "text/event-stream" } })
  }, { "p/m": { repetitionGuard: false } })
  const reader = (await fetcher("http://fixture.invalid/v1/chat/completions", request)).body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /partial summary/)
  await assert.rejects(reader.read(), /NurelCode compaction/)
  assert.equal(calls, 1)
  assert.equal(cancelled, 1)
  assert.equal(signal.aborted, true)
})

test("normal length responses and HTTP retry errors stay unchanged; unknown policy cannot bypass compaction validation", async () => {
  const wire = event({ content: "Normal output budget reached" }, "length") + done
  const normal = generationFetch(async () => response(wire), { "p/m": { repetitionGuard: false } })
  assert.equal(await (await normal("http://fixture.invalid/v1/chat/completions", { ...request, headers: { "x-nurel-generation": "p/m", "x-nurel-agent": "nurel" } })).text(), wire)
  const failure = generationFetch(async () => new Response("Loading", { status: 503 }), { "p/m": {} })
  const retry = await failure("http://fixture.invalid/v1/chat/completions", request)
  assert.equal(retry.status, 503)
  assert.equal(retry.headers.get("retry-after-ms"), "3000")
  assert.equal(await retry.text(), "Loading")
  const unknown = generationFetch(async () => response(wire), {})
  await assert.rejects((await unknown("http://fixture.invalid/v1/chat/completions", request)).text(), /NurelCode compaction/)
})

test("native chat headers identify compaction separately from the shared model alias", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const hooks = await generationPlugin({}, { providers: [], models: { "p/m": {} } })
  for (const agent of ["nurel", "code-review", "compaction"]) {
    const output = { headers: {} }
    await hooks["chat.headers"]({ sessionID: "ses_headers", message: { id: `msg_${agent}` }, agent, model: { providerID: "p", id: "m" } }, output)
    assert.equal(output.headers["x-nurel-agent"], agent)
    assert.equal(output.headers["x-nurel-generation"], "p/m")
  }
})

// A summary the runtime sent with tools of its own has no cache-reuse form to fall back from (the plain
// fallback is tested with a proven session in summary-frames.test.js). Each server here records the bodies
// it got and whether the runtime-facing stream closed its reply.
const tooled = { ...request, body: JSON.stringify({ stream: true, tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }], tool_choice: "auto", parallel_tool_calls: true }) }
const call = event({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] }) + event({}, "tool_calls") + done
const summaryServer = (replies) => {
  const server = { bodies: [], cancelled: [] }
  server.fetch = async (_url, init) => {
    const index = server.bodies.length
    server.bodies.push(JSON.parse(init.body))
    server.cancelled.push(false)
    const bytes = new TextEncoder().encode(replies[index])
    let sent = false
    return new Response(new ReadableStream({ pull(controller) {
      if (sent) return controller.close()
      sent = true
      controller.enqueue(bytes)
    }, cancel() { server.cancelled[index] = true } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  }
  return server
}

test("a plain summary that answers with a tool call, before or after visible text, is refused once with one step", async () => {
  for (const reply of [call, event({ content: "## Goal\nRebuild" }) + call]) {
    const server = summaryServer([reply])
    await assert.rejects((await generationFetch(server.fetch, { "p/m": { repetitionGuard: false } })("http://fixture.invalid/v1/chat/completions", tooled)).text(),
      /could not get a usable summary from the model \(it answered with a tool call instead of a summary\)\. Nothing was lost\. Run \/compact to try again\./)
    assert.equal(server.bodies.length, 1, "nothing is asked again")
  }
})

test("an empty or reasoning-only summary retries once automatically before refusing, and retry failure uses final words", async () => {
  const empty = event({ reasoning_content: "Thinking..." }, "stop") + done
  const valid = event({ content: "## Goal\nKeep working." }, "stop") + done
  const guards = []
  const ok = summaryServer([empty, valid])
  const text = await (await generationFetch(ok.fetch, { "p/m": { repetitionGuard: false } }, { onGuard: (entry) => guards.push(entry) })("http://fixture.invalid/v1/chat/completions", request)).text()
  assert.equal(ok.bodies.length, 2, "retried once")
  assert.match(text, /Keep working\./)
  assert.deepEqual(guards.filter((entry) => entry.guard === "summary").map((entry) => [entry.guard, entry.outcome]), [["summary", "empty"]])

  const twice = summaryServer([empty, event({}, "stop") + done])
  await assert.rejects((await generationFetch(twice.fetch, { "p/m": { repetitionGuard: false } })("http://fixture.invalid/v1/chat/completions", request)).text(), /no visible summary text/)
  assert.equal(twice.bodies.length, 2, "stopped after one retry")

  for (const second of [() => { throw new Error("network down") }, () => new Response("nope", { status: 503 })]) {
    let calls = 0
    const fetcher = generationFetch(async () => ++calls === 1 ? response(empty) : second(), { "p/m": { repetitionGuard: false } })
    const failed = await (await fetcher("http://fixture.invalid/v1/chat/completions", request)).text().then(() => undefined, (error) => error)
    assert.ok(failed, "retry failure rejects")
    assert.match(failed.message, /no visible summary text/)
    assert.equal(retriedAfter(failed), false, `retry failure words must not trigger runtime retries: ${failed.message}`)
  }
})
