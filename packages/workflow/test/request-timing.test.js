import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import generationPlugin from "../src/generation-plugin.js"
import { timingStore, loadRequestTiming, requestTimingLabel, observeRequest } from "../src/request-timing.js"
import { requestSpeed } from "../src/team-panel.js"
import { useRuntime } from "../src/engine/index.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

const { generationFetch } = await import(process.env.NUREL_TEST_GENERATION_RUNTIME ?? "../src/generation-runtime.js")
const frame = (value) => `data: ${JSON.stringify(value)}\r\n\r\n`
const request = (sessionID = "ses_parent", agent = "nurel", slot = 0) => ({ headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": agent, "x-session-affinity": sessionID, authorization: "Bearer never-save-this" },
  body: JSON.stringify({ model: "fixture", id_slot: slot, stream: true, messages: [{ role: "system", content: "Never save this prompt" }, { role: "user", content: "Hello" }], tools: [] }) })
const settings = { "lan/glm": { repetitionGuard: false } }
const url = "http://fixture.invalid/v1/chat/completions"

test("protocol completion publishes exact input usage before EOF without changing bytes or waiting for diagnostics", async () => {
  const wire = frame({ choices: [{ delta: { content: "Done" }, finish_reason: "stop" }], usage: { prompt_tokens: 1234 } }) + "data: [DONE]\n\n"
  const records = []
  const original = new Response(new ReadableStream({ start(output) { output.enqueue(new TextEncoder().encode(wire)) } }), { headers: { "content-type": "text/event-stream" } })
  const observed = replyStream(original, { observers: [observeRequest({}, performance.now(), { onTiming(record) { records.push(record); return new Promise(() => {}) } })] })
  const reader = observed.body.getReader()
  const chunk = await reader.read()
  assert.equal(new TextDecoder().decode(chunk.value), wire)
  assert.equal(records.length, 1)
  assert.equal(records[0].inputTokens, 1234)
  assert.equal(records[0].finish, "stop")
  await reader.cancel()
  assert.equal(records.length, 1)
})

test("request timings preserve fragmented SSE bytes and distinguish first byte, output, and server counters", async () => {
  const state = { time: 0 }
  const records = []
  const parts = [": ping\r\n\r\n", frame({ choices: [{ delta: { role: "assistant" } }] }), frame({ choices: [{ delta: { reasoning_content: "Plan café" } }] }),
    frame({ choices: [{ delta: { content: "答" } }] }), frame({ choices: [{ delta: {}, finish_reason: "stop" }], timings: { prompt_n: 98304, cache_n: 21, prompt_ms: 83000, predicted_n: 1212, predicted_ms: 26000 } }), "data: [DONE]\r\n\r\n"]
  const bytes = new TextEncoder().encode(parts.join(""))
  let offset = 0
  const fetcher = generationFetch(async (_url, init) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer never-save-this")
    assert.equal(new Headers(init.headers).has("x-nurel-generation"), false)
    // The agent name goes on to the innermost fetch, which removes it for this server (src/nurel-leases.js).
    assert.equal(new Headers(init.headers).get("x-nurel-agent"), "nurel")
    return new Response(new ReadableStream({ pull(controller) {
      state.time += 10
      if (offset === bytes.length) { controller.close(); return }
      controller.enqueue(bytes.slice(offset, offset += Math.min(7, bytes.length - offset)))
    } }, { highWaterMark: 0 }), { status: 200, statusText: "unchanged", headers: { "content-type": "text/event-stream", "x-request-id": "keep" } })
  }, settings, { now: () => state.time, onTiming: (record) => records.push(record) })
  const response = await fetcher(url, request())
  assert.equal(response.statusText, "unchanged")
  assert.equal(response.headers.get("x-request-id"), "keep")
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
  assert.equal(records.length, 1)
  const record = records[0]
  assert.deepEqual([record.sessionID, record.agent, record.reference, record.slot, record.status, record.outcome, record.finish], ["ses_parent", "nurel", "lan/glm", 0, 200, "ended", "stop"])
  assert.equal(record.firstByteMs, 10)
  assert.ok(record.firstOutputMs > record.firstByteMs, "comments and role-only chunks are not model output")
  assert.equal(record.outputMs, record.totalMs - record.firstOutputMs)
  assert.deepEqual(record.server, { prompt_n: 98304, cache_n: 21, prompt_ms: 83000, predicted_n: 1212, predicted_ms: 26000 })
  assert.match(requestTimingLabel(record), /98,304 new tokens · 21 cached · server read 83 s/)
  assert.match(requestTimingLabel(record), /1,212 generated tokens · server generation 26 s/)
  assert.doesNotMatch(JSON.stringify(record), /never-save|café|答|Hello|fixture\.invalid/)
})

