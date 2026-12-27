import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { updateGeneration, generationReport } from "../src/generation.js"
import { validateRegistry, saveRegistry, loadRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import generationPlugin from "../src/generation-plugin.js"
import { generationFetch, retainReasoning, boundReasoning, pruneCutoff, pruneHistory } from "../src/generation-runtime.js"
import { outputBudgets } from "../src/output-budget.js"
import { STEP_LIMIT_NOTICE } from "../src/step-limit.js"
import { repetitionDetector, REPETITION_ERROR } from "../src/repetition.js"
import { syncContext } from "../src/context.js"
import { transcript } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const looping = "Let me run.\nLet me do it.\nLet me proceed.\nLet me execute.\n".repeat(30)

test("server plugin exports only its entry point, never helper functions", async () => {
  const plugin = await import("../src/generation-plugin.js")
  assert.deepEqual(Object.keys(plugin), ["default"])
  const hooks = await plugin.default({}, { models: {}, providers: [] })
  assert.equal(typeof hooks.config, "function")
})

test("guard detects fragmented repetitive narration and preserves varied reasoning", () => {
  const detector = repetitionDetector()
  assert.ok([...looping].some((char) => detector(char)))
  const normal = repetitionDetector()
  for (let index = 0; index < 300; index++) assert.equal(normal(`Step ${index}: inspect file_${index}, check boundary ${index * 23}, and use test_${index} for evidence.\n`), false)
  const continuous = repetitionDetector()
  assert.ok(continuous("I must execute the command now ".repeat(100)))
})

test("generation validation and settings keep context independent and preserve original registry", () => {
  const source = structuredClone(example)
  source.providers.lan.models.glm.id = "deepseek-v4.1-flash"
  source.providers.lan.models.glm.context = 524288
  source.providers.lan.models.glm.contextMode = "manual"
  const updated = updateGeneration(source, "main", { "reasoning-retention": "current-turn", "max-output": "32768", temperature: "1", "top-p": "0.95", "top-k": "0", "min-p": "0" })
  assert.equal(source.providers.lan.models.glm.generation, undefined)
  assert.equal(updated.providers.lan.models.glm.context, 524288)
  assert.equal(generationReport(updated).maxOutputTokens, 32768)
  const config = buildConfig(updated, "/tmp/workflow.json", "/tmp")
  assert.equal(config.provider.lan.models.glm.limit.context, 524288)
  assert.equal(config.provider.lan.models.glm.limit.output, 32768)
  assert.equal(config.provider.lan.models.glm.options.top_k, 0)
  source.specialists["code-review"].model = source.main
  assert.equal(generationReport(updateGeneration(source, "code-review", { "max-output": "16384" }), "code-review").maxOutputTokens, 16384)
  for (const flags of [{ temperature: "3" }, { "top-p": "0" }, { "min-p": "2" }, { "top-k": "1.5" }, { "max-output": "-1" }, { "max-output": "" }, { "repetition-guard": "maybe" }, { "reasoning-retention": "none" }])
    assert.throws(() => updateGeneration(source, "main", flags))
  const reset = updateGeneration(updated, "main", { temperature: "default", "max-output": "server" })
  assert.equal(reset.providers.lan.models.glm.generation.sampling.temperature, undefined)
  assert.equal(generationReport(reset).maxOutputTokens, "server")
  const invalid = structuredClone(source)
  invalid.providers.lan.models.glm.generation = { maxOutputToken: 10 }
  assert.throws(() => validateRegistry(invalid), /Unknown generation/)
})

test("reasoning retention changes outgoing copies only and preserves current tool history", async () => {
  const messages = [
    { info: { role: "user", model: { providerID: "lan", modelID: "glm" } }, parts: [{ type: "text", text: "Earlier goal" }] },
    { info: { role: "assistant" }, parts: [{ type: "reasoning", text: "Old thinking" }, { type: "text", text: "Earlier answer" }, { type: "tool", tool: "read" }] },
    { info: { role: "user", model: { providerID: "lan", modelID: "glm" } }, parts: [{ type: "text", text: "New goal" }] },
    { info: { role: "assistant" }, parts: [{ type: "reasoning", text: "Current thinking" }, { type: "tool", tool: "read" }] },
    { info: { role: "assistant", error: { data: { message: REPETITION_ERROR } } }, parts: [{ type: "reasoning", text: looping }, { type: "text", text: looping }] },
  ]
  const policies = { "lan/glm": { reasoningRetention: "current-turn" } }
  const result = retainReasoning(messages, policies)
  assert.deepEqual(result[1].parts.map((part) => part.type), ["text", "tool"])
  assert.deepEqual(result[3], messages[3])
  assert.deepEqual(result[4].parts, [])
  assert.equal(messages[1].parts[0].text, "Old thinking")
  assert.equal(retainReasoning(messages, { "lan/glm": {} })[1].parts[0].text, "Old thinking")
  const plugin = await generationPlugin({}, { models: policies, providers: [] })
  const output = { messages: messages.slice() }
  const array = output.messages
  await plugin["experimental.chat.messages.transform"]({}, output)
  assert.equal(output.messages, array)
  assert.equal(output.messages[1].parts[0].text, "Earlier answer")
  assert.equal(messages[1].parts[0].text, "Old thinking")
})

test("a /btw side question does not start a new turn: its fork keeps the reasoning main's last request carried", () => {
  const model = { providerID: "lan", modelID: "glm" }
  const main = [
    { info: { id: "u1", role: "user", model }, parts: [{ type: "text", text: "Earlier goal" }] },
    { info: { id: "a1", role: "assistant" }, parts: [{ type: "reasoning", text: "OLD" }, { type: "text", text: "Earlier answer" }] },
    { info: { id: "u2", role: "user", model }, parts: [{ type: "text", text: "Current goal" }] },
    { info: { id: "a2", role: "assistant" }, parts: [{ type: "reasoning", text: "CURRENT" }, { type: "tool", tool: "read" }] },
  ]
  const policies = { "lan/glm": { reasoningRetention: "current-turn" } }
  const side = { info: { id: "u3", role: "user", model }, parts: [{ type: "text", text: "[Side question · /btw] ...", metadata: { nurelSide: true } }] }
  assert.deepEqual(retainReasoning([...main, side], policies).slice(0, -1), retainReasoning(main, policies), "the fork's history renders as main's last request did")
  const next = { info: { id: "u3", role: "user", model }, parts: [{ type: "text", text: "Next goal" }] }
  assert.equal(retainReasoning([...main, next], policies)[3].parts[0].type, "tool", "a real next turn still drops the earlier turn's reasoning")
})

function event(delta) { return `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\r\n\r\n` }
function completedResponse() {
  return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "A complete visible summary." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } })
}

