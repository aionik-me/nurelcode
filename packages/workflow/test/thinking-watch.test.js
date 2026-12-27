import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { generationFetch, retainReasoning } from "../src/generation-runtime.js"
import { THINKING_ERROR, WATCH_MARK, watchThinking } from "../src/thinking-watch.js"
import { generationReport, thinkingWatch } from "../src/generation.js"
import { lowerEffort } from "../src/effort-policy.js"
import { outputBudgets } from "../src/output-budget.js"
import { continueRun } from "../src/headless-run.js"
import { planningWindow } from "../src/run-window.js"
import { validateRegistry } from "../src/registry.js"
import { newRegistry } from "../src/endpoint-setup.js"
import { formatTiming, timingReport } from "../src/timing-log.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

const encoder = new TextEncoder()
const frame = (delta, extra = {}) => `data: ${JSON.stringify({ id: "chatcmpl-w", object: "chat.completion.chunk", model: "Qwen3.6-35B-A3B", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`
const effort = { levels: ["low", "medium", "high"], default: "high", transport: "openai", prefixChanges: false }

// Varied reasoning, as a model that overthinks writes it (identical lines would stop at the repetition guard).
const musing = (index) => `Step ${index}: I could inspect file_${index}.js, check boundary ${index * 23}, and compare it with test_${index}. `