test("providers without timings report only observed wall time, and tool output counts as first output", async () => {
  for (const delta of [{ reasoning: "thinking" }, { content: "answer" }, { tool_calls: [{ function: { name: "read", arguments: "" } }] }, { function_call: { arguments: "{}" } }]) {
    const records = []
    let tick = 0
    const bytes = frame({ choices: [{ delta, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"
    const response = await generationFetch(async () => new Response(bytes, { headers: { "content-type": "text/event-stream" } }), settings,
      { now: () => tick += 10, onTiming: (record) => records.push(record) })(url, request())
    assert.equal(await response.text(), bytes)
    assert.equal(records.length, 1)
    assert.equal(records[0].server, undefined)
    assert.equal(records[0].firstOutputMs, records[0].firstByteMs)
    assert.match(requestTimingLabel(records[0]), /Observed: first byte/)
    assert.doesNotMatch(requestTimingLabel(records[0]), /cached|new tokens|generated tokens|server read|tok\/s/)
  }
})

test("timing events support CR, LF and fragmented CRLF including a final blank line at EOF", async () => {
  for (const newline of ["\n", "\r\n", "\r"]) for (const width of [1, 2, 7, 4096]) {
    const records = []
    const wire = `\ufeff: heartbeat${newline}${newline}data: {"choices":[{"delta":{"content":"café"},"finish_reason":"stop"}],${newline}data: "timings":{"prompt_n":42,"cache_n":84,"prompt_ms":100,"predicted_n":2,"predicted_ms":20}}${newline}${newline}`
    const bytes = new TextEncoder().encode(wire)
    let offset = 0
    const response = await generationFetch(async () => new Response(new ReadableStream({ pull(controller) {
      if (offset >= bytes.length) { controller.close(); return }
      controller.enqueue(bytes.slice(offset, offset += width))
    } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }), settings,
      { onTiming: (record) => records.push(record) })(url, request())
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
    assert.equal(records.length, 1)
    assert.deepEqual(records[0].server, { prompt_n: 42, cache_n: 84, prompt_ms: 100, predicted_n: 2, predicted_ms: 20 }, `${JSON.stringify(newline)} width ${width}`)
    assert.equal(records[0].finish, "stop")
    assert.ok(Number.isFinite(records[0].firstOutputMs))
  }
})

test("a Radiance reply's timings are kept whole: time to first token, both speeds, drafts and its own total", async () => {
  const records = []
  const timings = { ttft_ms: 2042.5, prompt_n: 5386, cache_n: 55296, prompt_ms: 1915.1, prompt_per_second: 2812.4, predicted_n: 595, predicted_ms: 3750.1,
    predicted_per_second: 158.7, draft_n: 420, draft_n_accepted: 298, total_ms: 5810.2 }
  const wire = frame({ choices: [{ delta: { content: "done" } }] }) + frame({ choices: [{ delta: {}, finish_reason: "stop" }], timings: { ...timings, draft_n_accepted_ratio: 0.7, unknown: "x" } }) + "data: [DONE]\n\n"
  const response = await generationFetch(async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }), settings, { onTiming: (record) => records.push(record) })(url, request())
  assert.equal(await response.text(), wire)
  assert.deepEqual(records[0].server, timings, "the fields Radiance documents, and no others")
  assert.match(requestTimingLabel(records[0]), /Server: time to first token 2 s · prefill 2,812 tok\/s · decode 159 tok\/s · drafts 298 of 420 accepted · server total 5\.8 s/)
})

test("malformed, oversized and invalid timing fields never damage the original stream", async () => {
  const records = []
  const wire = "data: not JSON\n\n" + "data: " + "x".repeat(200000) + "\n\n" + frame({ choices: [{ delta: { content: "done" } }],
    timings: { prompt_n: -1, cache_n: "900", predicted_n: 1.5, prompt_ms: null, predicted_ms: -10, ttft_ms: "2", draft_n: 2.5, prompt_per_second: -1 } }) + "data: [DONE]\n\n"
  const bytes = new TextEncoder().encode(wire)
  let offset = 0
  const response = await generationFetch(async () => new Response(new ReadableStream({ pull(controller) {
    if (offset >= bytes.length) { controller.close(); return }
    controller.enqueue(bytes.slice(offset, offset += 127))
  } }), { headers: { "content-type": "text/event-stream" } }), settings, { onTiming: (record) => records.push(record) })(url, request())
  assert.equal(await response.text(), wire)
  assert.equal(records.length, 1)
  assert.equal(records[0].server, undefined)
  assert.ok(records[0].firstOutputMs >= records[0].firstByteMs)
})

test("stream cancellation and errors retain their semantics even if diagnostics throw", async () => {
  const records = []
  const reason = new Error("user stopped")
  let cancelled
  const response = await generationFetch(async () => new Response(new ReadableStream({ pull(controller) {
    controller.enqueue(new TextEncoder().encode(": ping\n\n"))
  }, cancel(value) { cancelled = value } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }), settings,
    { onTiming: (record) => { records.push(record); throw new Error("storage failure") } })(url, request())
  const reader = response.body.getReader()
  await reader.read()
  await reader.cancel(reason)
  assert.equal(cancelled, reason)
  assert.equal(records.length, 1)
  assert.equal(records[0].outcome, "cancelled")
  assert.equal(records[0].firstOutputMs, undefined)
  const failure = new Error("upstream interrupted")
  const broken = await generationFetch(async () => new Response(new ReadableStream({ pull(controller) { controller.error(failure) } }), { headers: { "content-type": "text/event-stream" } }), settings,
    { onTiming: (record) => records.push(record) })(url, request())
  await assert.rejects(broken.text(), (error) => error === failure)
  assert.equal(records.at(-1).outcome, "stream error")
})

test("timing observation preserves repetition and incomplete-summary guard failures without retry", { timeout: 3000 }, async () => {
  for (const scenario of [
    { agent: "nurel", delta: { reasoning_content: "Let me run. Let me proceed. Let me do it. Let me execute. ".repeat(50) }, pattern: /NurelCode repetition guard/, outcome: "cancelled" },
    { agent: "compaction", delta: { content: "clipped summary" }, finish: "length", pattern: /compaction could not get a usable summary/, outcome: "ended" },
  ]) {
    const records = []
    let calls = 0
    let cancelled = 0
    let signal
    const fetcher = generationFetch(async (_url, init) => {
      calls++
      signal = init.signal
      return new Response(new ReadableStream({ pull(controller) {
        controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: scenario.delta, ...(scenario.finish ? { finish_reason: scenario.finish } : {}) }] })))
      }, cancel() { cancelled++ } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
    }, { "lan/glm": {} }, { onTiming: (record) => records.push(record) })
    await assert.rejects((await fetcher(url, request("ses_parent", scenario.agent))).text(), scenario.pattern)
    assert.equal(calls, 1)
    assert.equal(signal.aborted, true)
    assert.equal(cancelled, 1)
    assert.equal(records.length, 1)
    assert.equal(records[0].outcome, scenario.outcome)
    assert.equal(records[0].finish, scenario.finish)
  }
})

test("low cache reuse is only flagged on a known continuation and summaries keep their own label", async () => {
  const records = []
  const server = { prompt_n: 523503, cache_n: 2, prompt_ms: 629000, predicted_n: 785, predicted_ms: 10000 }
  const response = () => new Response(frame({ choices: [{ delta: { content: "summary" }, finish_reason: "stop" }], timings: server }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  const fetcher = generationFetch(async () => response(), settings, { onTiming: (record) => records.push(record) })
  await (await fetcher(url, request())).text()
  await (await fetcher(url, request())).text()
  await (await fetcher(url, request("ses_parent", "compaction"))).text()
  await (await fetcher(url, request())).text()
  await (await fetcher(url, request("ses_fresh", "code-review", 1))).text()
  assert.deepEqual(records.map((record) => Boolean(record.lowCache)), [false, true, true, false, false])
  assert.match(requestTimingLabel(records[2]), /^Last summary · stop · low cache reuse \(continuation\):/)
  assert.match(requestTimingLabel(records[2]), /523,503 new tokens · 2 cached · server read 629 s/)
})

test("bounded agent snapshots separate child sessions, summary and model, and never leak into another view", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-timing-"))
  removeLast(t, workspace)
  const save = timingStore(workspace)
  const record = { sessionID: "ses_first", agent: "code-review", reference: "lan/review", outcome: "ended", totalMs: 50 }
  await save(record)
  await save({ ...record, sessionID: "ses_second", totalMs: 60 })
  await save({ ...record, agent: "nurel", reference: "lan/glm" })
  await save({ ...record, agent: "compaction" })
  assert.equal((await loadRequestTiming(workspace, "ses_first", "code-review", "lan/review")).totalMs, 50, "another session's request does not replace it")
  assert.equal(await loadRequestTiming(workspace, "ses_second", "code-review", "lan/other-model"), undefined)
  assert.equal((await loadRequestTiming(workspace, "ses_second", "code-review", "lan/review")).totalMs, 60)
  assert.equal((await loadRequestTiming(workspace, "ses_first", "nurel", "lan/glm")).agent, "nurel")
  assert.equal((await loadRequestTiming(workspace, "ses_first", "compaction", "lan/review")).agent, "compaction")
  const names = (await readdir(path.join(workspace, ".nurel", "timings"))).sort()
  assert.deepEqual(names.map((name) => name.replace(/--[0-9a-f]{12}\.json$/, "")), ["code-review--lan_review", "code-review--lan_review", "compaction--lan_review", "nurel--lan_glm"], "one record per agent, model and session")
  // Coders all run as nurel-writer, even on one shared alias; each session keeps its latest request.
  await save({ ...record, sessionID: "ses_coder_a", agent: "nurel-writer", reference: "ollama/shared", totalMs: 70 })
  await save({ ...record, sessionID: "ses_coder_b", agent: "nurel-writer", reference: "ollama/shared", totalMs: 80 })
  assert.equal((await loadRequestTiming(workspace, "ses_coder_a", "nurel-writer", "ollama/shared")).totalMs, 70)
  assert.equal((await loadRequestTiming(workspace, "ses_coder_b", "nurel-writer", "ollama/shared")).totalMs, 80)
  // Old sessions are pruned so the directory stays small.
  for (let index = 0; index < 30; index++) await save({ ...record, sessionID: `ses_old_${index}`, agent: "nurel-writer", reference: "ollama/shared" })
  assert.ok((await readdir(path.join(workspace, ".nurel", "timings"))).filter((name) => name.startsWith("nurel-writer--")).length <= 24)
  await save({ ...record, sessionID: "../escape", agent: "../escape" })
  assert.equal(await loadRequestTiming(workspace, "../escape", "../escape", "lan/review"), undefined)
  for (const name of (await readdir(path.join(workspace, ".nurel", "timings"))).filter((name) => name.startsWith("code-review--")))
    await writeFile(path.join(workspace, ".nurel", "timings", name), "{broken")
  assert.equal(await loadRequestTiming(workspace, "ses_second", "code-review", "lan/review"), undefined)
})

test("the actual server plugin routes same-alias timings by agent and strips its private markers upstream", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-timing-plugin-"))
  removeLast(t, workspace)
  const hooks = await generationPlugin({}, { workspace, models: settings, providers: ["lan"] })
  const forwarded = []
  const config = { provider: { lan: { options: { fetch: async (_url, init) => {
    // The agent name goes on to the innermost fetch (src/nurel-leases.js); the generation marker does not.
    forwarded.push(new Headers(init.headers).get("x-nurel-agent"))
    assert.equal(new Headers(init.headers).has("x-nurel-generation"), false)
    return new Response(frame({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }], timings: { prompt_n: 10, cache_n: 20, prompt_ms: 30 } }) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  } } } } }
  await hooks.config(config)
  for (const [agent, sessionID] of [["nurel", "ses_main"], ["code-review", "ses_child"], ["compaction", "ses_main"]]) {
    const headers = { headers: {} }
    await hooks["chat.headers"]({ sessionID, message: { id: `msg_${sessionID}_${agent}` }, agent, model: { providerID: "lan", id: "glm" } }, headers)
    const init = request(sessionID, agent)
    init.headers = { ...init.headers, ...headers.headers }
    await (await config.provider.lan.options.fetch(url, init)).text()
  }
  assert.deepEqual(forwarded, ["nurel", "code-review", "compaction"])
  // Publication is best effort and never holds up the SDK's stream completion.
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await loadRequestTiming(workspace, "ses_main", "compaction", "lan/glm")) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  for (const [agent, sessionID] of [["nurel", "ses_main"], ["code-review", "ses_child"], ["compaction", "ses_main"]]) {
    const saved = await loadRequestTiming(workspace, sessionID, agent, "lan/glm")
    assert.equal(saved.agent, agent)
    assert.deepEqual(saved.server, { prompt_n: 10, cache_n: 20, prompt_ms: 30 })
    for (const name of (await readdir(path.join(workspace, ".nurel", "timings"))).filter((name) => name.startsWith(`${agent}--lan_glm--`)))
      assert.doesNotMatch(await readFile(path.join(workspace, ".nurel", "timings", name), "utf8"), /never-save|Hello|Bearer/)
  }
})