test("summary sizing reserves the actual large reply cap and refuses before provider dispatch", async () => {
  const sent = []
  const request = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return completedResponse() },
    // As the launch builds it: the explicit cap is every role's budget (src/output-budget.js).
    { "lan/fixture": { context: 524288, maxOutputTokens: 65536, budgets: outputBudgets({ outputMode: "server", context: 524288, generation: { maxOutputTokens: 65536 } }) } })
  const body = { model: "fixture", messages: [{ role: "user", content: "x".repeat(491000 * 3) }], max_tokens: 1024 }
  const response = await request("http://fixture.invalid/v1/chat/completions", { body: JSON.stringify(body),
    headers: { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "compaction" } })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /does not fit/)
  assert.equal(sent.length, 0)
  assert.equal(body.max_tokens, 1024)
  const normal = await request("http://fixture.invalid/v1/chat/completions", { body: JSON.stringify(body),
    headers: { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel" } })
  assert.equal(normal.status, 200)
  // An ordinary request keeps the user's cap within the room its long prompt leaves (SGLang refuses more).
  assert.ok(sent[0].max_tokens > 4096 && sent[0].max_tokens < 65536, "ordinary generations get the user's cap, fitted to the room left")
  const fitted = await request("http://fixture.invalid/v1/chat/completions", { body: JSON.stringify({ ...body, messages: [{ role: "user", content: "Short evidence" }] }),
    headers: { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "compaction" } })
  assert.equal(fitted.status, 200)
  await fitted.text()
  assert.equal(sent.at(-1).max_tokens, 65536, "an explicit large summary cap is honored when input and reply fit")
})

test("server-default and unlimited summaries get finite reserved caps while ordinary output remains unchanged", async () => {
  const sent = []
  const request = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return completedResponse() },
    { "lan/fixture": { context: 524288 } })
  for (const limits of [{}, { max_tokens: -1 }, { max_tokens: 524288 }, { max_completion_tokens: 65536 }, { max_tokens: 8192 }]) {
    const body = { model: "fixture", messages: [{ role: "user", content: "Continue the review" }], ...limits }
    const summary = await request("http://fixture.invalid/v1/chat/completions", { body: JSON.stringify(body),
      headers: { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "compaction" } })
    assert.equal(summary.status, 200)
    await summary.text()
    assert.equal(sent.at(-1).max_tokens, limits.max_tokens === 8192 ? 8192 : 32768)
    assert.equal(sent.at(-1).max_completion_tokens, undefined)
    await request("http://fixture.invalid/v1/chat/completions", { body: JSON.stringify(body),
      headers: { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel" } })
    assert.deepEqual(sent.at(-1), body)
  }
})

test("automatic and manual compaction markers preserve the current turn's reasoning prefix", async () => {
  const model = { providerID: "lan", modelID: "glm" }
  const messages = [
    { info: { id: "old_u", role: "user", model }, parts: [{ type: "text", text: "Earlier goal" }] },
    { info: { id: "old_a", role: "assistant" }, parts: [{ type: "reasoning", text: "OLD" }] },
    { info: { id: "current_u", role: "user", model }, parts: [{ type: "text", text: "Current goal" }] },
    { info: { id: "current_a", role: "assistant" }, parts: [{ type: "reasoning", text: "CURRENT CACHED THINKING" }, { type: "text", text: "Reading" }] },
  ]
  const policies = { "lan/glm": { reasoningRetention: "current-turn", context: 524288 } }
  const normal = retainReasoning(messages, policies)
  for (const auto of [true, false]) {
    const marker = { info: { id: "compact_u", role: "user", model }, parts: [{ type: "compaction", auto }] }
    const summary = retainReasoning([...messages, marker], policies)
    assert.deepEqual(summary.slice(0, -1), normal, "a summary extends the cached conversation without dropping its current reasoning")
    const bounded = boundReasoning([...messages, marker], { context: 524288 }, "current_u")
    assert.equal(bounded.cutoff, "current_u", "a fitting marker must not move the cutoff past current-turn reasoning")
    assert.equal(bounded.messages[3].parts[0].text, "CURRENT CACHED THINKING")
  }
  assert.equal(messages[1].parts[0].text, "OLD", "stored history is untouched")
})

test("the compaction marker's model cannot prematurely strip the cached reasoning prefix", async () => {
  const model = { providerID: "lan", modelID: "glm" }
  const messages = [
    { info: { id: "u", sessionID: "ses_marker_policy", role: "user", model }, parts: [{ type: "text", text: "Goal" }] },
    { info: { id: "a", role: "assistant" }, parts: [{ type: "reasoning", text: "x".repeat(300000) }] },
    { info: { id: "c", role: "user", model: { providerID: "other", modelID: "huge" } }, parts: [{ type: "compaction", auto: true }] },
  ]
  const plugin = await generationPlugin({}, { providers: [], models: { "lan/glm": { context: 100000, reasoningRetention: "all" }, "other/huge": { context: 1000000, reasoningRetention: "all" } } })
  const output = { messages: messages.slice() }
  await plugin["experimental.chat.messages.transform"]({}, output)
  assert.equal(output.messages[1].parts[0].text.length, 300000)
})

test("stream guard cancels upstream without retry, preserves headers and applies alias-specific caps", async () => {
  let calls = 0
  let cancelled = false
  let signal
  const fetcher = generationFetch(async (_url, init) => {
    calls++
    signal = init.signal
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer secret")
    assert.equal(new Headers(init.headers).has("x-nurel-generation"), false)
    const body = JSON.parse(init.body)
    assert.equal(body.temperature, 1)
    assert.equal(body.top_p, 0.95)
    assert.equal(body.top_k, 0)
    assert.equal(body.min_p, 0)
    assert.equal(body.max_tokens, 32768)
    assert.equal(body.max_completion_tokens, undefined)
    assert.equal(body.id_slot, 2)
    const bytes = new TextEncoder().encode(event({ reasoning_content: looping }))
    let offset = 0
    return new Response(new ReadableStream({ pull(controller) {
      if (offset >= bytes.length) { controller.enqueue(new TextEncoder().encode(": idle\n\n")); return }
      controller.enqueue(bytes.slice(offset, offset += 17))
    }, cancel() { cancelled = true } }), { headers: { "content-type": "text/event-stream", "x-request-id": "preserved" } })
  }, { "deepseek/check": { budgets: { coordinator: { maxTokens: 32768 } }, sampling: { temperature: 1, topP: 0.95, topK: 0, minP: 0 } } })
  const response = await fetcher("http://fixture.invalid/v1/chat/completions", { headers: { authorization: "Bearer secret", "x-nurel-generation": "deepseek/check" }, body: JSON.stringify({ stream: true, id_slot: 2, max_completion_tokens: 42 }) })
  assert.equal(response.headers.get("x-request-id"), "preserved")
  await assert.rejects(response.text(), /NurelCode repetition guard/)
  assert.equal(calls, 1)
  assert.equal(cancelled, true)
  assert.equal(signal.aborted, true)
})

test("tool arguments, normal text, disabled guards, HTTP errors and user cancellation keep their semantics", async () => {
  for (const scenario of [
    { wire: event({ tool_calls: [{ index: 0, function: { name: "write", arguments: looping } }] }) + event({ reasoning_content: looping }), settings: {} },
    { wire: event({ content: "A useful answer with independent verification." }), settings: {} },
    { wire: event({ reasoning_content: looping }), settings: { repetitionGuard: false } },
  ]) {
    const fetcher = generationFetch(async () => new Response(scenario.wire, { headers: { "content-type": "text/event-stream" } }), { "p/m": scenario.settings })
    const response = await fetcher("http://fixture.invalid/v1/chat/completions", { headers: { "x-nurel-generation": "p/m" }, body: '{"stream":true}' })
    assert.equal(await response.text(), scenario.wire)
  }
  const failed = generationFetch(async () => new Response("Rate limited", { status: 429 }), { "p/m": {} })
  assert.equal((await failed("http://fixture.invalid/v1/chat/completions", { headers: { "x-nurel-generation": "p/m" }, body: '{"stream":true}' })).status, 429)
  const user = new AbortController()
  let upstream
  const cancellation = generationFetch(async (_url, init) => { upstream = init.signal; return new Response("", { headers: { "content-type": "text/event-stream" } }) }, { "p/m": {} })
  await cancellation("http://fixture.invalid/v1/chat/completions", { headers: { "x-nurel-generation": "p/m" }, body: '{"stream":true}', signal: user.signal })
  user.abort()
  assert.equal(upstream.aborted, true)
})

test("SSE multiline events and fragmented UTF-8 survive the stream wrapper", async () => {
  const wire = ': heartbeat\r\ndata: {"choices": [\r\ndata: {"delta":{"content":"中文 verified ✓"}}]}\r\n\r\ndata: [DONE]\r\n\r\n'
  const fetcher = generationFetch(async () => {
    const bytes = new TextEncoder().encode(wire)
    let offset = 0
    return new Response(new ReadableStream({ pull(controller) {
      if (offset === bytes.length) { controller.close(); return }
      controller.enqueue(bytes.slice(offset, ++offset))
    } }), { headers: { "content-type": "text/event-stream" } })
  }, { "p/m": {} })
  const response = await fetcher("http://fixture.invalid/v1/chat/completions", { headers: { "x-nurel-generation": "p/m" }, body: '{"stream":true}' })
  assert.equal(await response.text(), wire)
})

test("context discovery still reports 512K while respecting the generation output cap", async () => {
  const registry = structuredClone(example)
  Object.assign(registry.providers.lan.models.glm, { id: "deepseek-v4.1-flash", generation: { maxOutputTokens: 32768 } })
  const rows = await syncContext(registry, "lan", {}, async (url) => new Response(JSON.stringify(new URL(url).pathname === "/slots"
    ? [{ id: 0, n_ctx: 524288 }, { id: 1, n_ctx: 524288 }, { id: 2, n_ctx: 524288 }]
    : { default_generation_settings: { params: { n_predict: -1 } } })))
  assert.equal(rows[0].context, 524288)
  assert.equal(rows[0].output, 32768)
  assert.equal(rows[0].outputSource, "Configured generation cap")
  assert.equal(rows[0].serverOutput, -1)
})

test("CLI generation help and updates are available, validated and atomic", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-generation-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "deepseek-v4.1-flash"
  await saveRegistry(filename, registry)
  const run = async (args) => {
    const child = spawn(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "--registry", filename, ...args])
    const output = []; const errors = []
    child.stdout.on("data", (chunk) => output.push(chunk)); child.stderr.on("data", (chunk) => errors.push(chunk))
    const [code] = await once(child, "close")
    return { code, output: Buffer.concat(output).toString(), errors: Buffer.concat(errors).toString() }
  }
  for (const topic of [[], ["show"], ["set"]]) {
    const help = await run(["generation", ...topic, "-h"])
    assert.equal(help.code, 0, help.errors)
    assert.match(help.output, /Examples:/)
    assert.match(help.output, /--reasoning-retention/)
  }
  const changed = await run(["generation", "set", "main", "--max-output", "32768", "--temperature", "1"])
  assert.equal(changed.code, 0, changed.errors)
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers.lan.models.glm.generation.maxOutputTokens, 32768)
  const budget = await run(["generation", "set", "main", "--role", "reviewer", "--max-output", "98304", "--thinking", "65536"])
  assert.equal(budget.code, 0, budget.errors)
  assert.deepEqual((await loadRegistry(filename)).providers.lan.models.glm.generation.roles, { reviewer: { maxOutputTokens: 98304, thinkingTokens: 65536 } })
  assert.match((await run(["generation", "show", "main"])).output, /"reviewer": \{\s*"maxTokens": 98304/)
  const previous = await readFile(filename, "utf8")
  assert.equal((await run(["generation", "set", "main", "--temperature", "invalid"])).code, 1)
  assert.equal((await run(["generation", "set", "main", "--role", "planner", "--thinking", "1"])).code, 1)
  assert.equal((await run(["effort", "show", "--thinking", "1"])).code, 1)
  assert.equal((await run(["agent", "remove", "code-review", "--max-output", "32768"])).code, 1)
  assert.equal(await readFile(filename, "utf8"), previous)
})