// A stand-in server whose reply reasons forever: one event per read, until it is stopped.
function forever(state, next = (index) => frame({ reasoning_content: musing(index) })) {
  return new Response(new ReadableStream({
    pull(output) {
      state.events = (state.events ?? 0) + 1
      output.enqueue(encoder.encode(next(state.events)))
    },
    cancel() { state.cancelled = true },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
}

const reply = (events) => new Response(`${events.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
const acting = () => reply([frame({ content: "Acting now." }), frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })])

// What the runtime's SDK assembles from a stream.
async function read(response) {
  const text = await response.text()
  return text.split("\n\n").map((block) => block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("")).filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data).choices?.[0]).reduce((shown, choice) => ({ reasoning: shown.reasoning + (choice?.delta?.reasoning_content ?? ""), content: shown.content + (choice?.delta?.content ?? ""),
      finish: choice?.finish_reason ?? shown.finish }), { reasoning: "", content: "", finish: null })
}

function wrapped(answers, { policy = { context: 131072, watch: { coordinator: 4096, coder: 4096 }, effort }, host = "qwen.lan:8080", planningWindow } = {}) {
  const sent = []
  const guards = []
  const records = []
  const fetcher = generationFetch(async (_url, init) => {
    sent.push({ body: JSON.parse(init.body), signal: init.signal })
    return answers.shift()(init)
  }, { "lan/qwen": policy }, { planningWindow, onGuard: (entry) => guards.push(entry), onTiming: (record) => records.push(record), roles: { nurel: "coordinator", "nurel-writer": "coder", "code-review": "reviewer" } })
  const ask = (body, agent = "nurel") => fetcher(`http://${host}/v1/chat/completions`, { method: "POST",
    headers: { "x-nurel-generation": "lan/qwen", "x-nurel-agent": agent, "x-session-affinity": "ses_watch" },
    body: JSON.stringify({ model: "Qwen3.6-35B-A3B", stream: true, reasoning_effort: "high", ...body }) })
  return { sent, guards, records, ask }
}

test("a reply that reasons forever is stopped once and asked again with the advice, one effort level lower", async () => {
  const first = {}
  const run = wrapped([() => forever(first), () => acting()])
  const shown = await read(await run.ask({ messages: [{ role: "system", content: "You are main." }, { role: "user", content: "Fix the build." }] }))
  assert.equal(run.sent.length, 2, "asked again once")
  assert.equal(run.sent[0].signal.aborted, true, "the first attempt's request was stopped")
  assert.equal(first.cancelled, true)
  assert.ok(first.events < 400, `the first attempt was read only to its limit (${first.events} events)`)
  // The second request: the advice on the user's message, and one effort level lower.
  const again = run.sent[1].body
  assert.match(again.messages.at(-1).content, /^Fix the build\.\n\n\[NurelCode\] Your previous attempt at this reply thought for about [\d,]+ tokens without acting, so NurelCode stopped it\. Think briefly, then act: write long code to files in small parts with the write\/edit tools, then call the tool you need\.$/)
  assert.equal(again.reasoning_effort, "medium")
  assert.deepEqual(again.messages.slice(0, -1), run.sent[0].body.messages.slice(0, -1), "the rest of the request is the same")
  // The runtime reads one reply: the reasoning so far, the watchdog's line, then the new reply.
  assert.match(shown.reasoning, /^(Step \d+: I could inspect file_\d+\.js, check boundary \d+, and compare it with test_\d+\. )+\n\n\[NurelCode thinking watchdog: stopped after about [\d,]+ tokens without an action; asked again at effort medium\.\]\n\n$/)
  assert.deepEqual([shown.content, shown.finish], ["Acting now.", "stop"])
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(run.guards.map((entry) => [entry.guard, entry.outcome, entry.threshold, entry.effort, entry.role, entry.model, entry.server]),
    [["thinking", "reissued", 4096, { from: "high", to: "medium" }, "coordinator", "Qwen3.6-35B-A3B", "qwen.lan:8080"]])
  assert.ok(run.guards[0].tokens > 4096 && run.guards[0].tokens < 4200)
  assert.deepEqual([run.records.at(-1).watchdog, run.records.at(-1).thinkTokens, run.records.at(-1).finish], ["reissued", 0, "stop"])
  // A tool step: the advice follows its tool result as the user's word.
  const step = wrapped([() => forever({}), () => acting()])
  await read(await step.ask({ messages: [{ role: "user", content: "Fix it." }, { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "file text" }] }))
  assert.deepEqual(step.sent[1].body.messages.slice(-2).map((message) => message.role), ["tool", "user"])
})

test("a second trip in a row is reported, not asked again", async () => {
  const run = wrapped([() => forever({}), () => forever({})])
  await assert.rejects(read(await run.ask({ messages: [{ role: "user", content: "Fix the build." }] })), (error) => {
    assert.equal(error.name, "NurelThinkingError")
    assert.ok(error.message.startsWith(THINKING_ERROR))
    assert.match(error.message, /its limit is 4,096\. Ask for a smaller first step, or raise the limit with nurelcode generation set --thinking\.$/)
    return true
  })
  assert.equal(run.sent.length, 2)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(run.guards.map((entry) => entry.outcome), ["reissued", "reported"])
  assert.equal(run.records.at(-1).watchdog, "reported")
})

test("the watchdog leaves alone a capped request, a reply that acted, a summary and a model with nothing to lower", async () => {
  const long = (first) => reply([...Array.from({ length: 900 }, (_, index) => frame({ reasoning_content: musing(index) })), ...first])
  const finish = frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
  // A server that takes a thinking cap: the request carries it, and the cap applies instead.
  const budget = { maxTokens: 120000, thinking: 32768, answer: 16384, room: true, field: "thinking_budget_tokens" }
  const capped = wrapped([() => long([frame({ content: "Done." }), finish])], { policy: { context: 131072, budgets: { coordinator: budget }, watch: { coordinator: 4096 } }, host: "capped.lan:8080" })
  const kept = await read(await capped.ask({ messages: [{ role: "user", content: "Go." }] }))
  assert.equal(capped.sent.length, 1)
  assert.equal(capped.sent[0].body.thinking_budget_tokens, 32768)
  assert.deepEqual([kept.content, kept.reasoning.includes(WATCH_MARK)], ["Done.", false])
  // The same server refusing its cap: the request goes without it, and is watched.
  const refused = wrapped([() => Response.json({ error: { message: "unknown field thinking_budget_tokens" } }, { status: 400 }), () => forever({}), () => acting()],
    { policy: { context: 131072, budgets: { coordinator: budget }, uncapped: { coordinator: { ...budget, field: undefined } }, watch: { coordinator: 4096 } }, host: "refuses.lan:8080" })
  await read(await refused.ask({ messages: [{ role: "user", content: "Go." }] }))
  assert.deepEqual([refused.sent.length, refused.sent[1].body.thinking_budget_tokens, refused.sent[2].body.messages.at(-1).content.includes("[NurelCode]")], [3, undefined, true])
  // A reply that began to act is never cut, however long it reasons afterwards; nor is a role not watched.
  for (const [events, agent] of [[[frame({ content: "Checking." }), ...Array.from({ length: 900 }, (_, index) => frame({ reasoning_content: musing(index) })), finish], "nurel"],
    [[frame({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] }), ...Array.from({ length: 900 }, (_, index) => frame({ reasoning_content: musing(index) })), finish], "nurel"],
    [[...Array.from({ length: 900 }, (_, index) => frame({ reasoning_content: musing(index) })), finish], "code-review"]]) {
    const run = wrapped([() => reply(events)])
    await read(await run.ask({ messages: [{ role: "user", content: "Go." }] }, agent))
    assert.equal(run.sent.length, 1)
  }
  // A summary is never watched.
  const summary = wrapped([() => long([frame({ content: "Summary." }), finish])])
  await read(await summary.ask({ messages: [{ role: "user", content: "Summarize." }] }, "compaction"))
  assert.equal(summary.sent.length, 1)
  // Reasoning a server leaves in the text as a <think> block counts; text after </think> is acting.
  const inline = wrapped([() => forever({}, (index) => frame({ content: index === 1 ? "<thi" : index === 2 ? "nk>\n" : musing(index) })), () => acting()])
  await read(await inline.ask({ messages: [{ role: "user", content: "Go." }] }))
  assert.equal(inline.sent.length, 2)
  const answered = wrapped([() => reply([frame({ content: "<think>short</think>\n\nThe answer." }), ...Array.from({ length: 900 }, (_, index) => frame({ content: musing(index) })), finish])])
  await read(await answered.ask({ messages: [{ role: "user", content: "Go." }] }))
  assert.equal(answered.sent.length, 1)
  // A model whose effort change rereads its cached prompt keeps its level; levels never go down to none.
  const sent = []
  const kept2 = replyStream(forever({}), { observers: [watchThinking({ threshold: 4096, body: { messages: [{ role: "user", content: "Go." }], reasoning_effort: "max" },
    effort: { levels: ["low", "high", "max"], default: "max", transport: "llama.cpp", prefixChanges: true }, stop: () => {}, reissue: async (body) => { sent.push(body); return acting() } })] })
  await read(kept2)
  assert.equal(sent[0].reasoning_effort, "max")
  assert.equal(lowerEffort(["none", "low", "medium", "high"], "low"), undefined)
  assert.equal(lowerEffort(["none", "low", "medium", "high"], "high"), "medium")
  assert.equal(lowerEffort(["low", "max"], "high"), "low", "a level the model lacks is placed by name")
})