test("servers without llama.cpp timings still give output and cached tokens from their final usage", async () => {
  const records = []
  let tick = 0
  const bytes = frame({ choices: [{ delta: { content: "answer" } }] }) + frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 52000, completion_tokens: 800, prompt_tokens_details: { cached_tokens: 50000 } } }) + "data: [DONE]\n\n"
  const response = await generationFetch(async () => new Response(bytes, { headers: { "content-type": "text/event-stream" } }), settings,
    { now: () => tick += 10, onTiming: (record) => records.push(record) })(url, request())
  assert.equal(await response.text(), bytes)
  assert.deepEqual([records[0].inputTokens, records[0].outputTokens, records[0].cachedTokens], [52000, 800, 50000])
  assert.ok(records[0].outputMs > 0)
})

// Each string arrives as its own read, 500 ms after the one before.
const stream = async (reference, frames, usage) => {
  const live = []
  const records = []
  let tick = 0
  const wire = [...frames, frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage }), "data: [DONE]\n\n"]
  const original = new Response(new ReadableStream({ start(output) { wire.forEach((value) => output.enqueue(new TextEncoder().encode(value))); output.close() } }), { headers: { "content-type": "text/event-stream" } })
  await replyStream(original, { observers: [observeRequest({ agent: "nurel", reference }, 0, { now: () => tick += 500, onTiming: (record) => records.push(record), onLive: (record) => live.push(record.live) })] }).text()
  return { phases: live.map((item) => item.phase), live: live.map((item) => [item.outputTokens, item.outputMs]), record: records[0] }
}
const text = (content) => frame({ choices: [{ delta: { content } }] })