test("guard catches paragraph-length loops and symbol runs without flagging long varied output", () => {
  // 60 words and over 256 characters: beyond both the short window's vocabulary bound and the character period check.
  const paragraph = "Wait, I need to reconsider whether the canvas context is created before the element is attached to the document, because that ordering would explain the blank output from the previous attempt, so let me check the initialization sequence in the render module again and compare it with the resize observer callback that schedules the first frame. "
  const loop = repetitionDetector()
  assert.ok(paragraph.split(" ").length > 50 && paragraph.length > 256)
  assert.ok(Array.from({ length: 40 }, () => paragraph).some((chunk) => loop(chunk)))
  assert.equal(repetitionDetector()("=".repeat(10000)).check, "cycle")
  const digits = repetitionDetector()
  assert.ok(Array.from({ length: 200 }, () => "0".repeat(50)).some((chunk) => digits(chunk)))
  const blank = repetitionDetector()
  assert.ok(Array.from({ length: 250 }, () => "\n".repeat(40)).some((chunk) => blank(chunk)))
  const table = repetitionDetector()
  for (let index = 0; index < 400; index++) assert.equal(table(`| src/file_${index}.js | ${index * 7} ms | ok |\n`), false)
  // Deterministic varied prose drawn from a 200-word vocabulary never trips either window.
  const vocabulary = Array.from({ length: 200 }, (_, index) => `w${index.toString(36)}x`)
  const prose = repetitionDetector()
  let seed = 7
  for (let index = 0; index < 6000; index++) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    assert.equal(prose(`${vocabulary[seed % 200]}${index % 13 ? " " : ". "}`), false)
  }
})