test("a reply that acted or finished within what was read is never stopped, however its reasoning was counted", async () => {
  // Long reasoning in one event, the answer in the next, both in one read (as a stand-in server, or a
  // gateway that batches, sends them): it acted.
  const reasoning = "Reasoning remains byte-identical across turns. ".repeat(3600) + "End."
  const batched = wrapped([() => reply([frame({ reasoning_content: reasoning }), frame({ content: "Complete visible answer." }, { choices: [{ index: 0, delta: { content: "Complete visible answer." }, finish_reason: "stop" }] })])],
    { policy: { context: 65536, watch: { coordinator: 32768 }, repetitionGuard: false } })
  const whole = await read(await batched.ask({ messages: [{ role: "user", content: "First user turn." }] }))
  assert.deepEqual([batched.sent.length, whole.reasoning === reasoning, whole.content, whole.finish], [1, true, "Complete visible answer.", "stop"])
  // A reply cut off at its length limit, whose final chunk's usage counts the whole reply past the
  // threshold: it ended, and the cut-off recovery continues it (src/cut-off.js), not the watchdog.
  const cut = wrapped([() => reply([frame({ reasoning_content: "Planning the fixture biplane: fuselage, two wings, struts, a propeller." }),
    frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 16384, total_tokens: 16394 } })])],
    { policy: { context: 131072, watch: { coordinator: 10922 } } })
  const ended = await read(await cut.ask({ messages: [{ role: "user", content: "Cut-off fixture turn" }] }))
  assert.deepEqual([cut.sent.length, ended.finish, ended.reasoning.includes(WATCH_MARK)], [1, "length", false])
  // Reasoning past the threshold that finished without acting, all in one read: also left as it ended.
  const finished = wrapped([() => reply([...Array.from({ length: 900 }, (_, index) => frame({ reasoning_content: musing(index) })), frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })])])
  assert.equal((await read(await finished.ask({ messages: [{ role: "user", content: "Go." }] }))).finish, "stop")
  assert.equal(finished.sent.length, 1)
})

test("a reply the watchdog stopped keeps only its reasoning after the mark in later requests; a reported one keeps none", () => {
  const assistant = (parts, error) => ({ info: { id: `msg_${parts.length}`, role: "assistant", ...(error ? { error } : {}) }, parts })
  const messages = [{ info: { id: "msg_u", role: "user", model: { providerID: "lan", modelID: "qwen" } }, parts: [] },
    assistant([{ type: "reasoning", text: `Runaway thought. Runaway thought.\n\n${WATCH_MARK} stopped after about 33,000 tokens without an action; asked again at effort medium.]\n\nRead the file.` }, { type: "tool", tool: "read" }]),
    assistant([{ type: "reasoning", text: "Looping." }, { type: "text", text: "partial" }], { name: "UnknownError", data: { message: `${THINKING_ERROR} It reached about 4,200 tokens.` } })]
  const retained = retainReasoning(messages, { "lan/qwen": {} })
  assert.deepEqual(retained[1].parts, [{ type: "reasoning", text: "Read the file." }, { type: "tool", tool: "read" }])
  assert.deepEqual(retained[2].parts, [])
  assert.equal(messages[1].parts[0].text.startsWith("Runaway"), true, "stored history is unchanged")
})