test("a streaming request publishes its speed so far about once a second, counted at the rate this model's usage taught", async () => {
  const frames = Array.from({ length: 6 }, () => text("tok"))
  assert.deepEqual((await stream("lan/live", frames, { completion_tokens: 18 })).live, [[3, 1500], [5, 2500]], "unknown model: about 3.7 characters per token, whatever the events")
  assert.deepEqual((await stream("lan/live", frames, { completion_tokens: 18 })).live, [[12, 1500], [18, 2500]], "the last request reported a token per character")
})

// A gateway's fold repeats earlier reasoning as the memory its model goes on from (src/thinking-continuity.js);
// the usage counts only what the model generated, and so does the rate learned from it.
test("a fold's memory is no output the model streamed: the rate its usage teaches counts the generated characters alone", async () => {
  const memory = "m".repeat(4000)
  const marker = `\n⟦nurel-fold v2 n=1 len=${memory.length} kid=1a2b3c4d mac=${"0123456789abcdef".repeat(2)}⟧\n`
  const reasoning = (value) => frame({ choices: [{ delta: { reasoning_content: value } }] })
  await stream("nurel/folded", [reasoning("tok"), reasoning(`${marker}${memory}`), ...Array.from({ length: 5 }, () => reasoning("tok"))], { completion_tokens: 19 })
  assert.deepEqual((await stream("nurel/folded", Array.from({ length: 6 }, () => text("tok")), { completion_tokens: 18 })).live, [[12, 1500], [18, 2500]],
    "a token per generated character, as the folded reply's usage said")
})