test("guard reads OpenRouter reasoning deltas and passes non-JSON keepalive events through", async () => {
  const reasoning = generationFetch(async () => new Response(event({ reasoning: looping }), { headers: { "content-type": "text/event-stream" } }), { "p/m": {} })
  const stopped = await reasoning("http://fixture.invalid/v1/chat/completions", { headers: { "x-nurel-generation": "p/m" }, body: '{"stream":true}' })
  await assert.rejects(stopped.text(), /NurelCode repetition guard/)
  const wire = `data: ping\n\n${event({ content: "Answer after a keepalive." })}data: [DONE]\n\n`
  const keepalive = generationFetch(async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }), { "p/m": {} })
  const response = await keepalive("http://fixture.invalid/v1/chat/completions", { headers: { "x-nurel-generation": "p/m" }, body: '{"stream":true}' })
  assert.equal(await response.text(), wire)
})

test("a server still loading its model is retried promptly instead of on OpenCode's uncapped backoff", async () => {
  // As fetch hands it on: its body already decoded, its length and encoding headers the wire's.
  const loading = () => new Response(JSON.stringify({ error: { message: "Loading model", type: "unavailable_error", code: 503 } }), { status: 503,
    headers: { "content-type": "application/json; charset=utf-8", server: "llama.cpp", "content-encoding": "gzip", "content-length": "61" } })
  const policies = { "lan/glm": { maxOutputTokens: 1024 } }
  const wrapped = generationFetch(async () => loading(), policies)
  // Both policy-managed chat requests and other provider requests are covered.
  for (const [url, init] of [
    ["http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm" }, body: JSON.stringify({ stream: true, messages: [] }) }],
    ["http://lan/v1/models", {}],
  ]) {
    const response = await wrapped(url, init)
    assert.equal(response.status, 503)
    assert.equal(response.headers.get("retry-after-ms"), "3000")
    assert.equal(response.headers.get("server"), "llama.cpp")
    assert.deepEqual([response.headers.get("content-encoding"), response.headers.get("content-length")], [null, null], "they describe no body it carries")
    assert.deepEqual(await response.json(), { error: { message: "Loading model", type: "unavailable_error", code: 503 } })
  }
  // A server's own retry hint and other statuses are left alone.
  const hinted = await generationFetch(async () => new Response("busy", { status: 503, headers: { "retry-after": "20" } }), policies)("http://lan/v1/models")
  assert.equal(hinted.headers.get("retry-after"), "20")
  assert.equal(hinted.headers.get("retry-after-ms"), null)
  const failed = await generationFetch(async () => new Response("bad", { status: 500 }), policies)("http://lan/v1/models")
  assert.equal(failed.headers.get("retry-after-ms"), null)
})