test("generation show names each role's thinking limit where nothing else bounds it", async () => {
  const registry = (model, provider = {}) => validateRegistry({ ...structuredClone(base), providers: { lan: { kind: "openai-compatible", baseURL: "http://192.168.1.20:8080/v1", ...provider, models: { qwen: { id: "Qwen3.6-35B-A3B", tools: true, context: 262144, outputMode: "server", ...model } } } } })
  const base = { ...(await newRegistry()), main: "lan/qwen" }
  const report = generationReport(registry({ reasoning: true }))
  assert.deepEqual(Object.fromEntries(Object.entries(report.thinkingWatch).filter(([key]) => key !== "note")), { coordinator: 32768, coder: 16384, reviewer: 65536, council: 32768 })
  assert.match(report.thinkingWatch.note, /stopped and asked once more.*Plans and fixed deep tasks are exempt/)
  assert.equal(generationReport(registry({ reasoning: false })).thinkingWatch, "off: not a thinking model")
  assert.match(generationReport(registry({ reasoning: true }, { baseURL: "https://api.example.com/v1" })).thinkingWatch, /^off: not a server of the user's own/)
  // The user's own limits: a number per role, server for none; a small output keeps a floor.
  const own = registry({ reasoning: true, generation: { roles: { coder: { thinkingTokens: 8000 }, reviewer: { thinkingTokens: "server" } } } }).providers.lan
  assert.deepEqual(thinkingWatch(own, own.models.qwen), { coordinator: 32768, coder: 8000, council: 32768 })
  const small = registry({ reasoning: true, outputMode: "manual", output: 4096 }).providers.lan
  assert.equal(thinkingWatch(small, small.models.qwen).coordinator, 4096)
  // A model nothing says thinks is watched as one that may: a cut turn is what costs.
  const unknown = registry({}).providers.lan
  assert.equal(thinkingWatch(unknown, unknown.models.qwen).coder, outputBudgets({ ...unknown.models.qwen, reasoning: true }, unknown).coder.thinking)
})

test("a headless run whose reply the watchdog reported ends with its message and exit code 3", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-watch-run-"))
  removeLast(t, folder)
  const file = path.join(folder, "outcome.jsonl")
  await writeFile(file, `${JSON.stringify({ sessionID: "ses_run", messageID: "msg_stop", agent: "nurel", providerID: "lan", modelID: "qwen", finish: null, tokens: null, stopped: "thinking", continue: false })}\n`)
  const lines = []
  const started = []
  const ended = await continueRun({ code: 0, signal: null }, { runtime: (...args) => started.push(args), outcome: file, args: ["run", "Fix it"], log: (line) => lines.push(line) })
  assert.deepEqual([ended.code, ended.continued, started.length], [3, false, 0])
  assert.match(lines[0], /^NurelCode: Main thought past its thinking limit without acting twice in a row \(the thinking watchdog asked again once\), so the run stops here \(exit code 3\)\./)
  // nurelcode timing counts the watchdog's stops per model.
  const at = Date.now()
  const report = timingReport([{ kind: "model", at, agent: "nurel", session: "s", reference: "lan/qwen", ms: 1 },
    { kind: "guard", at, ms: 0, agent: "nurel", session: "s", reference: "lan/qwen", server: "qwen.lan:8080", guard: "thinking", outcome: "reissued" },
    { kind: "guard", at, ms: 0, agent: "nurel", session: "s", reference: "lan/qwen", server: "qwen.lan:8080", guard: "thinking", outcome: "reported" }])
  assert.match(formatTiming(report), /lan\/qwen \(qwen\.lan:8080\): 1 reply stopped thinking past the limit without acting and asked again; 1 stopped a second time in a row and reported, in 1 request/)
})