test("speed is the reported completion tokens over the time from the first output to the finish, never prompt or cached tokens", async () => {
  const result = await stream("lan/steady", Array.from({ length: 10 }, () => text("tok")), { prompt_tokens: 52000, completion_tokens: 72, prompt_tokens_details: { cached_tokens: 50000 } })
  assert.deepEqual([result.record.outputTokens, result.record.outputMs, result.record.burst], [72, 6000, undefined])
  assert.equal(requestSpeed(result.record), 12)
})

test("output a server held back and sent whole gives no rate, publishes no live spike and teaches no inflated rate", async () => {
  // SGLang sends a finished tool call in one event: 1,991 characters, then a few small ones.
  const call = frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "write", arguments: `{"content":"${"x".repeat(1971)}"}` } }] } }] })
  const held = await stream("lan/held", [call, text("abc"), text("abc"), text("abc")], { prompt_tokens: 40000, completion_tokens: 500 })
  assert.deepEqual(held.live, [], "no live sample while one read carries most of the output")
  assert.equal(held.record.burst, true)
  assert.equal(requestSpeed(held.record), undefined, "a burst is no rate: the UI shows its last good one or —")
  // The next request streams four characters, one token, per event, two events a second.
  const next = await stream("lan/held", Array.from({ length: 6 }, () => text("toke")), { completion_tokens: 6 })
  assert.deepEqual(next.live, [[4, 1500], [6, 2500]], "learned per character, the held-back request does not multiply the next one's live count")
})