test("a previously persisted reasoning cutoff stays fixed across growth and restart", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-reasoning-cap-"))
  removeLast(t, workspace)
  // 10K tokens of context; reasoning is estimated at about 3 characters per token.
  const policies = { "lan/glm": { reasoningRetention: "all", context: 10000 } }
  const model = { providerID: "lan", modelID: "glm" }
  const user = (id, text) => ({ info: { id, sessionID: "ses_1", role: "user", model }, parts: [{ type: "text", text }] })
  const assistant = (id, thinking) => ({ info: { id, sessionID: "ses_1", role: "assistant" }, parts: [{ type: "reasoning", text: thinking }, { type: "text", text: `Answer ${id}` }] })
  const small = [user("msg_001", "Goal"), assistant("msg_002", "short thought")]
  const plugin = await generationPlugin({}, { models: policies, providers: [], workspace })
  const transform = async (messages) => {
    const output = { messages: structuredClone(messages) }
    await plugin["experimental.chat.messages.transform"]({}, output)
    return output.messages
  }
  // Within the budget every reasoning block is replayed.
  assert.equal((await transform(small))[1].parts[0].text, "short thought")
  // An older installation already omitted reasoning before this cutoff. Keep
  // that rendering across upgrade instead of reintroducing cached-away text.
  await mkdir(path.join(workspace, ".nurel/reasoning-cutoffs"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel/reasoning-cutoffs/ses_1.json"), JSON.stringify({ cutoff: "msg_020" }))
  const upgraded = await generationPlugin({}, { models: policies, providers: [], workspace })
  const replay = async (messages) => {
    const output = { messages: structuredClone(messages) }
    await upgraded["experimental.chat.messages.transform"]({}, output)
    return output.messages
  }
  const backlog = [user("msg_001", "Goal"), ...Array.from({ length: 8 }, (_, index) => assistant(`msg_01${index}`, "x".repeat(6000))), user("msg_020", "Next"), assistant("msg_021", "current thought")]
  const first = await replay(backlog)
  assert.ok(first.slice(1, 9).every((message) => message.parts.every((part) => part.type !== "reasoning")))
  assert.equal(first[10].parts[0].text, "current thought")
  // Later requests keep that cutoff, so the replayed prefix is byte-identical and stays cached.
  const grown = [...backlog, assistant("msg_022", "y".repeat(30000)), user("msg_030", "More"), assistant("msg_031", "newest thought")]
  const second = await replay(grown)
  assert.deepEqual(second.slice(0, first.length), first)
  assert.equal(second[11].parts[0].text.length, 30000, "reasoning after the cutoff is replayed even past the old size threshold")
  assert.deepEqual(JSON.parse(await readFile(path.join(workspace, ".nurel/reasoning-cutoffs/ses_1.json"), "utf8")), { cutoff: "msg_020" })
  // A restarted harness reads the same cutoff instead of recomputing it.
  const restarted = await generationPlugin({}, { models: policies, providers: [], workspace })
  const output = { messages: structuredClone(grown) }
  await restarted["experimental.chat.messages.transform"]({}, output)
  assert.deepEqual(output.messages, second)
})

// A session on a model whose runtime compacts at 60,000 tokens: earlier turns with long reasoning and
// long results, then the turn in progress, whose last step the runtime counted at `counted` tokens.
function pressured(counted, { thinking = 9000, result = 30000 } = {}) {
  const model = { providerID: "lan", modelID: "glm" }
  const user = (id, text) => ({ info: { id, sessionID: "ses_1", role: "user", model }, parts: [{ type: "text", text }] })
  const step = (id, thought, output, tokens) => ({ info: { id, sessionID: "ses_1", role: "assistant", time: { created: 1, completed: 2 }, finish: "tool-calls", ...tokens ? { tokens } : {} },
    parts: [{ type: "reasoning", text: thought }, { type: "tool", tool: "bash", callID: `call_${id}`, state: { status: "completed", input: { command: "npm test" }, output, time: { start: 1, end: 2 } } }] })
  return [user("msg_001", "Build the hangar"), step("msg_002", "t".repeat(thinking), `${"head ".repeat(1000)}${"o".repeat(result)}${" tail".repeat(300)}`), user("msg_010", "Go on"),
    step("msg_011", "u".repeat(thinking), "short result"), user("msg_020", "Now the camera"), step("msg_021", "current thought", "r".repeat(20000), { input: 2000, output: 900, cache: { read: counted - 2900, write: 0 } })]
}

test("old reasoning and long results are pruned a reply before the runtime would choose to compact, when that brings the request back under", () => {
  const policy = { reasoningRetention: "all", context: 75000, trigger: 60000 }
  assert.equal(pruneCutoff(pressured(30000), policy, undefined), undefined, "far from the trigger nothing moves")
  assert.equal(pruneCutoff(pressured(45000), { ...policy, trigger: undefined }, undefined), undefined, "a model the runtime does not compact by size")
  // Counted at 45,000 with about 6,700 since: this request and two replies like the last would reach 60,000,
  // so it prunes now, while the runtime can still be kept from choosing a summary.
  const near = pressured(45000)
  assert.equal(pruneCutoff(near, policy, undefined), "msg_020")
  const pruned = pruneHistory(near, "msg_020")
  assert.deepEqual(pruned.slice(0, 4).map((message) => message.parts.map((part) => part.type)), [["text"], ["tool"], ["text"], ["tool"]], "earlier replies lose their reasoning")
  const cut = pruned[1].parts[0].state.output
  assert.ok(cut.startsWith("head ".repeat(819)) && cut.endsWith(" tail".repeat(204)), "a long result keeps its first 4,096 and last 1,024 characters")
  assert.match(cut, /\n\n\[… 31380 characters of this earlier result were pruned before compaction …\]\n\n/)
  assert.equal(pruned[3].parts[0].state.output, "short result")
  assert.deepEqual(pruned.slice(4), near.slice(4), "the turn in progress stays whole")
  assert.deepEqual(near[1].parts[0].type, "reasoning", "the stored messages are not changed")
  // A later step of the same turn keeps the cutoff, and the pruned prefix is byte-identical.
  const later = [...near, { info: { id: "msg_022", sessionID: "ses_1", role: "assistant", time: { created: 3, completed: 4 }, tokens: { input: 900, output: 400, cache: { read: 30000, write: 0 } } }, parts: [{ type: "text", text: "Done" }] }]
  assert.equal(pruneCutoff(later, policy, "msg_020"), "msg_020")
  assert.equal(JSON.stringify(pruneHistory(later, "msg_020").slice(0, 6)), JSON.stringify(pruned))
  // Near the trigger with too little to prune back under it, the runtime summarizes as before and the prefix stays.
  assert.equal(pruneCutoff(pressured(52000, { thinking: 10, result: 10 }), policy, undefined), undefined)
  assert.equal(pruneCutoff(pressured(55000), policy, undefined), undefined, "pruning would leave no room for the next replies")
  // A failed reply never reaches the model, so its reasoning saves nothing and does not count.
  const user = (id) => ({ info: { id, sessionID: "ses_1", role: "user", model: { providerID: "lan", modelID: "glm" } }, parts: [{ type: "text", text: "Next" }] })
  const failed = [user("msg_101"), { info: { id: "msg_102", sessionID: "ses_1", role: "assistant", time: { created: 1, completed: 2 }, finish: "stop", error: { name: "APIError", data: { message: "provider failed" } } },
    parts: [{ type: "reasoning", text: "r".repeat(30000) }, { type: "text", text: "failed request" }] }, user("msg_103"),
  { info: { id: "msg_104", sessionID: "ses_1", role: "assistant", time: { created: 3, completed: 4 }, finish: "stop", tokens: { input: 59000, output: 0, cache: { read: 0, write: 0 } } }, parts: [{ type: "text", text: "visible answer" }] }, user("msg_105")]
  assert.equal(pruneCutoff(failed, policy, undefined), undefined)
})

test("a summary's head never moves the prune cutoff, whether the runtime announced it or its newest reply is already counted at the trigger", () => {
  const policy = { reasoningRetention: "all", context: 75000, trigger: 60000 }
  // The runtime chose to compact from the newest reply's stored count (61,000) and hands the transform
  // the history without the compaction marker, ending in that reply.
  const head = pressured(61000)
  assert.equal(pruneCutoff(head, policy, undefined), undefined)
  assert.equal(pruneCutoff(head, policy, "msg_010"), "msg_010", "an earlier cutoff stays where the requests before the summary had it")
  assert.equal(pruneCutoff(pressured(45000), policy, undefined, { summary: true }), undefined, "an announced summary below the trigger (a /compact, an overflow) too")
  const marker = { info: { id: "msg_030", sessionID: "ses_1", role: "user" }, parts: [{ type: "compaction", auto: true }] }
  assert.equal(pruneCutoff([...pressured(45000), marker], policy, undefined), undefined)
  // The first request after a summary, which the server reads anew, prunes what the runtime kept verbatim.
  const summary = { info: { id: "msg_031", sessionID: "ses_1", role: "assistant", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true, finish: "stop", time: { created: 5, completed: 6 },
    tokens: { input: 8000, output: 1900, cache: { read: 54000, write: 0 } } }, parts: [{ type: "reasoning", text: "summary thinking" }, { type: "text", text: "The summary" }] }
  const resumed = [...pressured(45000), marker, summary, { info: { id: "msg_032", sessionID: "ses_1", role: "user", model: { providerID: "lan", modelID: "glm" } }, parts: [{ type: "text", text: transcript.continueText, synthetic: true }] }]
  assert.equal(pruneCutoff(resumed, policy, undefined), "msg_032")
  assert.deepEqual(pruneHistory(resumed, "msg_032")[7].parts.map((part) => part.type), ["reasoning", "text"], "a summary keeps what it is")
})

test("a prune cutoff is saved before its request leaves, so later requests, a summary's head and a restart repeat the same bytes", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-prune-"))
  removeLast(t, workspace)
  const policies = { "lan/glm": { reasoningRetention: "all", context: 75000, trigger: 60000 } }
  const transform = async (plugin, messages) => {
    const output = { messages: structuredClone(messages) }
    await plugin["experimental.chat.messages.transform"]({}, output)
    return output.messages
  }
  const announce = (plugin) => plugin["experimental.session.compacting"]({ sessionID: "ses_1" }, { context: [], prompt: undefined })
  // A summary the runtime announced is never pruned further, even where a normal request would be.
  const fresh = await generationPlugin({}, { models: policies, providers: [], workspace })
  await announce(fresh)
  assert.deepEqual(await transform(fresh, pressured(45000)), pressured(45000))
  await assert.rejects(readFile(path.join(workspace, ".nurel/prune-cutoffs/ses_1.json")), { code: "ENOENT" })
  assert.deepEqual(await transform(fresh, pressured(30000)), pressured(30000), "far from the trigger every byte is replayed")
  const first = await transform(fresh, pressured(45000))
  assert.deepEqual(first, pruneHistory(pressured(45000), "msg_020"), "the announcement covered one transform only")
  assert.deepEqual(JSON.parse(await readFile(path.join(workspace, ".nurel/prune-cutoffs/ses_1.json"), "utf8")), { cutoff: "msg_020" })
  // A summary chosen later reads the same pruned prefix the requests before it sent.
  await announce(fresh)
  const head = [...pressured(45000), { info: { id: "msg_022", sessionID: "ses_1", role: "assistant", time: { created: 3, completed: 4 }, tokens: { input: 900, output: 400, cache: { read: 60000, write: 0 } } }, parts: [{ type: "text", text: "Done" }] }]
  assert.equal(JSON.stringify((await transform(fresh, head)).slice(0, first.length)), JSON.stringify(first))
  // After the pruned request the runtime counts far fewer tokens; the cutoff stays where it was, after a restart too.
  const grown = [...pressured(45000), { info: { id: "msg_022", sessionID: "ses_1", role: "assistant", time: { created: 3, completed: 4 }, tokens: { input: 900, output: 400, cache: { read: 30000, write: 0 } } }, parts: [{ type: "text", text: "Done" }] }]
  const restarted = await generationPlugin({}, { models: policies, providers: [], workspace })
  assert.equal(JSON.stringify((await transform(restarted, grown)).slice(0, first.length)), JSON.stringify(first), "a restarted harness repeats the pruned prefix exactly")
  assert.deepEqual(JSON.parse(await readFile(path.join(workspace, ".nurel/prune-cutoffs/ses_1.json"), "utf8")), { cutoff: "msg_020" })
})

