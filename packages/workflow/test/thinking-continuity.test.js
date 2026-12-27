import { mock, test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, open, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import timers from "node:timers/promises"
import { runtimeBytes } from "./test-runtime.js"
import { buildConfig } from "../src/config.js"
import { cutOffLimit } from "../src/cut-off.js"
import { transcript } from "../src/engine/index.js"
import { providerTimeouts } from "../src/engine/index.js"
import { gatewayOutage } from "../src/gateway-outage.js"
import { foldedReasoning, generationFetch, pruneCutoff, pruneHistory, retainReasoning } from "../src/generation-runtime.js"
import { replyOutage } from "../src/model-outage.js"
import { connectFetch, releaseLeases } from "../src/nurel-leases.js"
import { GATEWAY_KEY } from "../src/nurel-connect.js"
import { extendNet, providerBounds } from "../src/reply-bounds.js"
import { openExtend, requestLifetime } from "../src/reply-lifetime.js"
import { repetitionGuard, REPETITION_ERROR } from "../src/repetition.js"
import { canonicalReasoning, conversationCounts, conversationUsage, foldFilter, thinkingFields, thinkingMode } from "../src/thinking-continuity.js"
import { THINKING_ERROR, WATCH_MARK, watchThinking } from "../src/thinking-watch.js"
import { sessionUsage } from "../src/usage.js"
import { EXTEND_CONTRACT, extendReply, foldMarker, nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { KEY, changed, gatewayRegistry, thinkingView } from "./fixtures/nurel-gateway.js"
import { RUNTIME_USAGE, runtimeCompacts, runtimeUsage } from "./fixtures/runtime-usage.js"
import { thinkingContinuityScenario } from "./fixtures/thinking-continuity.js"
import { retriedAfter } from "./fixtures/runtime-retry.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

const encoder = new TextEncoder()
// A response streamed one event a read, as a gateway sends them; a part that is a function waits for it.
const streamed = (parts, headers = {}) => new Response(new ReadableStream({ async pull(output) {
  const next = parts.shift()
  if (next === undefined) return output.close()
  output.enqueue(encoder.encode(typeof next === "function" ? await next() : next))
} }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream", ...headers } })
const frame = (delta, extra = {}) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`

// The contract's measured case (section 6): two folds, 37k reasoning, a 32768-token context and
// max_tokens 4096 with scope=answer. The engine's last context held 14564 tokens, the reply generated
// 37007, and beta.97 compacted on prompt plus completion.
const MEASURED = { prompt_tokens: 16, completion_tokens: 37007, total_tokens: 37023, completion_tokens_details: { reasoning_tokens: 37000 },
  nurel_thinking: { v: 2, mode: "extend", scope: "answer", folds: 2, segments: [{ prompt: 16, completion: 15000, cached: 0 }, { prompt: 6000, completion: 14000, cached: 16 }, { prompt: 7557, completion: 7007, cached: 6016 }],
    reasoning_tokens: { generated: 37000, carried: 13557, exact: true }, excised_tokens: { loop: 0, dedupe: 120, loop_shadow: 40 }, budget: 131072, budget_used: 37000, answer_reserve: 32768,
    stop_reason: "natural", finish: "stop", injected_tokens_ub: 300, exact: true, context_tokens: 14564 } }
const memory = (n) => `[nurel fold ${n}: earlier reasoning was condensed.]\n\nLet me set up the cases.\n[...]\nKey: x = 3 (from the (first (case\n[...]\nSo far: case ${n} holds.`

// A 32768-token gateway model as NurelCode configures it for the runtime: its trigger budget
// (limit.input, a fifth below the context) is where the runtime compacts.
const LIMIT = { context: 32768, input: 26214, output: 32768 }
// The usage frame a reply's stream ends on, as it reaches the runtime.
const finalUsage = (text) => text.split("\n\n").map((event) => event.startsWith("data: {") ? JSON.parse(event.slice(6)) : undefined).find((event) => event?.usage)?.usage
// A stored assistant message as the runtime keeps a reply with this usage frame (the pinned runtime's
// own SDK and Session.getUsage, test/fixtures/runtime-usage.js).
const stored = (usage, finish) => ({ id: "msg_a", role: "assistant", sessionID: "ses", providerID: "nurel", modelID: "coder", finish, time: { created: 1, completed: 2 }, tokens: runtimeUsage(usage).tokens })

// A reply through NurelCode's request path as the runtime receives it, with its timing record:
// retention as the model's reasoningRetention, the stream's own parts.
async function delivered({ parts, headers, retention }) {
  const records = []
  const wrapped = generationFetch(async () => streamed([...parts], headers), { "nurel/coder": { context: 32768, ...(retention ? { reasoningRetention: retention } : {}) } },
    { roles: { "nurel-writer": "coder" }, onTiming: (record) => records.push(record) })
  const text = await (await wrapped("http://gateway.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "nurel/coder", "x-nurel-agent": "nurel-writer" },
    body: JSON.stringify({ model: "@coder", stream: true, max_tokens: 4096, messages: [{ role: "user", content: "Solve it." }] }) })).text()
  return { text, usage: finalUsage(text), record: records.find((record) => record.outcome === "ended") }
}

// The accounting tests run a reply's usage through the runtime's own functions: these are its bytes.
const PINNED = runtimeBytes()
test("the runtime's usage path the accounting tests run is the pinned runtime's own code, byte for byte", { skip: !PINNED && "the pinned runtime is not installed (./setup.sh)" }, async () => {
  assert.ok(RUNTIME_USAGE, `no pinned runtime windows for ${process.platform}-${process.arch}`)
  const binary = await open(PINNED)
  try {
    for (const window of RUNTIME_USAGE) {
      const bytes = Buffer.alloc(window.source.length)
      await binary.read(bytes, 0, bytes.length, window.offset)
      assert.equal(bytes.toString("latin1"), window.source, window.name)
    }
  } finally { await binary.close() }
})

test("the contract's measured case through the runtime's own usage path: 37k tokens thought over two folds leave 14564 in the conversation, or 23 once the turn drops its reasoning, and nothing compacts", async () => {
  const reply = extendReply({ folds: [{ memory: memory(1), after: "Next case. ", tokens: 15000 }, { memory: memory(2), after: "Last case. ", tokens: 29000 }], answer: "Done.", usage: MEASURED })
  // The gateway's own counts, as the runtime would keep them: 37023, the false compaction.
  const raw = runtimeUsage(MEASURED)
  assert.deepEqual([raw.tokens.total, runtimeCompacts(raw.tokens, LIMIT)], [37023, true])
  for (const [retention, finish, total, input] of [[undefined, "stop", 14564, 7557], ["current-turn", "tool_calls", 14564, 7557], ["current-turn", "stop", 23, 16]]) {
    const result = await delivered({ ...extendReply({ folds: [{ memory: memory(1), after: "Next case. ", tokens: 15000 }, { memory: memory(2), after: "Last case. ", tokens: 29000 }], answer: "Done.", usage: MEASURED, finish }), retention })
    const kept = runtimeUsage(result.usage)
    const label = `${retention ?? "all"}, ${finish}`
    assert.deepEqual([kept.normalized.totalTokens, kept.tokens.total, kept.tokens.input + kept.tokens.cache.read, runtimeCompacts(kept.tokens, LIMIT)], [total, total, input, false], label)
    assert.ok(kept.normalized.inputTokenDetails.noCacheTokens >= 0 && kept.normalized.outputTokenDetails.textTokens >= 0, `${label}: no derived count goes negative`)
    assert.deepEqual(result.usage.nurel_thinking, MEASURED.nurel_thinking, `${label}: the report reaches the runtime whole`)
    // What the gateway generated stays NurelCode's record, for speed, outcomes and the report.
    assert.deepEqual([result.record.inputTokens, result.record.outputTokens, result.record.reasoningTokens, result.record.thinking.usage], [16, 37007, 37000, MEASURED.nurel_thinking], `${label}: the timing record keeps what was generated`)
    // NurelCode's readings of the stored message agree with the runtime.
    const info = stored(result.usage, finish)
    assert.equal(sessionUsage([info], [], undefined, 32768).used, total, label)
    assert.equal(cutOffLimit(info, sessionUsage([info], [], undefined, 32768), 4096, true), undefined, label)
  }
  assert.match(reply.parts.join(""), /: nurel-thinking \{"v":2,"event":"fold","n":2/)
  // A length finish whose gateway says its allowance ran out (stop_reason length) is an output cut.
  const cut = { ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, stop_reason: "length", finish: "length" } }
  const lengthInfo = stored(conversationUsage(cut, true), "length")
  assert.equal(cutOffLimit(lengthInfo, sessionUsage([lengthInfo], [], undefined, 32768), 4096, true), "output")
  assert.equal(cutOffLimit(stored(cut, "length"), sessionUsage([stored(cut, "length")], [], undefined, 32768), 4096, true), "context", "on the gateway's own counts it read as a full context")
})

test("a finish or usage frame reads the same however its JSON is spaced, in its own frame or together", async () => {
  const spaced = (value) => JSON.stringify(value).replaceAll('":', '": ').replaceAll(',"', ', "')
  const finish = { id: "chatcmpl-A", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
  const usage = { id: "chatcmpl-A", choices: [], usage: MEASURED }
  const headers = { "content-type": "text/event-stream", "x-nurel-thinking": "extend" }
  for (const [label, events] of [["compact, apart", [JSON.stringify(finish), JSON.stringify(usage)]], ["spaced, apart", [spaced(finish), spaced(usage)]],
    ["spaced, together", [spaced({ ...finish, usage: MEASURED })]], ["data: without its space", [JSON.stringify(finish), JSON.stringify(usage)].map((event) => `:${event}`)]]) {
    const wire = events.map((event) => event.startsWith(":") ? `data${event}\n\n` : `data: ${event}\n\n`).join("") + "data: [DONE]\n\n"
    const kept = finalUsage(await replyStream(new Response(wire, { headers }), { observers: [conversationCounts({ keepsReasoning: false })] }).text())
    assert.deepEqual([kept.prompt_tokens, kept.completion_tokens, runtimeUsage(kept).tokens.total], [7557, 7007, 14564], label)
  }
  // A report-only usage frame after a stop finish ends the turn: the first prompt and the answer.
  const stopped = `data: ${spaced({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: ${spaced({ choices: [], usage: MEASURED })}\n\ndata: [DONE]\n\n`
  assert.equal(runtimeUsage(finalUsage(await replyStream(new Response(stopped, { headers }), { observers: [conversationCounts({ keepsReasoning: false })] }).text())).tokens.total, 23)
})

test("a reply its gateway runs in extend leaves the runtime its conversation's counts, as the first attempt or as the watchdog's retry after guard, on one header line or two", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-extend-retry-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_TEST_KEY", timeoutMs: 20000,
    models: { main: { id: "@main", context: 32768, tools: true } } } } }))
  const connection = connectFetch(fetch, { registry, provider: "gw", whole: 20000 })
  t.after(() => connection.release())
  const scenario = thinkingContinuityScenario()
  const data = (delta) => `data: ${JSON.stringify({ id: "attempt-control", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  const answered = (mode) => ({ "content-type": "text/event-stream", "x-nurel-dispatched": "true", "x-nurel-model": "qwen3.6", "x-nurel-role": "main", "x-nurel-rev": String(gateway.state.rev), "x-nurel-thinking": mode })
  // The attempt the watchdog stops: guard, reasoning every 5 ms until its connection is cancelled.
  const guarded = async (_entry, response) => {
    response.writeHead(200, { ...answered("guard"), "x-nurel-thinking-contract": "v=2; mode=guard; budget=4096" })
    response.write(data({ reasoning_content: "STOPPED-ATTEMPT-MARKER <tool_call>" }))
    for (let index = 0; index < 200 && !response.destroyed; index++) {
      await timers.setTimeout(5)
      if (!response.destroyed) response.write(data({ reasoning_content: Array.from({ length: 8 }, (_, n) => `Step ${index * 8 + n}: inspect file_${index}_${n}.js, compare boundary ${index * 23 + n}, and test its separate case. `).join("") }))
    }
    response.end()
  }
  const extended = (lines) => (_entry, response) => {
    response.writeHead(200, lines === 2 ? { ...scenario.headers, ...answered("extend") } : { ...answered("extend"), "x-nurel-thinking-contract": scenario.headers["X-Nurel-Thinking-Contract"] })
    for (const chunk of scenario.chunks) response.write(chunk)
    response.end()
  }
  const counts = (usage) => [usage.prompt_tokens, usage.completion_tokens, usage.total_tokens, usage.completion_tokens_details?.reasoning_tokens, usage.prompt_tokens_details?.cached_tokens]
  for (const retention of ["all", "current-turn"]) {
    const records = []
    const send = generationFetch(connection, { "gw/main": { context: 32768, watch: { coordinator: 4096 }, repetitionGuard: false, toolMarkup: true, reasoningRetention: retention,
      effort: { levels: ["low", "medium", "high"], default: "high", transport: "openai", prefixChanges: false } } }, { roles: { nurel: "coordinator" }, onTiming: (record) => records.push(record) })
    for (const [attempt, lines] of [["first", 1], ["retry", 1], ["first", 2], ["retry", 2]]) {
      const label = `${retention}, ${attempt} attempt, ${lines} header line${lines === 2 ? "s" : ""}`
      const before = gateway.chats().length
      if (attempt === "retry") gateway.reply(guarded)
      gateway.reply(extended(lines))
      const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST",
        headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-generation": "gw/main", "x-nurel-agent": "nurel", "x-session-affinity": `ses_${retention}_${attempt}_${lines}` },
        body: JSON.stringify({ model: "@main", stream: true, max_tokens: 4096, reasoning_effort: "high", messages: [{ role: "user", content: "Read fixture.txt exactly once if a valid tool call is available, then answer." }] }) })
      const text = await response.text()
      assert.equal(gateway.chats().length - before, attempt === "retry" ? 2 : 1, `${label}: the watchdog asked again once, or never`)
      // What the runtime's SDK reads: the projection a first-attempt extend reply gets (contract section 6).
      const usage = finalUsage(text)
      assert.deepEqual(counts(usage), counts(conversationUsage(scenario.usage, retention === "all")), label)
      assert.deepEqual(counts(usage), retention === "all" ? [5557, 9007, 14564, 9000, 16] : [16, 7, 23, 0, 0], label)
      const kept = runtimeUsage(usage)
      assert.deepEqual([kept.tokens.total, runtimeCompacts(kept.tokens, LIMIT)], [retention === "all" ? 14564 : 23, false], `${label}: stored as the runtime keeps it, and no compaction`)
      assert.deepEqual(usage.nurel_thinking, scenario.report, `${label}: the report reaches the runtime whole`)
      // NurelCode's own record keeps what the gateway generated, and names the mode the reply ran in.
      const record = records.at(-1)
      assert.deepEqual([record.thinking?.mode, record.outputTokens, record.reasoningTokens, record.watchdog], ["extend", 37007, 37000, attempt === "retry" ? "reissued" : undefined], label)
    }
  }
})

test("a mode header on several lines names a mode only where every line names the same one; a reply whose lines disagree goes on byte for byte", async () => {
  const lines = (...values) => new Headers(values.map((value) => ["x-nurel-thinking", value]))
  assert.deepEqual([lines("extend"), lines("extend", "Extend "), lines("v=2; mode=extend", "extend"), lines("guard", "guard")].map(thinkingMode), ["extend", "extend", "extend", "guard"])
  assert.deepEqual([new Headers(), lines("guard", "extend"), lines("extend", ""), lines("extend, fast lane")].map(thinkingMode), [undefined, undefined, undefined, undefined])
  assert.ok(extendNet(lines("extend", "extend")), "the safety net of an extend reply")
  assert.equal(extendNet(lines("guard", "extend")), undefined)
  const wire = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: MEASURED })}\n\ndata: [DONE]\n\n`
  const headers = (...values) => new Headers([["content-type", "text/event-stream"], ...values.map((value) => ["x-nurel-thinking", value])])
  assert.equal(await replyStream(new Response(wire, { headers: headers("guard", "extend") }), { observers: [conversationCounts({ keepsReasoning: false })] }).text(), wire)
  assert.equal(runtimeUsage(finalUsage(await replyStream(new Response(wire, { headers: headers("extend", "extend") }), { observers: [conversationCounts({ keepsReasoning: false })] }).text())).tokens.total, 23)
})

test("every projected count stays within its own: cache hits within the prompt, reasoning within the completion, so the runtime derives no negative count", () => {
  // The first segment's cache hits (30000 here) would leave the projected prompt a negative uncached
  // part, and the reasoning generated (37000) a negative answer.
  const heavy = { ...MEASURED, prompt_tokens: 31000, total_tokens: 68007, prompt_tokens_details: { cached_tokens: 30000 },
    nurel_thinking: { ...MEASURED.nurel_thinking, segments: [{ prompt: 31000, completion: 15000, cached: 30000 }, { prompt: 1000, completion: 200, cached: 900 }], context_tokens: 1200 } }
  const unbounded = runtimeUsage({ ...heavy, prompt_tokens: 1000, completion_tokens: 200 })
  assert.deepEqual([unbounded.normalized.inputTokenDetails.noCacheTokens, unbounded.normalized.outputTokenDetails.textTokens], [-29000, -36800], "the hazard: details left as the gateway counted them")
  for (const replay of [true, false]) {
    const projected = conversationUsage(heavy, replay)
    const kept = runtimeUsage(projected)
    assert.ok(projected.prompt_tokens_details.cached_tokens <= projected.prompt_tokens && projected.completion_tokens_details.reasoning_tokens <= projected.completion_tokens, JSON.stringify(projected))
    assert.ok(kept.normalized.inputTokenDetails.noCacheTokens >= 0 && kept.normalized.outputTokenDetails.textTokens >= 0, JSON.stringify(kept.normalized))
    assert.equal(kept.tokens.total, replay ? 1200 : 31007)
  }
  assert.deepEqual(conversationUsage(heavy, true).prompt_tokens_details, { cached_tokens: 900 }, "the last segment's own cache hits")
  assert.deepEqual(conversationUsage(heavy, false).prompt_tokens_details, { cached_tokens: 30000 }, "the first prompt keeps its own")
  assert.equal(conversationUsage(heavy, false).completion_tokens_details.reasoning_tokens, 0)
  // A report that does not say coherently leaves the gateway's counts; one without segments has its
  // context over the first prompt.
  assert.equal(conversationUsage({ ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, context_tokens: 20000 } }, true), undefined, "a last segment that disagrees with context_tokens")
  assert.equal(conversationUsage({ ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, reasoning_tokens: undefined } }, true)?.prompt_tokens, 7557, "the usage's own reasoning count stands in")
  assert.equal(conversationUsage({ prompt_tokens: 16, completion_tokens: 37007, nurel_thinking: { ...MEASURED.nurel_thinking, reasoning_tokens: undefined } }, true), undefined, "no count of the reasoning generated")
  const unsegmented = conversationUsage({ ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, segments: undefined } }, true)
  assert.deepEqual([unsegmented.prompt_tokens, unsegmented.completion_tokens, unsegmented.completion_tokens_details.reasoning_tokens], [16, 14548, 14541])
  assert.equal(conversationUsage({ ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, mode: "guard", folds: 0 } }, true), undefined, "guard leaves the counts alone")
  assert.equal(conversationUsage({ prompt_tokens: 10, completion_tokens: 5 }, true), undefined)
})

test("incoherent gateway counts go to the runtime as counted: reasoning past the whole completion, a last context too small for the answer, sums past the safe integers", async () => {
  const over = { ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, reasoning_tokens: { generated: 40000, carried: 13557, exact: true } } }
  assert.deepEqual([conversationUsage(over, false), conversationUsage(over, true)], [undefined, undefined])
  assert.equal(conversationUsage({ ...MEASURED, completion_tokens_details: { reasoning_tokens: 40000 }, nurel_thinking: { ...MEASURED.nurel_thinking, reasoning_tokens: undefined } }, false), undefined, "the usage's own count likewise")
  const headers = { "content-type": "text/event-stream", "x-nurel-thinking": "extend" }
  const wire = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: over })}\n\ndata: [DONE]\n\n`
  assert.equal(await replyStream(new Response(wire, { headers }), { observers: [conversationCounts({ keepsReasoning: false })] }).text(), wire, "the frame goes byte for byte")
  assert.equal(runtimeUsage(over).tokens.total, 37023)
  // The answer (7 tokens) ended the last segment, so a last context that generated fewer is no context.
  const cramped = { ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, segments: [{ prompt: 16, completion: 37002, cached: 0 }, { prompt: 14559, completion: 5, cached: 0 }] } }
  assert.equal(conversationUsage(cramped, true), undefined)
  assert.equal(conversationUsage({ ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, segments: undefined, context_tokens: 19 } }, true), undefined, "nor does context_tokens over the first prompt")
  // Counts that add up past the safe integers are no exact total.
  const vast = { ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, segments: [{ prompt: Number.MAX_SAFE_INTEGER, completion: 7007, cached: 0 }], context_tokens: undefined } }
  assert.equal(conversationUsage(vast, true), undefined)
  assert.equal(conversationUsage({ ...MEASURED, prompt_tokens: Number.MAX_SAFE_INTEGER }, false), undefined)
  // All of it reasoning is coherent: a turn that ends without an answer leaves its first prompt.
  const silent = { ...MEASURED, completion_tokens: 37000 }
  assert.deepEqual([conversationUsage(silent, false).total_tokens, conversationUsage(silent, true).completion_tokens_details.reasoning_tokens], [16, 7007])
})

// The runtime prices a reply from the counts it keeps (Session.getUsage). A nurel provider can carry
// built-in pricing (a provider named openai serving gpt-4o, say), so a gateway reply is not always free.
test("the runtime prices an extend reply from the tokens it leaves in the conversation, while NurelCode keeps what the gateway generated", async () => {
  const priced = { cost: { input: 2.5, output: 10, cache: { read: 1.25, write: 0 } } }
  const generated = runtimeUsage(MEASURED, priced).cost
  const projected = runtimeUsage(conversationUsage(MEASURED, true), priced).cost
  const near = (actual, expected) => Math.abs(actual - expected) < 1e-12
  assert.ok(near(generated, (16 * 2.5 + 7 * 10 + 37000 * 10) / 1e6), String(generated))
  // The last segment's prompt (1541 uncached, 6016 cache hits), the answer and the reasoning after the last fold.
  assert.ok(near(projected, (1541 * 2.5 + 6016 * 1.25 + 7 * 10 + 7000 * 10) / 1e6), `the context-resident tokens' price, not the generated ones' (${projected})`)
  assert.ok(projected < generated)
  const result = await delivered({ ...extendReply({ usage: MEASURED }) })
  assert.deepEqual([result.record.outputTokens, result.record.reasoningTokens], [37007, 37000], "the timing log, which speed and outcomes read, keeps the generated counts")
  // Observe, guard and a plain reply go to the runtime as the gateway counted them, byte for byte.
  for (const mode of ["observe", "guard"]) {
    const plain = extendReply({ usage: { ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, mode, folds: 0 } }, mode })
    assert.equal((await delivered({ ...plain })).text, plain.parts.join(""), mode)
  }
})

test("prune pressure follows the conversation a reply leaves, not every token it thought", () => {
  const user = (id) => ({ info: { id, role: "user", sessionID: "ses", model: { providerID: "nurel", modelID: "coder" } }, parts: [{ type: "text", text: "Next." }] })
  const result = { type: "tool", tool: "read", state: { status: "completed", input: {}, output: "x".repeat(40000) } }
  // Near the trigger: the last segment held 22564 of the context.
  const near = { ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, segments: [{ prompt: 16, completion: 15000, cached: 0 }, { prompt: 15557, completion: 7007, cached: 15000 }], context_tokens: 22564 } }
  const reply = (id, usage) => ({ info: { id, role: "assistant", sessionID: "ses", finish: "tool-calls", time: { created: 1, completed: 2 }, tokens: runtimeUsage(usage).tokens }, parts: [result] })
  const policy = { trigger: 26214 }
  const messages = (usage) => [user("u1"), reply("a1", usage), user("u2"), reply("a2", usage), user("u3")]
  assert.equal(pruneCutoff(messages(conversationUsage(near, true)), policy, undefined), "u3", "near the trigger, the old results are pruned a reply ahead")
  assert.equal(pruneCutoff(messages(near), policy, undefined), undefined, "counted as every token it thought, it is past the trigger and prune gives up")
})

// Contract section 5: replay only what follows the last marker; never text from before it without
// the memory after it; the stored reply keeps all of it.
test("a folded reply goes back with its canonical reasoning alone, byte for byte the same each time, and every cut of NurelCode's own is whole or at a mark", () => {
  const first = memory(1)
  const second = memory(2)
  const reasoning = `Opening thoughts. ${foldMarker(1, first)}${first} more. ${foldMarker(2, second)}${second} Continuation.`
  assert.equal(canonicalReasoning(reasoning), `${second} Continuation.`)
  assert.equal(canonicalReasoning("No fold here."), "No fold here.")
  const user = { info: { id: "u1", role: "user", sessionID: "ses", model: { providerID: "nurel", modelID: "coder" } }, parts: [{ type: "text", text: "Go." }] }
  const folded = { info: { id: "a1", role: "assistant", sessionID: "ses", time: { completed: 2 } }, parts: [{ type: "reasoning", text: "An earlier part. " }, { type: "reasoning", text: reasoning }, { type: "text", text: "Done." }] }
  const copy = structuredClone(folded)
  const replayed = retainReasoning([user, folded, { ...user, info: { ...user.info, id: "u2" } }], {})
  assert.deepEqual(replayed[1].parts, [{ type: "reasoning", text: `${second} Continuation.` }, { type: "text", text: "Done." }])
  assert.deepEqual(folded, copy, "the stored reply keeps its full reasoning for display")
  assert.equal(JSON.stringify(retainReasoning([user, folded], {})), JSON.stringify(retainReasoning([user, structuredClone(folded)], {})), "the same bytes every request, for the prompt cache")
  const plain = { info: { id: "a2", role: "assistant", sessionID: "ses" }, parts: [{ type: "reasoning", text: "Plain." }] }
  assert.equal(foldedReasoning(plain), plain)
  // The watchdog stopped an attempt that had folded: the retry alone goes back, with its own fold cut.
  const retried = { info: { id: "a3", role: "assistant", sessionID: "ses" }, parts: [{ type: "reasoning",
    text: `Attempt one. ${foldMarker(1, first)}${first}\n\n${WATCH_MARK} stopped after about 20,000 tokens without an action; asked again.]\n\nAttempt two.` }] }
  assert.deepEqual(retainReasoning([user, retried], {})[1].parts, [{ type: "reasoning", text: "Attempt two." }])
  const refolded = { ...retried, parts: [{ type: "reasoning", text: `${retried.parts[0].text} ${foldMarker(1, second)}${second} Then.` }] }
  assert.deepEqual(retainReasoning([user, refolded], {})[1].parts, [{ type: "reasoning", text: `${second} Then.` }])
  // An outage's lost reply and an old turn under current-turn retention lose their reasoning whole.
  const lost = { ...folded, info: { ...folded.info, error: { name: "UnknownError", data: { message: "NurelCode: the answer from the nurel gateway broke off (thinking_fold_dispatch): its thinking continuity failed after the reply began, so that reply is lost, and a tool call it had not finished was not run." } } } }
  assert.deepEqual(retainReasoning([user, lost], {})[1].parts, [])
  const old = retainReasoning([user, folded, { ...user, info: { ...user.info, id: "u2" } }], { "nurel/coder": { reasoningRetention: "current-turn" } })
  assert.deepEqual(old[1].parts, [{ type: "text", text: "Done." }])
  // The context diet's prune takes a reply's reasoning whole, folded or not.
  assert.deepEqual(pruneHistory([user, folded, { ...user, info: { ...user.info, id: "u2" } }], "u2")[1].parts, [{ type: "text", text: "Done." }])
})

// A long thought with extend's headers, reasoning one event a read; comment(index) adds a comment before an event.
const thinking = ({ headers = {}, comment = () => "", events = 120, tail = [frame({ content: "Acting." }), frame({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"] } = {}) =>
  streamed([...Array.from({ length: events }, (_, index) => `${comment(index)}${frame({ reasoning_content: `s${index} ` })}`), ...tail], headers)
const EXTEND = { "x-nurel-thinking": "extend", "x-nurel-thinking-contract": EXTEND_CONTRACT }

async function watched(response, options = {}) {
  const trips = []
  const stream = replyStream(response, { observers: [watchThinking({ threshold: 50, body: { messages: [] }, stop: () => {}, onTrip: (trip) => trips.push(trip),
    reissue: async () => streamed([frame({ content: "Acting." }), "data: [DONE]\n\n"]), ...options })] })
  return { text: await stream.text().catch((error) => error.message), trips }
}

// The reply as connectFetch hands it on: its lifetime holds it to its contract's net
// (src/reply-lifetime.js), and the watchdog reads that lifetime. fallback: the offer's limits; progress:
// its progress_s; replies of one session share it, the newest open.
function owned(response, { fallback, progress, now, session = `ses_watch_${randomUUID()}` } = {}) {
  const life = requestLifetime(undefined, undefined, now ? { now } : {})
  life.sent(session, providerBounds({ kind: "nurel" }))
  const answered = life.answer(response, { net: extendNet(response.headers, fallback, progress), gateway: true })
  return { response: answered, lifetime: () => openExtend(session) }
}

// Lets a pending read reach its silence wait.
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve))
}

// Contract section 3.4: the response's header decides, whether or not NurelCode asked for extend.
test("the watchdog defers to a reply its gateway runs in extend, asked for or an operator's default; its lifetime ends one past its wall or budget as an outage, and the watchdog stops one only on the silence its lifetime times", async () => {
  assert.deepEqual((await watched(thinking())).trips.map((trip) => trip.reason), ["thinking"], "without extend, a long thought trips as before")
  assert.deepEqual((await watched(thinking({ headers: { "x-nurel-thinking": "observe" } }))).trips.map((trip) => trip.outcome), ["reissued"], "observe changes nothing")
  const healthy = owned(thinking({ headers: EXTEND, comment: (index) => index % 20 ? "" : `: nurel-thinking {"v":2,"event":"progress","reasoning_tokens":${index * 900}}\n\n` }))
  const deferred = await watched(healthy.response, { lifetime: healthy.lifetime })
  assert.deepEqual(deferred.trips, [], "an extend reply that thinks far past the role's threshold is the gateway's to bound")
  assert.match(deferred.text, /Acting\./)
  // The reasoning past budget + answer + 4096 (131072 + 32768 + 4096), by the gateway's own count: a
  // broken answer the turn goes on from, never a watchdog stop.
  const over = owned(thinking({ headers: EXTEND, comment: (index) => index === 60 ? `: nurel-thinking {"v":2,"event":"progress","reasoning_tokens":167937}\n\n` : "" }))
  const past = await watched(over.response, { lifetime: over.lifetime })
  assert.deepEqual([past.trips, gatewayOutage(past.text)?.code], [[], "extend_budget"])
  // The elapsed time past wall + 60 s (2400 + 60): the same.
  const clock = { at: 0 }
  const reasoning = (count) => Array.from({ length: count }, (_, index) => frame({ reasoning_content: `s${index} ` }))
  const later = owned(streamed([...reasoning(30), () => { clock.at = 2461 * 1000; return frame({ reasoning_content: "later " }) }, ...reasoning(30), frame({ content: "Acting." }), "data: [DONE]\n\n"], EXTEND), { now: () => clock.at })
  const late = await watched(later.response, { lifetime: later.lifetime })
  assert.deepEqual([late.trips, gatewayOutage(late.text)?.code], [[], "extend_wall"])
  // Without a contract header the offer's limits stand in; without any limit it watches as before.
  const offered = owned(thinking({ headers: { "x-nurel-thinking": "extend" } }), { fallback: { budget: 131072, wall: 2400, answer: 32768 } })
  assert.deepEqual((await watched(offered.response, { lifetime: offered.lifetime })).trips, [])
  const unbounded = owned(thinking({ headers: { "x-nurel-thinking": "extend" } }))
  assert.deepEqual((await watched(unbounded.response, { lifetime: unbounded.lifetime })).trips.map((trip) => trip.reason), ["thinking"])
})

test("the watchdog stops an extend reply that sends no byte at all for max(3 × progress_s, 180) s, as its lifetime times it, waits short of that, and reports a second silence in a row with the gateway's limits", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
  t.after(() => mock.timers.reset())
  // With progress_s 90: 270 s.
  const stalled = owned(streamed([frame({ reasoning_content: "s " }), () => new Promise(() => {})], EXTEND), { progress: 90 })
  const silent = watched(stalled.response, { lifetime: stalled.lifetime })
  await settle()
  mock.timers.tick(270000)
  const stopped = await silent
  assert.deepEqual(stopped.trips.map((trip) => trip.reason), ["silence"])
  assert.match(stopped.text, /then nothing from the gateway for 270 s/)
  const resume = {}
  const waiting = owned(streamed([frame({ reasoning_content: "s " }), () => new Promise((resolve) => { resume.go = resolve })], EXTEND), { progress: 90 })
  const short = watched(waiting.response, { lifetime: waiting.lifetime })
  await settle()
  mock.timers.tick(269000)
  await settle()
  resume.go(`${frame({ content: "Acting." })}data: [DONE]\n\n`)
  assert.deepEqual((await short).trips, [], "short of the silence, it waits")
  // Both attempts silent: the retry's lifetime is the session's newest reply.
  const quiet = () => owned(streamed([frame({ reasoning_content: "s " }), () => new Promise(() => {})], EXTEND), { progress: 90, session: "ses_watch_twice" })
  const first = quiet()
  const twice = replyStream(first.response, { observers: [watchThinking({ threshold: 50, body: { messages: [] }, stop: () => {}, lifetime: first.lifetime, reissue: async () => quiet().response })] })
  const reported = twice.text().then(() => undefined, (error) => error)
  await settle()
  mock.timers.tick(270000)
  await settle()
  mock.timers.tick(270000)
  const error = await reported
  assert.ok(error.message.startsWith(THINKING_ERROR))
  assert.match(error.message, /the last of them without a byte from the gateway; the gateway's extend limits are 131,072 thinking tokens and 40 min/)
  assert.equal(retriedAfter(error), false, "final: the runtime does not send it again (test/final-words.test.js)")
})

test("a fold's memory is no reasoning of the model's: the watchdog's count skips it", async () => {
  const big = "x ".repeat(4000)
  const reply = streamed([frame({ reasoning_content: `${foldMarker(1, big)}${big}` }), frame({ content: "Acting." }), "data: [DONE]\n\n"])
  const timing = {}
  assert.deepEqual((await watched(reply, { timing })).trips, [])
  assert.ok(timing.thinkTokens <= 1, `only the marker's leading newline counts, not 8,000 characters of memory (${timing.thinkTokens})`)
})

// Contract section 7: a guard over the whole reasoning skips the memory span after each marker.
test("the repetition guard reads reasoning without each fold's memory, so a memory with open parentheses or repeated lines never trips it", async () => {
  const nested = Array.from({ length: 30 }, (_, index) => `(clause ${index} of the hangar's`).join(" ")
  const repeated = "Let me check the case again.\n".repeat(40)
  const block = `[nurel fold 1: earlier reasoning was condensed.]\n\n${nested}\n[...]\n${repeated}`
  const marker = foldMarker(1, block)
  // The marker split across deltas, and the memory across several.
  const deltas = ["Thinking about it. ", marker.slice(0, 9), marker.slice(9, 30), marker.slice(30) + block.slice(0, 500), block.slice(500, 1500), block.slice(1500), " So the answer follows."]
  const response = streamed([...deltas.map((delta) => frame({ reasoning_content: delta })), frame({ content: "Done." }), "data: [DONE]\n\n"])
  const controller = new AbortController()
  assert.match(await replyStream(response, { abort: controller, observers: [repetitionGuard()] }).text(), /Done\./)
  assert.equal(controller.signal.aborted, false)
  const bare = streamed([frame({ reasoning_content: `Thinking about it. ${block}` }), frame({ content: "Done." }), "data: [DONE]\n\n"])
  await assert.rejects(replyStream(bare, { abort: new AbortController(), observers: [repetitionGuard()] }).text(), new RegExp(REPETITION_ERROR.slice(0, 40).replace(/[.]/g, "\\.")), "the same text without its marker trips")
  // The filter itself: what the model generated, the memory skipped by its length in code points.
  const filter = foldFilter()
  const emoji = "memory 🙂 with a pair"
  const split = `${foldMarker(1, emoji)}${emoji}`
  const pair = split.indexOf("🙂") + 1
  assert.equal([`before ${split.slice(0, pair)}`, `${split.slice(pair)} after`].map(filter).join(""), "before \n after", "the marker's leading newline stays, the marker and memory go")
  assert.equal(foldFilter()("a ⟦bracket⟧ stays"), "a ⟦bracket⟧ stays")
})

// Contract section 3.5: an unplanned failure after the response starts is an in-stream error, then the
// end comment, then [DONE]; nothing of that attempt is an answer, and it is retried as any failed request.
test("an in-stream thinking error fails the reply in the outage's words after its closing report, so the turn waits for the model and goes on", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-thinking-error-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_TEST_KEY", models: { coder: { id: "@coder", context: 262144, tools: true } } } } }))
  const send = connectFetch(fetch, { registry, provider: "gw" })
  t.after(() => send.release())
  gateway.reply((entry, response) => gateway.extend(entry, response, { folds: [{ memory: memory(1), after: "Next. ", tokens: 61440 }], error: "thinking_fold_dispatch" }))
  const response = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [{ role: "user", content: "Go." }] }),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel-writer", "x-session-affinity": "ses_error" } })
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const seen = { text: "", error: undefined }
  while (true) {
    const chunk = await reader.read().catch((error) => { seen.error = error; return { done: true } })
    if (chunk.done) break
    seen.text += decoder.decode(chunk.value, { stream: true })
  }
  assert.ok(seen.error, "the reply fails")
  assert.equal(seen.text.includes('"error"'), false, "the gateway's error event never reaches the runtime, which would end the turn on its words")
  assert.match(seen.text, /: nurel-thinking \{"v":2,"event":"end"[^\n]*"stop_reason":"error:thinking_fold_dispatch"/, "the closing report goes by for the record")
  assert.equal(seen.text.includes("[DONE]"), false)
  assert.deepEqual(gatewayOutage(seen.error.message), { kind: "broken", code: "thinking_fold_dispatch" })
  assert.deepEqual(replyOutage({ role: "assistant", error: { name: "UnknownError", data: { message: seen.error.message } }, time: { created: 1, completed: 2 } }), { kind: "broken", code: "thinking_fold_dispatch" })
  // A reply that ends well passes whole.
  gateway.reply((entry, response) => gateway.extend(entry, response, { usage: MEASURED }))
  const fine = await send(`${gateway.url}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "@coder", stream: true, messages: [] }),
    headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-agent": "nurel-writer", "x-session-affinity": "ses_fine" } })
  assert.equal(await fine.text(), extendReply({ usage: MEASURED }).parts.join(""))
})

test("a gateway's offer gives its request bound the extend wall clock, and the generation policy carries no second copy of the reply's net", async () => {
  const doc = changed({ qwen36: { thinking: thinkingView({ report: { progress_s: 20 } }) } })
  const registry = await gatewayRegistry(doc)
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp", { [GATEWAY_KEY]: KEY })
  // The reply's lifetime reads the serving offer's progress period and limits itself (src/reply-lifetime.js).
  assert.equal(registry.providers.nurel.models.coder.gateway.thinking.progress, 20)
  assert.equal(config.plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models["nurel/coder"].thinking, undefined, "no role opted in: no header, and no net")
  assert.equal(config.plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models["nurel/main"].thinking, undefined, "an offer without a policy has none")
  // The whole request: 30 minutes as before, plus the longest wall (the ceiling's 3600 s) and its
  // minute of grace; the waits for headers and between chunks keep their 30 minutes.
  assert.deepEqual(config.provider.nurel.options, { baseURL: registry.providers.nurel.baseURL, apiKey: `{env:${GATEWAY_KEY}}`, ...providerTimeouts(1800000, 1800000 + 3660000) })
  assert.notDeepEqual(providerTimeouts(1800000, 1800000 + 3660000), providerTimeouts(1800000 + 3660000))
  assert.deepEqual(thinkingFields(EXTEND_CONTRACT), { v: 2, mode: "extend", scope: "answer", budget: 131072, folds: 3, wall: 2400, loop: "tolerant", answer: 32768 })
  assert.deepEqual(thinkingFields(`Extend; Budget=12; requested=EXTEND; note=${"x".repeat(513)}`), { mode: "extend", budget: 12, requested: "extend" })
  assert.equal(transcript.summaryAgent.length > 0, true)
})

// Contract section 4: per model and turn, the mode and contract headers and report v2, with zeros
// where nothing happened, tolerating new fields and versions; with watchdog stops and compactions they
// answer whether server compression helps a model.
test("each reply's record keeps report v2, what the contract header granted and its progress count; the per-model summary sets compactions and watchdog stops beside task success", async (t) => {
  const reply = extendReply({ folds: [{ memory: memory(1), after: "Next. ", tokens: 15000 }, { memory: memory(2), after: "Last. ", tokens: 29000 }], usage: MEASURED,
    contract: `${EXTEND_CONTRACT}; future=yes` })
  const records = []
  const { observeRequest, timingStore } = await import("../src/request-timing.js")
  await replyStream(streamed([...reply.parts], reply.headers), { observers: [observeRequest({ agent: "nurel-writer", reference: "nurel/coder", sessionID: "ses_extend" }, performance.now(), { onTiming: (record) => records.push(record) })] }).text()
  const thinking = records[0].thinking
  assert.deepEqual(thinking.contract, { v: 2, mode: "extend", scope: "answer", budget: 131072, folds: 3, wall: 2400, loop: "tolerant", answer: 32768, future: "yes" })
  assert.deepEqual(thinking.usage, MEASURED.nurel_thinking, "report v2 whole: segments with their cache hits, reasoning generated and carried, excised tokens")
  assert.deepEqual([thinking.mode, thinking.progress, thinking.events.map((event) => event.event)], ["extend", 2, ["fold", "fold", "end"]], "progress comments counted, the rest kept")
  assert.deepEqual(thinking.events.at(-1).segments, MEASURED.nurel_thinking.segments)
  // A newer report keeps what it says, and its unknown fields, bounded.
  const newer = extendReply({ usage: { ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, v: 3, segments: Array.from({ length: 40 }, () => ({ prompt: 1, completion: 2, cached: 1, extra: "x" })),
    ledger: { fold: 1, deep: { more: 1 } }, recipe: "sglang-abort", list: [1, 2] } } })
  const later = []
  await replyStream(streamed([...newer.parts], newer.headers), { observers: [observeRequest({ agent: "nurel-writer", reference: "nurel/coder" }, performance.now(), { onTiming: (record) => later.push(record) })] }).text()
  assert.deepEqual([later[0].thinking.usage.v, later[0].thinking.usage.segments.length, later[0].thinking.usage.segments[0], later[0].thinking.usage.ledger, later[0].thinking.usage.recipe, later[0].thinking.usage.list],
    [3, 16, { prompt: 1, completion: 2, cached: 1 }, { fold: 1 }, "sglang-abort", undefined])
  // The timing log keeps them; the summary reads them per model.
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-thinking-record-"))
  removeLast(t, directory)
  await timingStore(directory)({ ...records[0], totalMs: 10 })
  const { readTiming } = await import("../src/timing-log.js")
  const [entry] = await readTiming(directory)
  assert.deepEqual(entry.thinking, thinking)
  const { thinkingSummary, continuityLines } = await import("../src/context-strategy.js")
  const request = (session, extra) => ({ ...entry, session, at: 1, ...extra })
  const entries = [request("ses_a"), request("ses_a", { thinking: { ...thinking, contract: { v: 2, mode: "guard", budget: 4096, requested: "extend" } }, watchdog: "reissued" }), request("ses_a", { summary: true, thinking: undefined }),
    request("ses_b", { thinking: { mode: "observe", usage: { v: 2, mode: "observe", folds: 0, stop_reason: "natural" } } }), request("ses_b", { summary: true, thinking: undefined }), request("ses_b", { summary: true, thinking: undefined })]
  const outcomes = [{ model: "nurel/coder", success: true, usage: [{ role: "coder", extended: 2 }] }, { model: "nurel/coder", success: false, usage: [{ role: "coder" }] }]
  const summary = thinkingSummary(entries, (reference) => reference === "nurel/coder", outcomes)
  assert.deepEqual(summary.extend, { replies: 2, folds: 4, reasoning: { generated: 74000, carried: 27114 }, excised: { loop: 0, dedupe: 240, loop_shadow: 80 }, budgetUsed: 74000,
    segments: { count: 6, prompt: 27146, cached: 12064 }, contextTokens: { median: 14564, p90: 14564 } })
  assert.deepEqual([summary.thinking.stops, summary.thinking.granted, summary.thinking.fellBack], [{ natural: 3 }, { extend: 1, guard: 1 }, { "extend -> guard": 1 }])
  assert.deepEqual(summary.comparison, { extend: { requests: 2, compactions: 1, watchdog: 1 }, other: { requests: 1, compactions: 2, watchdog: 0 },
    tasks: { extend: { tasks: 1, succeeded: 1 }, other: { tasks: 1, succeeded: 0 } } })
  const registry = await gatewayRegistry()
  const lines = continuityLines(registry, "qwen36", entries, outcomes)
  assert.ok(lines.includes("Replies the gateway ran in extend: 2, with 4 folds; reasoning generated 74000, carried 27114; excised loop 0, dedupe 240, loop_shadow 80; budget used 74000; prompt-cache hits 12064 of 27146 segment prompt tokens over 6 segments; context tokens median 14564, 90th percentile 14564."), lines.join("\n"))
  assert.ok(lines.includes("Granted by X-Nurel-Thinking-Contract: extend 1, guard 1; fell back from what was asked: extend -> guard 1."))
  assert.ok(lines.includes("Sessions with extend replies: 2 requests, 1 compactions (50 per 100 requests), 1 watchdog stops (50 per 100 requests); other sessions: 1 requests, 2 compactions (200 per 100 requests), 0 watchdog stops (0 per 100 requests)."))
  assert.ok(lines.includes("Coding tasks with extend replies: 1 of 1 succeeded; without: 0 of 1."))
})

test("a reply whose usage leaves the reasoning count out takes it from a coherent thinking report, for the timing log and what reads it", async (t) => {
  const { observeRequest, timingStore } = await import("../src/request-timing.js")
  const { readTiming } = await import("../src/timing-log.js")
  const { thinkingSummary } = await import("../src/context-strategy.js")
  const bare = (usage) => Object.fromEntries(Object.entries(usage).filter(([key]) => key !== "completion_tokens_details"))
  const record = async (usage) => {
    const records = []
    const reply = extendReply({ usage })
    await replyStream(streamed([...reply.parts], reply.headers), { observers: [observeRequest({ agent: "nurel-writer", reference: "nurel/coder", sessionID: "ses_reasoning" }, performance.now(), { onTiming: (item) => records.push(item) })] }).text()
    return records[0]
  }
  const filled = await record(bare(MEASURED))
  assert.deepEqual([filled.outputTokens, filled.reasoningTokens], [37007, 37000])
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-thinking-reasoning-"))
  removeLast(t, directory)
  await timingStore(directory)({ ...filled, totalMs: 10 })
  const [entry] = await readTiming(directory)
  assert.equal(entry.reasoningTokens, 37000, "the timing log, which task outcomes sum")
  assert.deepEqual(thinkingSummary([entry], (reference) => reference === "nurel/coder").reasoningTokens, { replies: 1, median: 37000, p90: 37000 })
  const conflict = await record({ ...MEASURED, completion_tokens_details: { reasoning_tokens: 36000 } })
  assert.equal(conflict.reasoningStatus, "conflict")
  assert.equal(conflict.reasoningTokens, undefined)
  assert.equal((await record(bare({ ...MEASURED, nurel_thinking: { ...MEASURED.nurel_thinking, reasoning_tokens: { generated: 40000, carried: 0, exact: true } } }))).reasoningTokens, undefined)
  assert.equal((await record({ ...bare(MEASURED), completion_tokens: undefined })).reasoningTokens, undefined, "nor one without a whole completion to hold it")
})

// Contract section 2.2: a role's thinking cap T as budget, scope=answer, its wall clock; "no cap" as
// the offer's ceiling; guard and observe settable too; off by default.
test("a role the user opts in on a gateway model sends its own X-Nurel-Thinking with its thinking cap, where the offer allows the mode; the rest send the report alone", async () => {
  const { generationReport, thinkingRequests, thinkingWatch, updateGeneration } = await import("../src/generation.js")
  const doc = changed({ qwen36: { thinking: thinkingView() }, pennyroyal: { thinking: thinkingView({ modes: ["off", "observe", "guard"] }) } })
  const base = await gatewayRegistry(doc)
  const requests = (registry, alias) => thinkingRequests(registry.providers.nurel, registry.providers.nurel.models[alias])
  assert.deepEqual(requests(base, "coder"), {}, "off by default: nothing beyond the report every gateway request asks for")
  // nurelcode generation set coder-1 --thinking-gateway coder=extend, and the same with --role.
  const opted = updateGeneration(base, "coder-1", { "thinking-gateway": "coder=extend" })
  assert.deepEqual(opted.providers.nurel.models.coder.generation.roles.coder, { thinkingGateway: "extend" })
  assert.deepEqual(updateGeneration(base, "coder-1", { role: "coder", "thinking-gateway": "extend" }).providers.nurel.models.coder.generation, opted.providers.nurel.models.coder.generation)
  assert.deepEqual(requests(opted, "coder"), { coder: { mode: "extend", header: "v=2; mode=extend; scope=answer" } }, "no thinking set: the offer's default budget runs")
  // The watchdog holds a reply the gateway did not run in extend to that same default, not the role's own 16K.
  assert.equal(thinkingWatch(opted.providers.nurel, opted.providers.nurel.models.coder).coder, 131072)
  const set = updateGeneration(opted, "coder-1", { role: "coder", thinking: "65536" })
  assert.equal(requests(set, "coder").coder.header, "v=2; mode=extend; budget=65536; scope=answer", "the user's number as its budget")
  assert.equal(thinkingWatch(set.providers.nurel, set.providers.nurel.models.coder).coder, 65536)
  const uncapped = updateGeneration(updateGeneration(opted, "coder-1", { role: "coder", thinking: "server" }), "coder-1", { role: "coder", "thinking-wall": "1800" })
  assert.equal(requests(uncapped, "coder").coder.header, "v=2; mode=extend; budget=262144; scope=answer; wall=1800", "no cap: the offer's ceiling, with the wall clock the user set")
  assert.equal(thinkingWatch(uncapped.providers.nurel, uncapped.providers.nurel.models.coder).coder, 262144, "server: watched at the offer's ceiling, not left unbounded")
  assert.equal(thinkingWatch(base.providers.nurel, base.providers.nurel.models.coder).coder, 16384, "a role not opted in keeps its own budget")
  // Extend where the offer does not list it is not asked for; guard and observe are settable, observe always allowed.
  const main = updateGeneration(base, "main", { "thinking-gateway": "extend" })
  assert.match(requests(main, "main").coordinator.why, /does not offer extend on this model now \(modes off, observe, guard\)/)
  assert.equal(requests(updateGeneration(base, "main", { "thinking-gateway": "guard" }), "main").coordinator.header, "v=2; mode=guard")
  assert.equal(requests(updateGeneration(base, "code-review", { role: "reviewer", "thinking-gateway": "observe" }), "reviewer").reviewer.header, "v=2; mode=observe", "observe is always allowed, policy or not")
  assert.match(requests(updateGeneration(base, "code-review", { role: "reviewer", "thinking-gateway": "guard" }), "reviewer").reviewer.why, /publishes no thinking policy/)
  assert.equal(updateGeneration(opted, "coder-1", { "thinking-gateway": "coder=default" }).providers.nurel.models.coder.generation.roles, undefined, "default takes it back")
  // Refused with a reason.
  for (const [values, reason] of [[{ role: "summary", "thinking-gateway": "extend" }, /A summary never asks a gateway/], [{ "thinking-gateway": "sometimes" }, /must be off, observe, guard, extend or default/],
    [{ "thinking-wall": "soon" }, /whole number of seconds/], [{ "thinking-wall": "0" }, /from 1 to 86400/], [{ role: "reviewer", "thinking-gateway": "coder=extend" }, /names role coder, but --role names reviewer/],
    [{ "thinking-gateway": "coder=extend", temperature: "1" }, /--role applies only to/]])
    assert.throws(() => updateGeneration(base, "coder-1", values), reason, JSON.stringify(values))
  const { soloRegistry } = await import("./fixtures/model-visible.js")
  assert.throws(() => updateGeneration(soloRegistry(), "main", { "thinking-gateway": "extend" }), /apply to a model on a Nurel Connect gateway/)
  // generation show says what each role sends; the launch hands the opted-in role's header to the request path.
  assert.deepEqual(generationReport(uncapped, "coder-1").thinkingGateway.roles, {
    coordinator: "X-Nurel-Thinking: v=2 (the operator's mode; opt in with generation set --role coordinator --thinking-gateway extend)",
    coder: "X-Nurel-Thinking: v=2; mode=extend; budget=262144; scope=answer; wall=1800",
    reviewer: "X-Nurel-Thinking: v=2 (the operator's mode; opt in with generation set --role reviewer --thinking-gateway extend)",
    council: "X-Nurel-Thinking: v=2 (the operator's mode; opt in with generation set --role council --thinking-gateway extend)" })
  const config = buildConfig(uncapped, "/tmp/registry.json", "/tmp", { [GATEWAY_KEY]: KEY })
  assert.deepEqual(config.plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models["nurel/coder"].thinking.headers, { coder: "v=2; mode=extend; budget=262144; scope=answer; wall=1800" })
})

test("an opted-in role's requests reach the gateway with its header and no native thinking field; every other request of the same model asks for the report alone", async (t) => {
  const gateway = await nurelGateway()
  t.after(async () => { await releaseLeases(); await gateway.close() })
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-thinking-opt-in-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ providers: { gw: { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_TEST_KEY", models: { coder: { id: "@coder", context: 262144, tools: true } } } } }))
  const connection = connectFetch(fetch, { registry, provider: "gw" })
  t.after(() => connection.release())
  const header = "v=2; mode=extend; budget=16384; scope=answer"
  // The production order: the generation fetch outside, the gateway's connection innermost.
  const send = generationFetch(connection, { "gw/coder": { context: 262144, budgets: { coder: { maxTokens: 32768, thinking: 16384, field: "thinking_budget_tokens" } }, thinking: { headers: { coder: header } } } },
    { roles: { "nurel-writer": "coder", nurel: "coordinator" } })
  const ask = (agent, session) => send(`${gateway.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${gateway.key}`, "x-nurel-generation": "gw/coder", "x-nurel-agent": agent, "x-session-affinity": session },
    body: JSON.stringify({ model: "@coder", stream: true, messages: [{ role: "user", content: "Go." }], custom_params: { thinking_budget: 2048 } }) }).then((response) => response.text())
  await ask("nurel-writer", "ses_coder")
  await ask("nurel", "ses_main")
  await ask(transcript.summaryAgent, "ses_coder")
  assert.deepEqual(gateway.chats().map((entry) => entry.headers["x-nurel-thinking"]), [header, "v=2", "v=2"], "the coder's own requests only; main and a summary ask for the report")
  assert.deepEqual(gateway.chats().map((entry) => Object.keys(entry.body).filter((key) => /thinking|custom_params/.test(key))), [[], [], []], "no native thinking field on any of them")
})