test("output a server held back and delivered over several reads milliseconds apart is a burst, not thousands of tokens a second", async () => {
  // Radiance sent a whole 236-token answer in six reads within about 12 ms; it had generated it in 897 ms.
  const records = []
  let tick = 0
  const wire = [...Array.from({ length: 6 }, () => text("x".repeat(150))), frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 236 } }), "data: [DONE]\n\n"]
  const original = new Response(new ReadableStream({ start(output) { wire.forEach((value) => output.enqueue(new TextEncoder().encode(value))); output.close() } }), { headers: { "content-type": "text/event-stream" } })
  await replyStream(original, { observers: [observeRequest({ agent: "nurel-writer", reference: "lan/radiance" }, 0, { now: () => tick += 2, onTiming: (record) => records.push(record) })] }).text()
  assert.deepEqual([records[0].outputTokens, records[0].burst], [236, true])
  assert.equal(requestSpeed(records[0]), undefined, "no rate from a 12 ms window: the UI keeps the last streamed one")
  assert.equal(Math.round(requestSpeed({ ...records[0], server: { predicted_n: 236, predicted_ms: 897 } })), 263, "the server's own generation time still gives the rate")
  // Output that streams over seconds is still a rate.
  const streamed = await stream("lan/radiance", Array.from({ length: 10 }, () => text("tokens")), { completion_tokens: 36 })
  assert.deepEqual([streamed.record.burst, requestSpeed(streamed.record)], [undefined, 6])
})

