import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { generationFetch, retainReasoning } from "../src/generation-runtime.js"
import { fingerprint, prefixState } from "../src/prefix-trace.js"
import { THINKING_ERROR, WATCH_MARK } from "../src/thinking-watch.js"
import { EXTEND_CONTRACT } from "./fixtures/nurel-lease-gateway.js"
import { runtimeCompacts, runtimeUsage } from "./fixtures/runtime-usage.js"
import { removeLast } from "./fixtures/remove-last.js"

// Each inference attempt owns what it produced (docs/superpowers/specs/2026-10-24-reply-lifetime.md,
// section 4): an attempt the thinking watchdog stopped leaves its parser, its buffers, its model and its
// measurements behind, and only the attempt that completed publishes a recovered call, a certificate, a
// trace or a timing record. G01-G05 (evidence/opencode2/request-guards) are the cases that showed why.

const encoder = new TextEncoder()
const frame = (delta, extra = {}) => `data: ${JSON.stringify({ id: "chatcmpl-a", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`
const finish = (reason = "stop") => frame({}, { choices: [{ index: 0, delta: {}, finish_reason: reason }] })
const musing = (index) => `Step ${index}: I could inspect file_${index}.js, check boundary ${index * 23}, and compare it with test_${index}. `
const block = (name, args) => `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`
const dsml = (name, args) => `<｜DSML｜function_calls><｜DSML｜invoke name="${name}">${Object.entries(args).map(([key, value]) => `<｜DSML｜parameter name="${key}" string="true">${value}</｜DSML｜parameter>`).join("")}</｜DSML｜invoke></｜DSML｜function_calls>`
const tools = ["read", "write"].map((name) => ({ type: "function", function: { name, parameters: { type: "object", properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath"], additionalProperties: false } } }))

// An attempt that reasons forever until it is stopped: its opening, then one musing a read in field.
function runaway(opening, { field = "reasoning_content", headers = {}, clock } = {}) {
  const state = { index: 0 }
  return new Response(new ReadableStream({ pull(output) {
    const index = state.index++
    if (clock) clock.at += 10
    output.enqueue(encoder.encode(index === 0 ? opening : frame({ [field]: musing(index) })))
  } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream", ...headers } })
}
const reply = (events, headers = {}) => new Response(`${events.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream", ...headers } })

// generationFetch over answers, one per request, for main (watched at 512 tokens) on a model that writes
// markup (lan/qwen); policy and options extend it.
function wrapped(answers, { policy = {}, options = {} } = {}) {
  const sent = []
  const guards = []
  const records = []
  const fetcher = generationFetch(async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return answers.shift()()
  }, { "lan/qwen": { context: 131072, watch: { coordinator: 512 }, toolMarkup: true, repetitionGuard: false,
    effort: { levels: ["low", "medium", "high"], default: "high", transport: "openai", prefixChanges: false }, ...policy } },
  { roles: { nurel: "coordinator" }, onGuard: (entry) => guards.push(entry), onTiming: (record) => records.push(record), ...options })
  const ask = (session = "ses_attempts") => fetcher("http://qwen.lan:8080/v1/chat/completions", { method: "POST",
    headers: { "x-nurel-generation": "lan/qwen", "x-nurel-agent": "nurel", "x-session-affinity": session },
    body: JSON.stringify({ model: "qwen", stream: true, reasoning_effort: "high", tools, messages: [{ role: "system", content: "You are main." }, { role: "user", content: "Read the file." }] }) })
  return { sent, guards, records, ask }
}

// What the runtime keeps of a stream: contiguous reasoning or text deltas, one part each, and a part
// for each native call; and its final usage frame.
async function kept(response) {
  const events = (await response.text()).split("\n\n").map((entry) => entry.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join(""))
    .filter((data) => data && data !== "[DONE]").map((data) => JSON.parse(data))
  const parts = events.flatMap((event) => {
    const delta = event.choices?.[0]?.delta ?? {}
    return [...typeof delta.reasoning_content === "string" ? [{ type: "reasoning", text: delta.reasoning_content }] : [], ...typeof delta.content === "string" ? [{ type: "text", text: delta.content }] : [],
      ...(delta.tool_calls ?? []).map((call) => ({ type: "tool", tool: call.function.name }))]
  }).reduce((all, part) => part.type !== "tool" && all.at(-1)?.type === part.type ? [...all.slice(0, -1), { ...all.at(-1), text: all.at(-1).text + part.text }] : [...all, part], [])
  return { parts, usage: events.findLast((event) => event.usage)?.usage }
}

// The later request's view of a reply: retainReasoning over the stored parts.
const replayed = (parts, error) => retainReasoning([{ info: { id: "msg_u", role: "user", model: { providerID: "lan", modelID: "qwen" } }, parts: [] },
  { info: { id: "msg_a", role: "assistant", ...error ? { error } : {} }, parts }], { "lan/qwen": {} })[1].parts

const STOPPED = {
  reasoning: () => runaway(frame({ reasoning_content: "Planning. " })),
  "reasoning, an opener left open": () => runaway(frame({ reasoning_content: "<tool_call>" })),
  "reasoning, a whole block abandoned": () => runaway(frame({ reasoning_content: block("write", { filePath: "stale.txt", content: "old" }) })),
  "inline think": () => runaway(frame({ content: "<think>" }), { field: "content" }),
  "inline think, an opener left open": () => runaway(frame({ content: "<think>\n<tool_call>" }), { field: "content" }),
}
const RETRIES = {
  "block in reasoning": { events: [frame({ reasoning_content: block("read", { filePath: "a.txt" }) }), finish()], calls: ["read"], outcomes: ["recovered"] },
  "block in text": { events: [frame({ content: block("read", { filePath: "a.txt" }) }), finish()], calls: ["read"], outcomes: ["recovered"] },
  "native call": { events: [frame({ tool_calls: [{ index: 0, id: "call_native", type: "function", function: { name: "read", arguments: '{"filePath":"a.txt"}' } }] }), finish("tool_calls")], calls: ["read"], outcomes: [] },
  answer: { events: [frame({ content: "The file is empty." }), finish()], calls: [], outcomes: [] },
  // Made native for the runtime to refuse with its corrective error (src/tool-markup.js).
  "block naming a tool not offered": { events: [frame({ content: block("bash", { command: "ls" }) }), finish()], calls: ["bash"], outcomes: ["refused"] },
}

test("an abandoned inline think or opener, then each kind of retry: exactly the retry's intended call, its outcome alone, and nothing of the stopped attempt replayed", async () => {
  for (const [stopped, first] of Object.entries(STOPPED)) {
    for (const [retried, second] of Object.entries(RETRIES)) {
      const label = `${stopped} → ${retried}`
      const run = wrapped([first, () => reply(second.events)])
      const { parts } = await kept(await run.ask())
      assert.equal(run.sent.length, 2, `${label}: asked again once`)
      assert.deepEqual(parts.filter((part) => part.type === "tool").map((part) => part.tool), second.calls, `${label}: the retry's call, once, and never the stopped attempt's`)
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(run.guards.filter((entry) => entry.guard === "tool-call").map((entry) => entry.outcome), second.outcomes, `${label}: only the completed attempt reports markup`)
      const later = JSON.stringify(replayed(parts))
      assert.doesNotMatch(later, /Step \d+|<think>|stale\.txt|Planning/, `${label}: the stopped attempt never reaches a later request`)
      if (second.calls.length) assert.match(later, new RegExp(`"tool":"${second.calls[0]}"`))
    }
  }
})

test("a retry served by another model is read with that model's syntaxes, not the stopped attempt's", async () => {
  // A gateway role answered by qwen first and by DeepSeek for the retry, which writes DSML.
  const served = (model) => ({ "x-nurel-model": model })
  for (const [second, calls] of [["deepseek-v3.2", ["read"]], ["qwen3.6", []]]) {
    const run = wrapped([() => runaway(frame({ reasoning_content: "Planning. " }), { headers: served("qwen3.6") }),
      () => reply([frame({ content: dsml("read", { filePath: "a.txt" }) }), finish()], served(second))], { options: { markupName: (_reference, model) => model } })
    const { parts } = await kept(await run.ask())
    assert.deepEqual(parts.filter((part) => part.type === "tool").map((part) => part.tool), calls, `retry served by ${second}`)
  }
})

test("only the completed attempt publishes: its trace fingerprint and served model, its timing measured from its own send, and its usage counted by its own mode", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-attempts-"))
  removeLast(t, directory)
  const clock = { at: 1000 }
  // The first attempt the gateway ran in guard (it yields extend while others are queued); the retry in
  // extend, thinking 37k tokens over two folds whose last context held 14564 (contract section 6).
  const usage = { prompt_tokens: 16, completion_tokens: 37007, total_tokens: 37023, completion_tokens_details: { reasoning_tokens: 37000 },
    nurel_thinking: { v: 2, mode: "extend", scope: "answer", folds: 2, segments: [{ prompt: 16, completion: 15000, cached: 0 }, { prompt: 6000, completion: 14000, cached: 16 }, { prompt: 7557, completion: 7007, cached: 6016 }],
      reasoning_tokens: { generated: 37000, carried: 13557, exact: true }, budget: 131072, budget_used: 37000, answer_reserve: 32768, stop_reason: "natural", finish: "stop", exact: true, context_tokens: 14564 } }
  const guarded = { "x-nurel-model": "first-model", "x-nurel-thinking": "guard", "x-nurel-thinking-contract": "v=2; mode=guard; budget=4096" }
  const extended = { "x-nurel-model": "retry-model", "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }
  // The retry's first output comes 5 s after it was sent.
  const retry = () => new Response(new ReadableStream({ start(output) {
    clock.at += 5000
    output.enqueue(encoder.encode(`${frame({ content: "The file is empty." })}${finish()}data: ${JSON.stringify({ id: "chatcmpl-a", choices: [], usage })}\n\ndata: [DONE]\n\n`))
    output.close()
  } }), { headers: { "content-type": "text/event-stream", ...extended } })
  const state = prefixState(directory)
  const run = wrapped([() => runaway(frame({ reasoning_content: "Planning. " }), { headers: guarded, clock }), retry], { options: { prefixState: state, now: () => clock.at } })
  const { usage: shown } = await kept(await run.ask("ses_publish"))
  assert.equal(run.sent.length, 2)
  assert.equal(run.sent[1].reasoning_effort, "medium")
  // The trace the next request compares with is the advised wire's, as the model that served it.
  const trace = await state.loadTrace("ses_publish")
  const completed = fingerprint(run.sent[1], { served: "retry-model" })
  assert.deepEqual([trace.served, trace.template, trace.messages], [completed.served, completed.template, completed.messages])
  assert.notEqual(trace.template, fingerprint(run.sent[0]).template, "not the stopped attempt's effort")
  // The timing record: the retry's mode and contract, its first output from its own send; the total the request's.
  const record = run.records.at(-1)
  assert.deepEqual([record.watchdog, record.thinking.mode, record.thinking.contract.budget, record.thinking.contract.mode], ["reissued", "extend", 131072, "extend"])
  assert.ok(record.firstOutputMs >= 5000 && record.firstOutputMs < 5100, `measured from the retry's send (${record.firstOutputMs})`)
  assert.ok(record.attemptOffsetMs > 0)
  assert.equal(record.attemptOffsetMs + record.firstOutputMs + record.outputMs, record.totalMs)
  assert.equal(record.firstVisibleMs, record.attemptOffsetMs + record.firstOutputMs)
  assert.deepEqual([record.outputTokens, record.reasoningTokens], [37007, 37000], "what the gateway generated stays on the record")
  // The runtime's own usage path reads the retry's counts as extend ones: 14564 left in the conversation, no compaction.
  assert.deepEqual([shown.prompt_tokens, shown.completion_tokens, runtimeUsage(shown).tokens.total], [7557, 7007, 14564])
  assert.equal(runtimeCompacts(runtimeUsage(shown).tokens, { context: 32768, input: 32768, output: 4096 }), false)
})

test("no lost attempt is replayed: a stopped attempt's reasoning and inline text, a reply the watchdog reported, and one an outage ended", async () => {
  // Stopped, then asked again: only what follows the mark goes back, in reasoning and in text.
  const run = wrapped([() => runaway(frame({ content: "<think>" }), { field: "content" }), () => reply([frame({ content: "Read it." }), finish()])])
  const { parts } = await kept(await run.ask())
  assert.ok(parts.some((part) => part.text?.includes(WATCH_MARK)), "the stored reply shows where it was stopped")
  assert.deepEqual(replayed(parts), [{ type: "text", text: "Read it." }])
  // Stopped twice: the reported reply goes back with none of its reasoning or text.
  const twice = wrapped([() => runaway(frame({ reasoning_content: "Planning. " })), () => runaway(frame({ reasoning_content: "Again. " }))])
  const reported = await twice.ask()
  const error = await reported.text().then(() => undefined, (failure) => failure)
  assert.ok(error.message.startsWith(THINKING_ERROR))
  assert.deepEqual(replayed([{ type: "reasoning", text: "Planning. Step 1" }, { type: "text", text: "partial" }], { name: "UnknownError", data: { message: error.message } }), [])
  // A retry an outage ended: the whole reply, its stopped attempt included, never goes back.
  const lost = { name: "UnknownError", data: { message: "NurelCode: the answer from the nurel gateway broke off (extend_wall): its extend reply ran past the 2400 s wall clock its contract grants and the minute of grace, so that reply is lost, and a tool call it had not finished was not run." } }
  assert.deepEqual(replayed([{ type: "reasoning", text: `Planning.\n\n${WATCH_MARK} stopped after about 600 tokens without an action; asked again at effort medium.]\n\nRetry thoughts.` }, { type: "text", text: "half" }], lost), [])
})
