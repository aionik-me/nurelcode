import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { compactionTrigger } from "../src/compaction.js"
import { contextReport, contextStrategy, continuityLines, thinkingSummary } from "../src/context-strategy.js"
import { transcript } from "../src/engine/index.js"
import { foldedReasoning, retainReasoning } from "../src/generation-runtime.js"
import { CONTINUITY_CAP, connectModels, gatewayUpdates } from "../src/nurel-connect.js"
import { validateRegistry } from "../src/registry.js"
import { repetitionGuard } from "../src/repetition.js"
import { observeRequest, timingStore } from "../src/request-timing.js"
import { THINKING_HEADER, thinkingComment } from "../src/thinking-continuity.js"
import { watchThinking } from "../src/thinking-watch.js"
import { readTiming } from "../src/timing-log.js"
import { toolMarkup } from "../src/tool-markup.js"
import { soloRegistry } from "./fixtures/model-visible.js"
import { gatewayRegistry, sample } from "./fixtures/nurel-gateway.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

const encoder = new TextEncoder()
const frame = (delta, extra = {}) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`
const sse = (text, headers = {}) => new Response(text, { headers: { "content-type": "text/event-stream", ...headers } })
const REPORT = `: nurel-thinking {"v":1,"event":"acted","action":"guard","segments":3}\n\n`

async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-context-strategy-"))
  removeLast(t, directory)
  return directory
}

test("the decision point picks prune-at-compaction where the runtime's trigger is known and runtime compaction otherwise, as the launch configures it", () => {
  const registry = soloRegistry()
  const model = registry.providers.lan.models.glm
  const chosen = contextStrategy(registry, registry.providers.lan, model, { verified: true })
  assert.deepEqual(chosen, { strategy: "prune-at-compaction", trigger: compactionTrigger(registry, model, registry.providers.lan, true) })
  assert.deepEqual(contextStrategy({ ...registry, compaction: { auto: false } }, registry.providers.lan, model, { verified: true }), { strategy: "runtime-compaction" })
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(["lan/glm"]), {}, [])
  assert.equal(config.plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models["lan/glm"].trigger, chosen.trigger)
  const advertised = { ...model, gateway: { state: "ready", streams: 1, continuity: { mode: "server-compression", version: 1 } } }
  assert.deepEqual(contextStrategy(registry, registry.providers.lan, advertised, { verified: true }).continuity, { mode: "server-compression", version: 1 },
    "an advertised continuity is reported beside a strategy NurelCode picks as before")
  assert.equal(contextStrategy(registry, registry.providers.lan, advertised, { verified: true }).strategy, "prune-at-compaction")
})

test("a gateway's caps.context.continuity is kept on the model it offers, a change is noted, and the registry accepts only its mode and version", async () => {
  assert.equal(CONTINUITY_CAP, "continuity")
  const doc = structuredClone(sample)
  doc.models[0].caps = { ...doc.models[0].caps, context: { continuity: { mode: "server-compression", version: 1, extra: true } } }
  doc.models[1].caps = { ...doc.models[1].caps, context: { continuity: { mode: "Server Compression!", version: 1 } } }
  const models = Object.fromEntries(connectModels(doc).map((entry) => [entry.model.id, entry.model]))
  assert.deepEqual(models[doc.models[0].alias].gateway.continuity, { mode: "server-compression", version: 1 })
  assert.equal(models[doc.models[1].alias].gateway.continuity, undefined, "an unreadable value is left out")
  const registry = await gatewayRegistry()
  const update = gatewayUpdates(registry, "nurel", doc).find((item) => item.model?.id === doc.models[0].alias)
  assert.ok(update.notes.includes("advertises server thinking continuity (server-compression, version 1)"))
  const saved = structuredClone(registry)
  saved.providers.nurel.models[update.alias] = update.model
  assert.doesNotThrow(() => validateRegistry(saved))
  saved.providers.nurel.models[update.alias].gateway.continuity = { mode: "x", version: "1" }
  assert.throws(() => validateRegistry(saved), /Invalid gateway settings/)
})

test("a request's record keeps the mode header, usage.nurel_thinking with unknown fields and the nurel-thinking comment, and the timing log keeps them with compactions", async (t) => {
  const directory = await folder(t)
  const usage = { prompt_tokens: 900, completion_tokens: 40, nurel_thinking: { v: 1, segments: 3, injected_tokens_ub: 120, exact: false, action: "guard", reason: "loop", future: { folds: 2, nested: { deep: 1 } }, list: [1] } }
  const wire = `${frame({ content: "ok" })}${frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}${REPORT}data: [DONE]\n\n`
  const records = []
  const observed = replyStream(sse(wire, { [THINKING_HEADER]: "Guard" }), { observers: [observeRequest({ agent: transcript.summaryAgent, reference: "lan/glm", sessionID: "ses_s" }, performance.now(), { onTiming: (record) => records.push(record) })] })
  assert.equal(await observed.text(), wire, "the stream reaches the runtime byte for byte")
  assert.deepEqual(records[0].thinking, { mode: "guard", usage: { v: 1, segments: 3, injected_tokens_ub: 120, exact: false, action: "guard", reason: "loop", future: { folds: 2 } },
    events: [{ v: 1, event: "acted", action: "guard", segments: 3 }] })
  await timingStore(directory)({ ...records[0], sessionID: "ses_s", agent: transcript.summaryAgent, totalMs: 10 })
  const [entry] = await readTiming(directory)
  assert.deepEqual([entry.summary, entry.thinking.mode, entry.thinking.usage.segments], [true, "guard", 3])
  const plain = []
  await replyStream(sse(`${frame({ content: "ok" })}data: [DONE]\n\n`), { observers: [observeRequest({}, performance.now(), { onTiming: (record) => plain.push(record) })] }).text()
  assert.equal(plain[0].thinking, undefined, "a server that reports nothing leaves no thinking record")
  const odd = []
  await replyStream(sse(`${frame({ content: "ok" })}data: [DONE]\n\n`, { [THINKING_HEADER]: "<b>extend</b>" }), { observers: [observeRequest({}, performance.now(), { onTiming: (record) => odd.push(record) })] }).text()
  assert.equal(odd[0].thinking, undefined, "a mode that is not a word is left out")
  assert.deepEqual(thinkingComment(": nurel-thinking {\"event\":\"fold\"}"), { event: "fold" })
  assert.equal(thinkingComment(": ping"), undefined)
})

test("generation show's context section and tune's evidence sum what the server reported per model, with reasoning, compactions and cache reuse", () => {
  const registry = soloRegistry()
  registry.providers.lan.models.glm.gateway = undefined
  const request = (extra) => ({ kind: "model", at: 1, ms: 5, agent: "nurel", reference: "lan/glm", inputTokens: 1000, cachedTokens: 800, ...extra })
  const entries = [
    request({ reasoningTokens: 300, thinking: { mode: "observe", usage: { v: 1, segments: 2, injected_tokens_ub: 10, exact: true, action: "none" } } }),
    request({ reasoningTokens: 900, finish: "length", thinking: { mode: "guard", usage: { v: 1, segments: 1, injected_tokens_ub: 5, exact: true, action: "trim" }, events: [{ event: "acted" }] } }),
    request({ summary: true, cachedTokens: 0 }),
    request({ reference: "ollama/other", thinking: { mode: "observe" } }),
  ]
  const summary = thinkingSummary(entries, (reference) => reference === "lan/glm")
  assert.deepEqual(summary, { requests: 3, thinking: { reported: 2, modes: { observe: 1, guard: 1 }, acted: 1, stops: {}, granted: {}, fellBack: {}, usage: { segments: 3, injected_tokens_ub: 15 },
    values: { "exact=true": 2, "action=none": 1, "action=trim": 1 } },
    extend: { replies: 0, folds: 0, reasoning: { generated: 0, carried: 0 }, excised: {}, budgetUsed: 0, segments: { count: 0, prompt: 0, cached: 0 }, contextTokens: { median: null, p90: null } },
    reasoningTokens: { replies: 2, median: 900, p90: 900 }, cutOffs: 1, compactions: 1, cacheReuse: 0.53,
    comparison: { extend: { requests: 0, compactions: 0, watchdog: 0 }, other: { requests: 2, compactions: 1, watchdog: 0 } } })
  const report = contextReport(registry, "main", entries)
  assert.equal(report.strategy, "prune-at-compaction")
  assert.deepEqual(report.observed, summary)
  const lines = continuityLines(registry, "/weights/glm.gguf", entries)
  assert.equal(lines[1], "Of 3 requests, 2 carried a thinking continuity report (observe 1, guard 1), and it acted on 1.")
  assert.match(lines.join("\n"), /Summed usage\.nurel_thinking fields: segments 3, injected_tokens_ub 15\.[\s\S]*median 900, 90th percentile 900; 1 replies cut off; 1 compactions; cache reuse 0\.53\./)
  assert.deepEqual(continuityLines(registry, "/weights/glm.gguf", entries.map((entry) => ({ ...entry, thinking: undefined }))), [], "nothing reported, nothing said")
})

// A reply that reasons past the watchdog's threshold of 50 tokens (about two tokens an event), then acts,
// streamed one event a read as a server sends it.
function longThought({ headers = {}, comment = () => "" } = {}) {
  const events = [...Array.from({ length: 120 }, (_, index) => `${comment(index)}${frame({ reasoning_content: `s${index} ` })}`),
    frame({ content: "Acting." }), frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"]
  return new Response(new ReadableStream({ pull(output) {
    const next = events.shift()
    if (next === undefined) return output.close()
    output.enqueue(encoder.encode(next))
  } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream", ...headers } })
}

async function watched(response) {
  const trips = []
  const stream = replyStream(response, { observers: [watchThinking({ threshold: 50, body: { messages: [] }, stop: () => {}, onTrip: (trip) => trips.push(trip),
    reissue: async () => sse(`${frame({ content: "Acting." })}data: [DONE]\n\n`) })] })
  return { text: await stream.text(), trips }
}

// The extend handshake itself is test/thinking-continuity.test.js's.
test("progress comments pass through the watchdog to the runtime, and outside extend they hold nothing back", async () => {
  const progress = await watched(longThought({ comment: (index) => index % 10 === 0 ? ": nurel-thinking {\"event\":\"progress\"}\n\n" : "" }))
  assert.match(progress.text, /: nurel-thinking \{"event":"progress"\}/, "the comments pass through to the runtime")
  assert.deepEqual(progress.trips.map((trip) => trip.outcome), ["reissued"], "without the response's extend, a long thought trips")
  assert.deepEqual((await watched(longThought({ headers: { [THINKING_HEADER]: "observe" } }))).trips.map((trip) => trip.outcome), ["reissued"], "observe mode changes nothing")
})

test("a server's nurel-thinking comment passes untouched through the tool-markup reader, the repetition guard and the watchdog", async () => {
  const wire = `${frame({ content: "Done." })}${frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}${REPORT}data: [DONE]\n\n`
  assert.equal(await replyStream(sse(wire), { observers: [toolMarkup({ offered: new Map(), model: "m" })] }).text(), wire)
  assert.equal(await replyStream(sse(wire), { abort: new AbortController(), observers: [repetitionGuard()] }).text(), wire)
  assert.match((await watched(sse(wire))).text, /: nurel-thinking \{"v":1,"event":"acted","action":"guard","segments":3\}/)
  // A comment in the same block as an event the reader rewrites is kept, as a block of its own before it.
  const together = `: nurel-thinking {"event":"fold"}\n${frame({ content: "Done." }).trimEnd()}\n\n${frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}data: [DONE]\n\n`
  assert.match(await replyStream(sse(together), { observers: [toolMarkup({ offered: new Map([["read", {}]]), model: "m" })] }).text(), /^: nurel-thinking \{"event":"fold"\}\n\ndata: /)
  const finishing = `${frame({ content: "Done." })}: nurel-thinking {"event":"acted"}\n${frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }).trimEnd()}\n\ndata: [DONE]\n\n`
  assert.match(await replyStream(sse(finishing), { observers: [toolMarkup({ offered: new Map([["read", {}]]), model: "m" })] }).text(), /: nurel-thinking \{"event":"acted"\}\n\n(?:data: .*\n\n)*data: \{[^\n]*"finish_reason":"stop"/)
})

test("a reply without fold markers goes back as stored", () => {
  const message = { info: { role: "assistant", id: "a" }, parts: [{ type: "reasoning", text: "long reasoning" }, { type: "text", text: "done" }] }
  assert.equal(foldedReasoning(message), message)
  const messages = [{ info: { role: "user", id: "u", model: { providerID: "lan", modelID: "glm" } }, parts: [{ type: "text", text: "go" }] }, message]
  assert.deepEqual(retainReasoning(messages, {}), messages)
})