test("requests that stop at their max_tokens are counted for the agent's session and named in its label", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-length-"))
  removeLast(t, workspace)
  const save = timingStore(workspace)
  const metadata = { sessionID: "ses_length", agent: "nurel-writer", reference: "main40-workers/worker" }
  const load = () => loadRequestTiming(workspace, "ses_length", "nurel-writer", "main40-workers/worker")
  await save({ ...metadata, outcome: "ended", finish: "stop", maxTokens: 65536, outputTokens: 400, outputMs: 2000 })
  assert.equal((await load()).lengthStops, undefined)
  await save({ ...metadata, outcome: "ended", finish: "length", maxTokens: 65536, outputTokens: 65536, outputMs: 300000 })
  assert.match(requestTimingLabel(await load()), /^Last request · length at max_tokens 65,536 · 1 stopped at max_tokens this session:/)
  await save({ ...metadata, live: { at: Date.now(), outputTokens: 30, outputMs: 500 } })
  assert.equal((await load()).lengthStops, 1, "a live sample keeps the count")
  await save({ ...metadata, outcome: "ended", finish: "length", maxTokens: 65536, outputTokens: 65536, outputMs: 300000 })
  await save({ ...metadata, outcome: "ended", finish: "tool_calls", maxTokens: 65536, outputTokens: 300, outputMs: 2000 })
  assert.equal((await load()).lengthStops, 2)
  assert.match(requestTimingLabel(await load()), /^Last request · tool_calls · 2 stopped at max_tokens this session:/)
})

test("a burst keeps the agent's last streamed rate on disk until another request streams", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-burst-"))
  removeLast(t, workspace)
  const save = timingStore(workspace)
  const metadata = { sessionID: "ses_burst", agent: "nurel-writer", reference: "lan/sglang" }
  const load = () => loadRequestTiming(workspace, "ses_burst", "nurel-writer", "lan/sglang")
  await save({ ...metadata, outcome: "ended", outputTokens: 400, outputMs: 2000 })
  await save({ ...metadata, outcome: "ended", outputTokens: 481, outputMs: 20, burst: true })
  assert.equal(requestSpeed(await load()), 200)
  await save({ ...metadata, outcome: "ended", outputTokens: 90, outputMs: 10, burst: true })
  assert.equal(requestSpeed(await load()), 200, "a second burst in a row still shows the last streamed rate")
  await save({ ...metadata, outcome: "ended", outputTokens: 300, outputMs: 2000 })
  assert.equal(requestSpeed(await load()), 150)
})

test("a live record keeps the last finished request's numbers beside it until the next one finishes", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-live-"))
  removeLast(t, workspace)
  const save = timingStore(workspace)
  const metadata = { sessionID: "ses_live", agent: "nurel", reference: "lan/glm" }
  await save({ ...metadata, outcome: "ended", inputTokens: 1000, outputTokens: 50, outputMs: 1000 })
  await save({ ...metadata, live: { at: 1, outputTokens: 30, outputMs: 500 } })
  const during = await loadRequestTiming(workspace, "ses_live", "nurel", "lan/glm")
  assert.deepEqual([during.inputTokens, during.outputTokens, during.live], [1000, 50, { at: 1, outputTokens: 30, outputMs: 500 }])
  await save({ ...metadata, outcome: "ended", inputTokens: 1100, outputTokens: 60, outputMs: 1000 })
  const after = await loadRequestTiming(workspace, "ses_live", "nurel", "lan/glm")
  assert.deepEqual([after.inputTokens, after.live], [1100, undefined])
})

test("first streamed tool delta, requested and forwarded effort survive timing storage without arguments", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-tool-delta-"))
  removeLast(t, workspace)
  const store = timingStore(workspace)
  const wire = frame({ choices: [{ delta: { tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "private-path" } }] }, finish_reason: "tool_calls" }],
    usage: { completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 0 } } }) + "data: [DONE]\n\n"
  const records = []
  const fetcher = generationFetch(async () => new Response(wire, { headers: { "content-type": "text/event-stream", "x-nurel-effort": "high" } }), settings,
    { onTiming(record) { records.push(record); return store(record) }, roles: { "nurel-writer": "coder" },
      adaptive: { applied: { session: "ses_parent", user: "msg_1", level: "low", phase: "inspect", profile: { levels: ["low", "high"] } } } })
  const init = request("ses_parent", "nurel-writer")
  init.headers["x-nurel-team-user"] = "msg_1"
  init.body = JSON.stringify({ ...JSON.parse(init.body), reasoning_effort: "low" })
  assert.equal(await (await fetcher(url, init)).text(), wire)
  const record = records[0]
  assert.deepEqual([record.requestedEffort, record.forwardedEffort, record.effortPhase, record.reasoningTokens], ["low", "high", "inspect", 0])
  assert.equal(record.firstOutputMs, record.firstToolMs)
  assert.ok(record.firstToolMs >= 0)
  assert.doesNotMatch(JSON.stringify(record), /private-path|Never save this prompt/)
})