// The cache-reuse form needs a frame's proof of the cached conversation (summary-frames.test.js); without
// one a summary is the runtime's own request, and never borrows another request's prompt or tools.
test("a summary without a proven cached conversation goes as the runtime built it, with no other request's system prompt or tools", async () => {
  const sent = []
  const wrapped = generationFetch(async (url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, { "lan/glm": { context: 524288 } })
  const history = [{ role: "user", content: "Fix the login query" }, { role: "assistant", content: "Reading auth.js", reasoning_content: "Plan" }, { role: "tool", tool_call_id: "1", content: "auth.js contents" }]
  const send = (agent, body, session = "ses_a") => wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-session-affinity": session, "x-nurel-agent": agent }, body: JSON.stringify(body) })
  await send("nurel", { model: "glm", id_slot: 0, cache_prompt: true, stream: false, messages: [{ role: "system", content: "You are nurel, the coordinator. Use tools." }, ...history],
    tools: [{ type: "function", function: { name: "read", parameters: {} } }], tool_choice: "auto", chat_template_kwargs: { reasoning_effort: "max" }, reasoning_effort: "max" })
  const summary = { model: "glm", id_slot: 0, cache_prompt: true, stream: false, messages: [{ role: "system", content: "You are a helpful AI assistant tasked with summarizing conversations." }, ...history,
    { role: "user", content: "Provide a detailed prompt for continuing our conversation above." }] }
  for (const session of ["ses_a", "ses_b", ""]) {
    await send("compaction", summary, session)
    assert.deepEqual(sent.at(-1), { ...summary, max_tokens: 32768 })
  }
  assert.equal(sent.some((body) => JSON.stringify(body).includes("x-nurel-agent")), false, "the agent header never reaches the server")
})

test("a step-limit notice OpenCode appends as an assistant prefill is sent as a user message the model answers", async () => {
  const sent = []
  const transport = async (url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ choices: [] }) }
  const wrapped = generationFetch(transport, { "lan/glm": {} })
  const tools = [{ type: "function", function: { name: "read", parameters: {} } }]
  const history = [{ role: "system", content: "You review code." }, { role: "user", content: "Review auth.js" },
    { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: "{}" } }] }, { role: "tool", tool_call_id: "1", content: "auth.js contents" }]
  // OpenCode 1.4.3 appends this on an agent's last step; llama.cpp would continue it as a prefill and echo it back.
  const notice = STEP_LIMIT_NOTICE
  const send = (messages) => wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm" }, body: JSON.stringify({ model: "glm", stream: false, messages, tools }) })
  await send([...history, { role: "assistant", content: notice }])
  assert.deepEqual(sent[0].messages, [...history, { role: "user", content: notice }], "everything before the notice is an unchanged, cached prefix")
  assert.deepEqual(sent[0].tools, tools)
  await send([...history, { role: "assistant", content: [{ type: "text", text: notice }] }])
  assert.equal(sent[1].messages.at(-1).role, "user")
  // An ordinary trailing assistant message keeps its role, even one that opens with the notice's first words.
  await send([...history, { role: "assistant", content: "Partial answer" }])
  await send([...history, { role: "assistant", content: "CRITICAL - MAXIMUM STEPS REACHED: the fixture logs this line." }])
  await send([...history, { role: "assistant", content: `${notice}\nVerdict: one bug.` }])
  assert.deepEqual(sent.slice(2).map((body) => body.messages.at(-1).role), ["assistant", "assistant", "assistant"])
})

function summaryStream() {
  return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Summary" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
}