// A stream that closes after `count` events of `next`, with no finish and no [DONE] (a dropped
// connection): long enough to pass the threshold while it still streams.
function closing(count, next) {
  const state = { index: 0 }
  return new Response(new ReadableStream({
    pull(output) {
      if (++state.index > count) return output.close()
      output.enqueue(encoder.encode(next(state.index)))
    },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
}

// The parts a runtime keeps from a stream: contiguous text or reasoning deltas, one part each.
async function partsOf(response) {
  const deltas = (await response.text()).split("\n\n").map((block) => block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join(""))
    .filter((data) => data && data !== "[DONE]").map((data) => JSON.parse(data).choices?.[0]?.delta ?? {})
    .flatMap((delta) => [...typeof delta.reasoning_content === "string" ? [{ type: "reasoning", text: delta.reasoning_content }] : [], ...typeof delta.content === "string" ? [{ type: "text", text: delta.content }] : []])
  return deltas.reduce((parts, part) => parts.at(-1)?.type === part.type ? [...parts.slice(0, -1), { ...parts.at(-1), text: parts.at(-1).text + part.text }] : [...parts, part], [])
}

test("thinking a server left in the text, once stopped, is closed, marked and left out of later requests", async () => {
  const run = wrapped([() => forever({}, (index) => frame({ content: index === 1 ? "<think>" : musing(index) })), () => acting()])
  const parts = await partsOf(await run.ask({ messages: [{ role: "user", content: "Go." }] }))
  assert.equal(run.sent.length, 2)
  assert.deepEqual(parts.map((part) => part.type), ["text"])
  assert.match(parts[0].text, /^<think>(Step \d+: [^\n]+ )+<\/think>\n\n\[NurelCode thinking watchdog: stopped after about [\d,]+ tokens without an action; asked again at effort medium\.\]\n\nActing now\.$/)
  const retained = retainReasoning([{ info: { id: "msg_u", role: "user", model: { providerID: "lan", modelID: "qwen" } }, parts: [] }, { info: { id: "msg_a", role: "assistant" }, parts }], { "lan/qwen": {} })
  assert.deepEqual(retained[1].parts, [{ type: "text", text: "Acting now." }], "the stopped attempt's text never reaches a later request")
  // An attempt that wrote both a reasoning field and text is marked in both, and both are cut there.
  const both = wrapped([() => forever({}, (index) => frame(index % 2 ? { reasoning_content: musing(index) } : { content: index === 2 ? "<think>" : musing(index) })), () => acting()])
  const mixed = await partsOf(await both.ask({ messages: [{ role: "user", content: "Go." }] }))
  const kept = retainReasoning([{ info: { id: "msg_u", role: "user", model: { providerID: "lan", modelID: "qwen" } }, parts: [] }, { info: { id: "msg_a", role: "assistant" }, parts: mixed }], { "lan/qwen": {} })
  assert.doesNotMatch(JSON.stringify(kept[1].parts), /Step \d+|<think>/)
  assert.equal(kept[1].parts.filter((part) => part.type === "text").map((part) => part.text).join(""), "Acting now.")
})

test("a server's output count of 0, or one that stops moving, does not keep the watchdog from counting the reasoning", async () => {
  for (const usage of [() => ({ completion_tokens: 0 }), () => ({ completion_tokens: 12 })]) {
    const run = wrapped([() => closing(900, (index) => frame({ reasoning_content: musing(index) }, { usage: usage(index) })), () => acting()])
    await read(await run.ask({ messages: [{ role: "user", content: "Go." }] }))
    assert.equal(run.sent.length, 2, `asked again with usage ${JSON.stringify(usage(1))}`)
  }
  // A count that moves with the reasoning is the server's own and is used as it is: still under the limit here.
  const counted = wrapped([() => closing(900, (index) => frame({ reasoning_content: musing(index) }, { usage: { completion_tokens: index } })), () => acting()])
  await read(await counted.ask({ messages: [{ role: "user", content: "Go." }] }))
  assert.equal(counted.sent.length, 1, "900 tokens by the server's own count stay under 4096")
})

test("a reply the watchdog asked again publishes the advised request's fields and no certificate of the stopped one's wire", async (t) => {
  const { summaryFrames } = await import("../src/summary-frames.js")
  const { cacheLayoutStore } = await import("../src/cache-layout-store.js")
  const { summaryPrefixStore } = await import("../src/summary-prefix-store.js")
  const { prefixState } = await import("../src/prefix-trace.js")
  const { CAPABILITIES } = await import("../src/engine/index.js")
  for (const retry of [false, true]) {
    const directory = await mkdtemp(path.join(tmpdir(), "nurel-watch-frame-"))
    removeLast(t, directory)
    await (await cacheLayoutStore(directory)).admit("ses_wire", undefined, 0)
    const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
    const head = [{ info: { id: "msg_wire", role: "user", sessionID: "ses_wire" }, parts: [{ id: "prt_wire", sessionID: "ses_wire", messageID: "msg_wire", type: "text", text: "Original evidence" }] }]
    const frames = summaryFrames({ directory: "/fixture", client: {} }, directory)
    t.after(() => frames.dispose())
    frames.history(head)
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel", [CAPABILITIES.sessionHeader]: "ses_wire" }
    frames.headers({ sessionID: "ses_wire", agent: "nurel", message: { id: "msg_wire" }, model }, headers)
    const body = { model: "wire-fixture", stream: true, reasoning_effort: "high", messages: [{ role: "system", content: "Frozen system" }, { role: "user", content: "Original evidence" }] }
    const store = summaryPrefixStore(directory)
    const sent = []
    const url = "http://review.invalid/v1/chat/completions"
    const fetcher = generationFetch(async (_url, init) => {
      sent.push(JSON.parse(init.body))
      return retry && sent.length === 1 ? forever({}) : acting()
    }, { "lan/fixture": { repetitionGuard: false, watch: { coordinator: 4096 }, effort } }, { prefixStore: store, prefixState: prefixState(directory), roles: { nurel: "coordinator" },
      prepareFrame: (token, value, context) => frames.prepare(token, value, context), currentFrame: frames.current, forgetFrame: frames.forget })
    await (await fetcher(url, { method: "POST", headers, body: JSON.stringify(body) })).text()
    const prefix = await store.load(JSON.stringify([url, body.model, undefined, "ses_wire"]))
    assert.equal(sent.length, retry ? 2 : 1)
    assert.equal(prefix.fields.reasoning_effort, sent.at(-1).reasoning_effort, "the prefix carries the completed request's fields")
    assert.equal(Boolean(prefix.historyProof), !retry, retry ? "the stopped attempt's certificate is retired" : "a request that completed as sent keeps its certificate")
  }
})

test("a retry's final markup call is recovered on its own, whatever the stopped attempt left open", async () => {
  const block = '<tool_call>{"name":"read","arguments":{"filePath":"a.txt"}}</tool_call>'
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"], additionalProperties: false } } }]
  for (const open of [false, true]) {
    const run = wrapped([() => forever({}, (index) => frame({ reasoning_content: index === 1 && open ? "<tool_call>" : musing(index) })),
      () => reply([frame({ reasoning_content: block }), frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })])],
    { policy: { context: 32768, watch: { coordinator: 4096 }, toolMarkup: true, repetitionGuard: false } })
    const text = await (await run.ask({ model: "qwen", tools, messages: [{ role: "user", content: "Read the file." }] })).text()
    const events = text.split("\n\n").map((block) => block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("")).filter((data) => data && data !== "[DONE]").map((data) => JSON.parse(data))
    assert.equal(run.sent.length, 2)
    assert.deepEqual(events.flatMap((event) => event.choices?.[0]?.delta?.tool_calls ?? []).map((call) => call.function.name), ["read"], `old open block: ${open}`)
    assert.doesNotMatch(text, /nurel-retry-/, "the boundary never reaches the runtime")
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(run.guards.filter((entry) => entry.guard === "tool-call").map((entry) => entry.outcome), ["recovered"])
  }
})

test("only a matched routine adaptive request can use the deep writer watchdog", async () => {
  for (const [phase, user, watched] of [["check", "u", true], ["diagnose", "u", false], ["build", "u", false], ["check", "previous", false]]) {
    const records = []
    const level = phase === "check" ? "medium" : "high"
    const answers = [() => closing(240, (index) => frame({ reasoning_content: musing(index) })), acting]
    const send = generationFetch(async () => answers.shift()(), { "lan/qwen": { context: 131072, adaptiveWatch: 4096, effort } },
      { onTiming: (record) => records.push(record), roles: { "nurel-writer": "coder" }, adaptive: { applied: { session: "s", user, level, phase, profile: effort } } })
    await read(await send("http://fixture.invalid/v1/chat/completions", {
      headers: { "x-nurel-generation": "lan/qwen", "x-nurel-agent": "nurel-writer", "x-session-affinity": "s", "x-nurel-team-user": "u" },
      body: JSON.stringify({ model: "qwen", stream: true, reasoning_effort: level, messages: [{ role: "user", content: "test" }] }),
    }))
    assert.equal(answers.length, watched ? 0 : 1)
    assert.equal(records[0].requestedEffort, watched ? "low" : level)
    assert.equal(records[0].effortPhase, user === "u" ? phase : undefined)
  }
})

test("deep writers bound image reasoning without requiring an effort profile or limiting text work", async () => {
  for (const image of [true, false]) {
    const sent = []
    const send = generationFetch(async (_url, init) => {
      sent.push(init)
      return sent.length === 1 ? closing(240, (index) => frame({ reasoning_content: musing(index) })) : acting()
    }, { "lan/role": { context: 131072, imageWatch: 4096 } }, { roles: { "nurel-writer": "coder" } })
    const picture = { type: "image_url", image_url: { url: "https://fixture.invalid/shot.png" } }
    const content = [{ type: "text", text: "Inspect" }, ...image ? [picture] : []]
    const shown = await read(await send("http://fixture.invalid/v1/chat/completions", {
      headers: { "x-nurel-generation": "lan/role", "x-nurel-agent": "nurel-writer", "x-session-affinity": "s" },
      body: JSON.stringify({ model: "@main", stream: true, messages: [{ role: "user", content }] }),
    }))
    assert.equal(sent.length, image ? 2 : 1)
    if (image) {
      assert.equal(sent[0].signal.aborted, true)
      assert.deepEqual(JSON.parse(sent[1].body).messages[0].content[1], picture)
      assert.equal(shown.content, "Acting now.")
    }
  }
})

test("watchdog retry skips equal effort aliases and levels that disable thinking", async () => {
  const profile = { ...effort, levels: ["none", "minimal", "low", "high", "medium", "max"], off: ["none", "minimal"], aliases: { medium: "high", max: "high" } }
  for (const level of ["high", "medium", "max"]) {
    const run = wrapped([() => forever({}), acting], { policy: { context: 131072, watch: { coordinator: 4096 }, effort: profile } })
    await read(await run.ask({ reasoning_effort: level, messages: [{ role: "user", content: "Go." }] }))
    assert.equal(run.sent[1].body.reasoning_effort, "low")
  }
  assert.equal(lowerEffort(profile.levels, "low", profile), undefined)
})

test("a small Connect output window reserves space for a verdict and retries only before action", async () => {
  const policy = { context: 131072, watch: { reviewer: 65536 }, autoWatch: ["reviewer"], effort }
  const review = wrapped([() => forever({}), () => acting()], { policy })
  const body = { messages: [{ role: "user", content: "Review the patch." }], max_tokens: 10240 }
  await read(await review.ask(body, "code-review"))
  assert.equal(review.guards[0].threshold, 8192)
  assert.equal(review.sent.length, 2)
  const explicit = wrapped([() => forever({}), () => acting()], { policy: { ...policy, autoWatch: [], watch: { reviewer: 10000 } } })
  await read(await explicit.ask(body, "code-review"))
  assert.equal(explicit.guards[0].threshold, 10000)
})

test("automatic Connect Main uses the inspection allowance only after a low-effort discovery batch", async () => {
  const policy = { context: 131072, watch: { coordinator: 32768, reviewer: 65536 }, autoWatch: ["coordinator", "reviewer"],
    effort: { ...effort, levels: ["minimal", ...effort.levels] } }
  const discover = { id: "one", type: "function", function: { name: "bash",
    arguments: JSON.stringify({ command: "ls -la brief; cat .gitignore; git show --stat --oneline HEAD | head -30; git ls-files" }) } }
  const messages = (...calls) => [{ role: "user", content: "Make the site." }, { role: "assistant", content: null, tool_calls: calls },
    ...calls.map((call) => ({ role: "tool", tool_call_id: call.id, content: "results" }))]
  const body = { reasoning_effort: "low", messages: messages(discover), tools: [{ type: "function", function: { name: "bash" } }] }
  const inspect = ({ forwarded = "low", settings = policy, acted = false } = {}) => wrapped([() => {
    const events = [frame({ reasoning_content: "Considering how to proceed." }, { usage: { completion_tokens: 31134 } }), frame({ content: "Done." }), "data: [DONE]\n\n"]
    if (acted) events.unshift(frame({ tool_calls: [discover] }))
    const response = closing(events.length, (index) => events[index - 1])
    response.headers.set("x-nurel-effort", forwarded)
    return response
  }, acting], { policy: settings })
  const status = { id: "two", type: "function", function: { name: "workflow_team_stats", arguments: "{}" } }
  const bash = (id, command) => ({ id, type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } })
  const help = bash("help", "nurelcode help testing 2>&1 | sed -n '80,220p'")
  const versions = bash("versions", "which node python3 nurelcode chromium google-chrome 2>/dev/null; node --version 2>/dev/null; python3 --version 2>/dev/null; ls -la .nurel; cat .nurel/testing.json 2>/dev/null || true")
  const goal = { id: "goal", type: "function", function: { name: "workflow_goal_status", arguments: "{}" } }
  for (const [max_tokens, expected, calls] of [
    [65536, 16384, [discover]], [24576, 8192, [discover, status]],
    [65536, 16384, [help, versions, goal]],
    [65536, 16384, [bash("docs", "nurelcode help testing 2>&1 | head -80")]],
  ]) {
    const run = inspect()
    await read(await run.ask({ ...body, messages: messages(...calls), max_tokens }))
    assert.deepEqual(run.guards.map((entry) => entry.threshold), [expected])
    assert.deepEqual(run.sent.map((entry) => [entry.body.reasoning_effort, entry.body.max_tokens]), [["low", max_tokens], ["low", max_tokens]])
  }
  for (const command of [
    "node --version && node build.js", "python3 --version; python3 -c 'print(1)'", "nurelcode plugin add blender",
    "nurelcode help testing >help.txt 2>&1", "ls 2>/dev/null.log", "cat file 2>/dev/null || touch file",
    "sed -n '1,4w copy' file", "sed -n '1,4p' -i file", "git log --output=history.txt", "ls $(touch file)",
  ]) {
    const run = inspect()
    await read(await run.ask({ ...body, messages: messages(help, bash("other", command), goal), max_tokens: 65536 }))
    assert.equal(run.sent.length, 1, command)
  }
  for (const [options, changes, agent] of [
    [{ acted: true }], [{ forwarded: "high" }], [{}, { reasoning_effort: "high" }], [{}, {}, "code-review"],
    [{ settings: { ...policy, autoWatch: [] } }], [{ settings: { ...policy, thinking: { headers: { coordinator: "v=2; mode=extend; scope=answer" } } } }],
    [{}, { tool_choice: "none" }], [{}, { messages: messages(discover, { id: "two", function: { name: "write" } }) }],
    [{}, { messages: messages(discover, status).slice(0, -1) }],
    [{}, { messages: messages({ ...discover, function: { name: "bash", arguments: "{" } }) }],
    [{}, { messages: messages({ ...discover, function: { name: "bash", arguments: JSON.stringify({ command: "ls && npm test" }) } }) }],
    [{}, { messages: [{ role: "user", content: "Plan the architecture." }] }],
  ]) {
    const run = inspect(options)
    await read(await run.ask({ ...body, ...changes, max_tokens: 65536 }, agent))
    assert.equal(run.sent.length, 1)
  }
})