test("reviewer usage follows the inference team's final counters without charging carried or estimated tokens", async (t) => {
  const { reasoningUsage } = await import("../src/thinking-continuity.js")
  const fixtures = JSON.parse(await readFile(new URL("./fixtures/reasoning-usage.json", import.meta.url), "utf8"))
  for (const item of fixtures.cases) {
    const usage = reasoningUsage(item.usage, item.streamed_reasoning)
    for (const [key, expected] of Object.entries(item.expect)) assert.equal(usage[key], expected, item.case + " " + key)
    const records = []
    const stream = [
      ...(item.streamed_reasoning ? [frame({ choices: [{ delta: { reasoning_content: "private" } }] })] : []),
      ...(item.partial_usage ?? []).map((usage) => frame({ usage })),
      frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: item.usage }), "data: [DONE]\n\n",
    ].join("")
    const send = generationFetch(async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
      settings, { onTiming: (record) => records.push(record) })
    assert.equal(await (await send(url, request("review", "reviewer"))).text(), stream)
    assert.equal(records.length, 1)
    const record = records[0]
    assert.equal(record.reasoningStatus, item.expect.status, item.case)
    assert.equal(record.reasoningTokens ?? null, item.expect.generated, item.case)
    assert.equal(record.reasoningEstimate, item.expect.estimate, item.case)
    assert.equal(record.outputTokens, item.usage.completion_tokens)
    const observed = { status: record.reasoningStatus, generated: record.reasoningTokens ?? null, residual: record.residualTokens ?? null,
      carried: record.carriedTokens, estimate: record.reasoningEstimate, visible: null, tool: null }
    for (const [key, expected] of Object.entries(item.expect)) assert.equal(observed[key], expected, item.case + " observer " + key)
    if (process.env.NUREL_TEST_REVIEW_RECEIPTS === "1")
      t.diagnostic("receipt " + JSON.stringify({ case: item.case, reader: usage, observer: observed }))
    assert.doesNotMatch(JSON.stringify(record), /private/)
  }
})

test("long active reasoning is observed separately from silence without retrying or counting later text", async () => {
  const { timingReport, formatTiming } = await import("../src/timing-log.js")
  const frames = Array.from({ length: 245 }, () => frame({ choices: [{ delta: { reasoning: "x".repeat(250) } }] }))
  const usage = { completion_tokens: 20000, reasoning_tokens: 18000 }
  const result = await stream("lan/reviewer", [...frames, text("done")], usage)
  assert.equal(result.record.longReasoning, true)
  assert.equal(result.record.preActionChars, 61250)
  assert.equal(result.record.reasoningTokens, 18000)
  const report = timingReport([{ kind: "model", ms: result.record.totalMs, ...result.record }])
  assert.match(formatTiming(report), /60,000 reasoning characters/)
  const early = await stream("lan/reviewer", [text("early"), ...frames], usage)
  assert.equal(early.record.longReasoning, undefined)
})

test("a final frame missing reasoning invalidates the earlier partial count", async () => {
  const partial = frame({ usage: { completion_tokens: 50, reasoning_tokens: 30 } })
  const { record } = await stream("lan/partial", [partial], { completion_tokens: 100 })
  assert.equal(record.reasoningStatus, "unknown")
  assert.equal(record.outputTokens, 100)
  assert.equal(record.reasoningTokens, undefined)
})

test("stream activity follows generated reasoning, text and tool arguments", async () => {
  const frames = [{ reasoning_content: "abc" }, { content: "def" }, { tool_calls: [{ function: { arguments: "ghi" } }] }]
    .flatMap((delta) => Array(6).fill(frame({ choices: [{ delta }] })))
  const result = await stream("custom/local", frames, { completion_tokens: 18 })
  assert.deepEqual([...new Set(result.phases)], ["thinking", "writing", "calling"])
  assert.equal(result.record.live, undefined)
})