// The runtime ends its summary instruction with a section template of its own, and with merge rules
// when an earlier summary exists. A summary request asks for NurelCode's fixed-section checkpoint in
// their place; the history and the earlier summary before them go as the runtime wrote them.
test("a summary asks for a fixed-section checkpoint that merges an earlier one, and its reply keeps the anchors", async () => {
  const sent = []
  const wrapped = generationFetch(async (url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, { "lan/glm": { context: 524288 } })
  const history = "Here is the conversation so far:\n\n<conversation>\n[User]: Fix the login query in src/auth/login.js\n</conversation>\n\n"
  const fresh = `${history}Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n\n`
  const prior = `${history}Here is the summary of the conversation before the <conversation> above:\n\n<prior-summary>\nEarlier checkpoint.\n</prior-summary>\n\n`
  const summarize = async (content) => {
    const response = await wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": "compaction" },
      body: JSON.stringify({ model: "glm", stream: true, messages: [{ role: "system", content: "Summarize" }, { role: "user", content }] }) })
    return { reply: await response.text(), instruction: sent.at(-1).messages.at(-1).content }
  }
  const sections = ["Primary request and intent", "Key technical concepts", "Files and code", "Errors and fixes", "Done and verified (command → result)", "Not verified / skipped", "Pending jobs", "Current work", "Next step", "Critical context"]
  const first = await summarize(`${fresh}${transcript.summaryTemplate}`)
  assert.ok(first.instruction.startsWith(fresh), "the history goes as the runtime wrote it")
  assert.ok(!first.instruction.includes(transcript.summaryTemplate), "the runtime's own template is replaced")
  assert.deepEqual([...first.instruction.matchAll(/^## (.+)$/gm)].map((match) => match[1]), sections)
  assert.match(first.instruction, /Never call a tool/)
  assert.match(first.instruction, /Keep exact file paths, commands, error messages/)
  assert.match(first.reply, /\[NurelCode anchors: [\s\S]*src\/auth\/login\.js/, "the anchor block still follows the model's summary")
  const merged = await summarize(`${prior}${transcript.summaryMerge}\n\n${transcript.summaryTemplate}`)
  assert.ok(merged.instruction.startsWith(prior), "the earlier summary goes as the runtime wrote it")
  assert.ok(!merged.instruction.includes(transcript.summaryMerge))
  assert.match(merged.instruction, /Merge the two into one checkpoint under the sections below rather than copying the prior one/)
  // Finished work lands where the next turn can tell what a check showed from what was only claimed.
  assert.match(merged.instruction, /into Done and verified when a command or check showed it working, otherwise into Not verified \/ skipped/)
  assert.deepEqual([...merged.instruction.matchAll(/^## (.+)$/gm)].map((match) => match[1]), sections)
  // An instruction that carries the session's images keeps them beside the checkpoint.
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }
  await wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": "compaction" },
    body: JSON.stringify({ model: "glm", stream: true, messages: [{ role: "user", content: [{ type: "text", text: `${fresh}${transcript.summaryTemplate}` }, image] }] }) }).then((response) => response.text())
  assert.deepEqual(sent.at(-1).messages.at(-1).content, [{ type: "text", text: first.instruction }, image])
  // Any other instruction (a custom compaction prompt) goes unchanged.
  assert.equal((await summarize(`${history}Summarize for the release notes.`)).instruction, `${history}Summarize for the release notes.`)
})

// The plain summary is the runtime's serialized history (each tool result already cut to 2,000 characters),
// fitted by the shrink ladder: as it is, then without images, then without its oldest entries.
const envelope = (entries) => `Here is the conversation so far:\n\n<conversation>\n${entries.join("\n\n")}\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.`

test("a plain summary that fits goes unchanged, and one its newest user message alone overfills is refused before it is sent, with one step", async () => {
  const sent = []
  // 30K context: the reply keeps the larger of 20% and 16K tokens, capped at half the context, so 15K tokens of input.
  const wrapped = generationFetch(async (url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, { "lan/glm": { context: 30000 } })
  const send = (content) => wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": "compaction", "x-session-affinity": "ses_a" },
    body: JSON.stringify({ model: "glm", messages: [{ role: "user", content }] }) })
  const fitting = envelope(["[User]: Step 0", `[Tool result]: ${"o".repeat(2000)}`, "[User]: Step 1"])
  await (await send(fitting)).text()
  assert.deepEqual(sent[0].messages, [{ role: "user", content: fitting }])
  const refused = await send(envelope(["[User]: Step 0", `[User]: ${"u".repeat(60000)}`]))
  assert.equal(sent.length, 1)
  assert.equal(refused.status, 400)
  const message = (await refused.json()).error.message
  assert.match(message, /summary request does not fit the context even with only the summary instruction and your newest message left in it; history was preserved\. Start a new session/)
  assert.doesNotMatch(message, /\/undo/, "a refusal names one step, never repeated undoing")
  // Normal requests are never shrunk.
  const history = Array.from({ length: 10 }, (_, index) => ({ role: "tool", tool_call_id: `call_${index}`, content: "o".repeat(6000) }))
  await wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm" }, body: JSON.stringify({ model: "glm", messages: [{ role: "system", content: "S" }, ...history] }) })
  assert.deepEqual(sent.at(-1).messages, [{ role: "system", content: "S" }, ...history])
})

test("a plain summary that overfills goes without its images, then without its oldest entries, and the anchors keep what was cut", async () => {
  const sent = []
  const wrapped = generationFetch(async (url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, { "lan/flashnext": { context: 30000 } })
  // A PNG header naming a 1280 x 800 screenshot: about 7,000 tokens for a vision model.
  const png = Buffer.alloc(32)
  png.writeUInt32BE(0x89504e47, 0)
  png.writeUInt32BE(1280, 16)
  png.writeUInt32BE(800, 20)
  const screenshot = { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }
  const entries = ["[User]: Fix the failing pool tests in src/db/pool.js", "[Assistant tool call]: bash({\"command\":\"npm test\"})",
    `[Tool result]: Error: connection refused at src/db/pool.js:42\n${"o".repeat(1950)}\n[truncated]`,
    ...Array.from({ length: 30 }, (_, index) => [`[Assistant tool call]: bash({"command":"npm test -- step ${index}"})`, `[Tool result]: ${"t".repeat(2000)}\n[truncated]`]).flat(),
    "[User]: Now rerun the integration suite and fix what fails.", "[Assistant]: Rerunning it now."]
  const response = await wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/flashnext", "x-nurel-agent": "compaction", "x-session-affinity": "ses_flash" },
    body: JSON.stringify({ model: "flashnext", stream: true, messages: [{ role: "user", content: [{ type: "text", text: envelope(entries) }, screenshot, screenshot] }] }) })
  assert.equal(response.status, 200, "the summary is sent instead of refused")
  const reply = await response.text()
  assert.equal(sent.length, 1)
  const content = sent[0].messages[0].content
  assert.ok(JSON.stringify(sent[0].messages).length / 3 <= 15000, "it fits beside the summary's room")
  assert.deepEqual(content.slice(1).map((part) => part.text), new Array(2).fill("[image omitted to fit the summary request]"))
  assert.match(content[0].text, /<conversation>\n\[NurelCode: \d+ earlier entries of this conversation were left out to fit the context\.\]\n/)
  assert.match(content[0].text, /\[User\]: Now rerun the integration suite and fix what fails\.\n\n\[Assistant\]: Rerunning it now\.\n<\/conversation>/, "the newest user entry stays")
  assert.doesNotMatch(content[0].text, /connection refused/)
  assert.match(reply, /\[NurelCode anchors: [\s\S]*Error: connection refused at src\/db\/pool\.js:42/, "an error line only a left-out entry held stays in the summary")
})

test("a custom-prompt summary that overfills leaves out its oldest entries as the default envelope does, and a refusal names only what is true", async () => {
  const history = `[User]: Keep the verified finding in src/first.js\n\n[Assistant]: ${"a".repeat(110000)}\n\n[User]: Please finish the release notes.`
  const directive = "Preserve exact findings, open questions and the next action."
  const summarize = async (content, session) => {
    const sent = []
    const wrapped = generationFetch(async (url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, { "lan/fixture": { context: 30000 } })
    const response = await wrapped("http://fixture.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "compaction", "x-session-affinity": session },
      body: JSON.stringify({ model: "fixture", stream: true, messages: [{ role: "user", content }] }) })
    return { response, sent }
  }
  for (const content of [`Here is the conversation so far:\n\n<conversation>\n${history}\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.`,
    `${directive}\n\nThe following is the conversation history:\n\n${history}`]) {
    const custom = content.startsWith(directive)
    const result = await summarize(content, custom ? "ses_custom" : "ses_default")
    assert.equal(result.response.status, 200, custom ? "custom envelope" : "default envelope")
    await result.response.text()
    assert.equal(result.sent.length, 1)
    const text = result.sent[0].messages.at(-1).content
    assert.ok(JSON.stringify(result.sent[0].messages).length / 3 <= 15000)
    assert.ok(!text.includes("a".repeat(1000)), "the large older entry goes")
    assert.match(text, /\[NurelCode: 2 earlier entries of this conversation were left out to fit the context\.\]\n\[User\]: Please finish the release notes\./, "oldest first, the newest user entry stays")
    assert.ok(text.endsWith(custom ? "[User]: Please finish the release notes." : "[User]: Please finish the release notes.\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work."))
    if (custom) assert.ok(text.startsWith(`${directive}\n\nThe following is the conversation history:\n\n`))
  }
  // An envelope NurelCode cannot read is refused without claiming that only the instruction and the newest message are left.
  const unknown = await summarize(`${directive}\n\nTranscript follows.\n\n${history}`, "ses_unknown")
  assert.equal(unknown.response.status, 400)
  assert.equal(unknown.sent.length, 0)
  const message = (await unknown.response.json()).error.message
  assert.doesNotMatch(message, /only the summary instruction and your newest message/)
  assert.match(message, /does not fit the context, and part of it is in a form NurelCode cannot shorten; history was preserved\. Start a new session\./)
})

test("a serialized summary that overfills leaves out its oldest entries, reasoning first, and keeps the newest user entry", async () => {
  const sent = []
  const wrapped = generationFetch(async (url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, { "lan/glm": { context: 30000 } })
  const entries = [...Array.from({ length: 20 }, (_, index) => [`[User]: Step ${index}`, `[Assistant reasoning]: ${"r".repeat(2000)}`, `[Assistant]: ${"a".repeat(2000)}`]).flat(), "[User]: Please finish the release notes"]
  const instruction = `Here is the conversation so far:\n\n<conversation>\n${entries.join("\n\n")}\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.`
  const response = await wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": "compaction", "x-session-affinity": "ses_serial" },
    body: JSON.stringify({ model: "glm", stream: true, messages: [{ role: "user", content: instruction }] }) })
  assert.equal(response.status, 200)
  await response.text()
  const text = sent[0].messages.at(-1).content
  assert.ok(JSON.stringify(sent[0].messages).length / 3 <= 15000)
  assert.match(text, /<conversation>\n\[NurelCode: \d+ earlier entries of this conversation were left out to fit the context\.\]\n/)
  assert.match(text, /\[User\]: Please finish the release notes\n<\/conversation>\n\nCreate a new anchored summary/)
  const reasoning = text.match(/\[Assistant reasoning\]: /g)?.length ?? 0
  assert.ok(reasoning < 20, `${reasoning} reasoning entries left`)
  assert.equal(text.match(/\[Assistant\]: /g).length, 20, "reasoning goes before any other entry")
  assert.ok(Array.from({ length: 20 }, (_, index) => `[User]: Step ${index}\n`).every((entry) => text.includes(entry)))
  if (reasoning) assert.ok(text.includes(`[User]: Step 19\n\n[Assistant reasoning]: `), "the newest reasoning is the last to go")
})

test("reasoning bounds and summary shrinking use a context only once it is verified at launch", () => {
  const registry = JSON.parse(JSON.stringify(example))
  Object.assign(registry.providers.lan.models.glm, { id: "deepseek", context: 32768 })
  const policy = (discovered) => buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, discovered).plugin
    .find(([url]) => url.endsWith("generation-plugin.js"))[1].models["lan/glm"]
  // A llama.cpp model's stored context is a placeholder until its slots are read.
  assert.equal(policy(new Set()).context, undefined)
  registry.providers.lan.models.glm.context = 524288
  assert.equal(policy(new Set(["lan/glm"])).context, 524288)
  registry.providers.lan.models.glm.contextMode = "manual"
  assert.equal(policy(new Set()).context, 524288, "a manual context is already verified")
})