test("a live cache-cost warning keeps recovery at the requested effort after adaptive sampling stops", async () => {
  const records = []
  const answers = [() => closing(240, (index) => frame({ reasoning_content: musing(index) })), acting]
  const send = generationFetch(async () => answers.shift()(), { "lan/worker": { context: 131072, watch: { coder: 4096 }, effort } },
    { onTiming: (record) => records.push(record), roles: { "nurel-writer": "coder" },
      adaptive: { applied: { session: "s", user: "u", profile: { ...effort, prefixChanges: true } } } })
  await read(await send("http://fixture.invalid/v1/chat/completions", {
    headers: { "x-nurel-generation": "lan/worker", "x-nurel-agent": "nurel-writer", "x-session-affinity": "s", "x-nurel-team-user": "u" },
    body: JSON.stringify({ model: "worker", stream: true, reasoning_effort: "high", messages: [{ role: "user", content: "test" }] }),
  }))
  assert.equal(answers.length, 0)
  assert.equal(records[0].requestedEffort, "high")
  assert.equal(records[0].effortPhase, undefined)
})

// Replay measured pre-action rates without sleeping through a headless run.
function deadlineRun({ tool = "todowrite", started = 237925, rate = 170.537, minutes = 16, first, retry, settings = {}, registry = {}, explicit = true,
  forwarded = "low", interactive, mode, prefill = 0, effortLevel = "low", acted } = {}) {
  const clock = { at: started + prefill }
  const source = (counts) => () => {
    const start = clock.at
    const response = closing(counts.length + 2, (index) => {
      if (index > counts.length + 1) return "data: [DONE]\n\n"
      if (index > counts.length) return frame({ content: "Acting now." })
      clock.at = start + counts[index - 1] * 1000 / rate
      if (acted && index === 1) return frame({ tool_calls: [{ id: "work", function: { name: "write" } }] })
      return frame({ reasoning_content: musing(index) }, { usage: { completion_tokens: counts[index - 1] } })
    })
    response.headers.set("x-nurel-effort", forwarded)
    if (mode) response.headers.set("x-nurel-thinking", mode)
    return response
  }
  const run = wrapped([source(first ?? [1, 16385, 19416, 19417, 23000]), source(retry ?? [1, 18657, 27323])], {
    policy: { context: 131072, watch: { coordinator: 32768 }, autoWatch: ["coordinator"], effort: { ...effort, recommended: "low" }, ...settings },
    planningWindow: interactive ? undefined : async () => {
      const window = await planningWindow("/project", { minutes, explicit, until: minutes * 60000 }, registry)
      return window && { ...window, now: () => clock.at }
    },
  })
  const call = { id: "one", type: "function", function: { name: tool, arguments: "{}" } }
  const body = { reasoning_effort: effortLevel, tools: [{ type: "function", function: { name: tool } }], max_tokens: 65536,
    messages: [{ role: "user", content: "Build it." }, { role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: "one", content: "ok" }] }
  return { ...run, complete: async () => read(await run.ask(body)) }
}