test("the reasoning cutoff follows message order, not message ids, which imported sessions need not keep ascending", () => {
  const policy = { reasoningRetention: "all", context: 10000 }
  const messages = [
    { info: { id: "msg_900", role: "user" }, parts: [{ type: "text", text: "Goal" }] },
    { info: { id: "msg_999", role: "assistant" }, parts: [{ type: "reasoning", text: "x".repeat(30000) }] },
    { info: { id: "msg_500", role: "user" }, parts: [{ type: "text", text: "Next" }] },
    { info: { id: "msg_001", role: "assistant" }, parts: [{ type: "reasoning", text: "current" }] },
  ]
  assert.deepEqual(boundReasoning(messages, policy, undefined).messages, messages, "size alone never creates a new cutoff")
  const first = boundReasoning(messages, policy, "msg_500")
  assert.equal(first.cutoff, "msg_500")
  assert.deepEqual(first.messages[1].parts, [])
  assert.equal(first.messages[3].parts[0].text, "current", "this turn's reasoning is kept although its id sorts first")
  assert.deepEqual(boundReasoning(messages, policy, "msg_500").messages, first.messages)
  // A cutoff message no longer in view (for example after compaction) strips nothing.
  assert.equal(boundReasoning(messages.slice(2), policy, "msg_gone").messages[1].parts[0].text, "current")
})

test("an automatic summary at 80% of a 512K slot is sized by the session's measured tokens and sent unshrunk", async () => {
  const sent = []
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    sent.push(body)
    if (new Headers(init.headers).get("x-nurel-agent") === "compaction" || !body.stream) return summaryStream()
    // The server reports about 4 characters per token for this conversation.
    const tokens = Math.round(init.body.length / 4)
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], timings: { prompt_n: 1000, cache_n: tokens - 1000, predicted_n: 1 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  const wrapped = generationFetch(transport, { "lan/glm": { context: 524288 } }, { onTiming: () => {} })
  const system = [{ role: "system", content: "You coordinate this workspace." }]
  const tools = [{ type: "function", function: { name: "read", parameters: {} } }]
  // About 1.7M characters: 567K tokens at the 3-characters guess, 425K at the measured 4,
  // just past the 419,430-token automatic trigger.
  const history = Array.from({ length: 40 }, (_, index) => [
    { role: "user", content: `Step ${index}` },
    { role: "assistant", content: "", reasoning_content: "r".repeat(40000), tool_calls: [{ id: `c${index}`, type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: `c${index}`, content: "o".repeat(2000) },
  ]).flat()
  // The runtime's own summary of it: the same conversation serialized, about as long.
  const summarize = [{ role: "user", content: envelope(Array.from({ length: 40 }, (_, index) => [`[User]: Step ${index}`, `[Assistant reasoning]: ${"r".repeat(40000)}`,
    "[Assistant tool call]: read({})", `[Tool result]: ${"o".repeat(2000)}`]).flat()) }]
  const send = async (agent, messages, session, extra = {}) => {
    const response = await wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": agent, "x-session-affinity": session },
      body: JSON.stringify({ model: "glm", id_slot: 0, stream: true, messages, ...extra }) })
    await response.text()
  }
  await send("nurel", [...system, ...history], "ses_measured", { tools })
  await send("compaction", summarize, "ses_measured")
  assert.deepEqual(sent.at(-1).messages, summarize, "the measured ratio fits it as it is")
  // Without a measurement the 3-characters guess still shrinks it, rather than risk an overfull read.
  await send("nurel", [...system, ...history], "ses_unmeasured", { tools, stream: false })
  await send("compaction", summarize, "ses_unmeasured")
  assert.match(sent.at(-1).messages[0].content, /<conversation>\n\[NurelCode: \d+ earlier entries of this conversation were left out to fit the context\.\]\n/)
})