test("a bounded planning step can ask once earlier and its productive retry keeps the full coordinator allowance", async () => {
  for (const [setup, expected] of [
    [{}, 19416],
    [{ tool: "workflow_plan_set", started: 411957, rate: 66.718, minutes: 32 }, 16384],
  ]) {
    const run = deadlineRun(setup)
    assert.equal((await run.complete()).content, "Acting now.")
    assert.deepEqual(run.guards.map((entry) => [entry.reason, entry.threshold, entry.tokens]), [["deadline", expected, expected + 1]])
    assert.deepEqual(run.sent.map((request) => request.body.reasoning_effort), ["low", "low"])
  }
  const exhausted = deadlineRun({ retry: [1, 27323, 32769] })
  await assert.rejects(exhausted.complete(), { name: "NurelThinkingError" })
  assert.deepEqual(exhausted.guards.map((entry) => [entry.outcome, entry.threshold]), [["reissued", 19416], ["reported", 32768]])
  assert.equal(exhausted.sent.length, 2)
})

test("a deadline never cuts normal edits, early action, explicit limits, managed thinking or a slow start without room for a retry", async () => {
  for (const setup of [
    { interactive: true }, { explicit: false }, { registry: { effort: { nurel: "low" } } },
    { tool: "edit", first: [1, 23187] }, { started: 117385, first: [1, 6273] },
    { mode: "guard" }, { mode: "extend" }, { forwarded: "high" }, { effortLevel: "high" }, { acted: true },
    { settings: { autoWatch: [] } }, { settings: { roles: { coordinator: { thinkingWall: 300 } } } },
    { settings: { effort: { ...effort, recommended: "high" } } }, { prefill: 380000 }, { rate: 8 },
    { first: [23000] }, { minutes: 120 },
  ]) {
    const run = deadlineRun(setup)
    await run.complete()
    assert.equal(run.sent.length, 1, JSON.stringify(setup))
  }
})
