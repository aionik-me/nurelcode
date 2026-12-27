import { test } from "node:test"
import assert from "node:assert/strict"
import { doctor, probeDialect } from "../src/endpoints.js"
import { dialectCurrent, recordDialect } from "../src/output-budget.js"
import { generationReport } from "../src/generation.js"
import { applyModelChanges } from "../src/model-sync.js"
import { validateRegistry } from "../src/registry.js"
import { newRegistry } from "../src/endpoint-setup.js"

const PROMPT = "Reply with the single word: ready"
const sse = (events) => new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
const thinking = (finish = "length") => sse([{ choices: [{ index: 0, delta: { reasoning_content: "The user wants me to reply with ready. Let me think about" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: finish }] }])
const answer = (text) => sse([{ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] }])

// A stand-in self-hosted server. server: how /v1/models names it; off(body): whether that request's
// fields turn the model's thinking off; refuse(body): whether the server rejects them.
function standIn({ server = "llamacpp", off = () => false, refuse = () => false, thinks = true, inline = false, fail = () => false } = {}) {
  const chats = []
  const transport = async (url, init = {}) => {
    const target = new URL(url)
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "Qwen3.6-35B-A3B", owned_by: server }] })
    if (target.pathname === "/props") return Response.json({ default_generation_settings: { n_ctx: 131072 }, chat_template: thinks ? "{% if enable_thinking %}<think>{% endif %}" : "plain" })
    if (target.pathname === "/slots") return Response.json([{ id: 0, n_ctx: 131072 }, { id: 1, n_ctx: 131072 }, { id: 2, n_ctx: 131072 }])
    if (target.pathname !== "/v1/chat/completions") return new Response("", { status: 404 })
    const body = JSON.parse(init.body)
    chats.push(body)
    const prompt = body.messages[0].content
    // Main's model calls tools, so the model probe asks for one call and then for the marker it returned.
    if (prompt.startsWith("Call workflow_echo with value exactly ")) {
      const marker = prompt.match(/nurel-[a-f0-9-]+/)[0]
      return body.messages.length > 1 ? answer(marker)
        : sse([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "workflow_echo", arguments: JSON.stringify({ value: marker }) } }] }, finish_reason: "tool_calls" }] }])
    }
    if (prompt.startsWith("Reply with this exact marker: ")) {
      const marker = prompt.slice("Reply with this exact marker: ".length)
      if (inline) return answer(`<think>\nEcho it.\n</think>\n\n${marker}`)
      return thinks ? sse([{ choices: [{ index: 0, delta: { reasoning_content: "Echo it." } }] }, { choices: [{ index: 0, delta: { content: marker }, finish_reason: "stop" }] }]) : answer(marker)
    }
    if (fail(body)) return new Response("busy", { status: 500 })
    if (refuse(body)) return Response.json({ error: { message: "unknown field" } }, { status: 400 })
    return thinks && !off(body) ? thinking() : answer("ready")
  }
  return { transport, chats, dialect: () => chats.filter((body) => body.messages[0].content === PROMPT) }
}

async function registryOn(provider, model = {}) {
  return validateRegistry({ ...(await newRegistry()), main: "lan/qwen", providers: { lan: { baseURL: "http://192.168.1.20:8080/v1", kind: "openai-compatible", ...provider,
    models: { qwen: { id: "Qwen3.6-35B-A3B", context: 131072, outputMode: "server", tools: true, ...model } } } } })
}

test("a probed launch finds which control turns a self-hosted model's thinking off, once per model and server, with tiny requests", async () => {
  const server = standIn({ off: (body) => body.chat_template_kwargs?.enable_thinking === false })
  const registry = await registryOn({ contextSource: "llama.cpp" }, { body: { chat_template_kwargs: { preserve_thinking: true } } })
  const [result] = await doctor(registry, true, {}, server.transport)
  assert.equal(result.ok, true)
  assert.deepEqual(result.dialect, { thinks: true, control: "chat_template_kwargs.enable_thinking", tried: { "chat_template_kwargs.enable_thinking": "off" },
    observed: { baseURL: "http://192.168.1.20:8080/v1", id: "Qwen3.6-35B-A3B" } })
  // doctor's own probe reply, sent as NurelCode sends the model's requests, is the baseline; then one
  // short prompt at 32 tokens per control tried, the model's own body kept.
  assert.deepEqual(server.dialect().map((body) => [body.max_tokens, body.chat_template_kwargs]), [[32, { preserve_thinking: true, enable_thinking: false }]])
  // Recorded on the model, the way reasoningDetected is; generation show names it.
  const recorded = recordDialect(registry, [result])
  assert.deepEqual(recorded.providers.lan.models.qwen.thinkingDialect, result.dialect)
  assert.equal(generationReport(recorded).thinkingDialect, "chat_template_kwargs.enable_thinking turns its thinking off (probed: chat_template_kwargs.enable_thinking off)")
  // Probed once: the next probed launch asks nothing more.
  const again = standIn({ off: () => true })
  const [second] = await doctor(recorded, true, {}, again.transport)
  assert.deepEqual([second.ok, second.dialect, again.dialect().length], [true, undefined, 0])
  // Another model on that alias, or the alias on another server, is probed again.
  const moved = applyModelChanges(recorded, [{ provider: "lan", alias: "qwen", from: "Qwen3.6-35B-A3B", to: "Qwen3.6-72B", name: "Qwen3.6-72B", references: [] }])
  assert.equal(moved.providers.lan.models.qwen.thinkingDialect, undefined)
  const elsewhere = structuredClone(recorded)
  elsewhere.providers.lan.baseURL = "http://192.168.1.21:8080/v1"
  assert.equal(dialectCurrent(elsewhere.providers.lan, elsewhere.providers.lan.models.qwen), false)
  assert.match(generationReport(validateRegistry(elsewhere)).thinkingDialect, /^unverified: a probed launch on this server finds it/)
})

test("each server's controls are tried in turn; what they did is kept, and unverified is said rather than guessed", async () => {
  // Ollama: reasoning_effort none is its off.
  const ollama = standIn({ off: (body) => body.reasoning_effort === "none" })
  assert.deepEqual(await probeDialect({ kind: "ollama", baseURL: "http://127.0.0.1:11434/v1", models: {} }, { id: "qwen3.6:35b" }, "ollama", true, {}, ollama.transport),
    { thinks: true, control: "reasoning_effort", tried: { reasoning_effort: "off" } })
  // A server whose model thinks whatever it is told, and that refuses one field: every control tried, none works.
  const stubborn = standIn({ server: "vllm", refuse: (body) => body.thinking_budget !== undefined })
  const lan = { kind: "openai-compatible", baseURL: "http://192.168.1.20:8000/v1", models: {} }
  const found = await probeDialect(lan, { id: "Qwen3.6-35B-A3B" }, "other", true, {}, stubborn.transport)
  assert.deepEqual(found, { thinks: true, tried: { "chat_template_kwargs.enable_thinking": "ignored", "chat_template_kwargs.thinking": "ignored", reasoning_effort: "ignored",
    thinking_token_budget: "ignored", thinking_budget: "refused" } })
  const registry = await registryOn({}, { thinkingDialect: { ...found, observed: { baseURL: "http://192.168.1.20:8080/v1", id: "Qwen3.6-35B-A3B" } } })
  assert.match(generationReport(registry).thinkingDialect, /^none of the controls the probe tried turns its thinking off \(chat_template_kwargs\.enable_thinking ignored, .*thinking_budget refused\)$/)
  // SGLang's budget field, after its template switches did nothing.
  const sglang = standIn({ server: "sglang", off: (body) => body.custom_params?.thinking_budget === 0 })
  assert.equal((await probeDialect(lan, { id: "m" }, "sglang", true, {}, sglang.transport)).control, "custom_params.thinking_budget")
  // A <think> block a server leaves in the text is thinking: in doctor's probe reply (the baseline) and in a control's reply.
  const inline = standIn({ inline: true, off: (body) => body.chat_template_kwargs?.thinking === false })
  const text = async (url, init) => init?.body && JSON.parse(init.body).chat_template_kwargs?.enable_thinking === false ? answer("<think>\nLet me see") : inline.transport(url, init)
  const [shown] = await doctor(await registryOn({ contextSource: "llama.cpp" }), true, {}, text)
  assert.deepEqual([shown.reasoned, shown.dialect.control, shown.dialect.tried], [true, "chat_template_kwargs.thinking", { "chat_template_kwargs.enable_thinking": "ignored", "chat_template_kwargs.thinking": "off" }])
  // A model whose probe reply showed no thinking has nothing to turn off, and costs no request more.
  const plain = standIn({ thinks: false })
  const [quiet] = await doctor(await registryOn({ contextSource: "llama.cpp" }), true, {}, plain.transport)
  assert.deepEqual([quiet.dialect.thinks, quiet.dialect.tried, plain.dialect().length], [false, {}, 0])
  assert.equal(generationReport(await registryOn({}, { thinkingDialect: { thinks: false, tried: {}, observed: { baseURL: "http://192.168.1.20:8080/v1", id: "Qwen3.6-35B-A3B" } } })).thinkingDialect,
    "it showed no thinking as NurelCode asks it (probed)")
  // Nothing probed yet, a hosted API, a gateway: unverified, with why.
  assert.match(generationReport(await registryOn({})).thinkingDialect, /^unverified: a probed launch on this server finds it \(nurelcode --probe, or a scripted run on an unpinned registry\)$/)
  assert.match(generationReport(await registryOn({ baseURL: "https://api.example.com/v1" })).thinkingDialect, /^unverified: a hosted API is not probed$/)
})

test("the dialect probe keeps the probe rules: none without a probe, none to hosted servers, main's slot untouched, and a failure fails nothing", async () => {
  // Background checks and pinned launches (no probe): no inference at all.
  const quiet = standIn()
  await doctor(await registryOn({ contextSource: "llama.cpp" }), false, {}, quiet.transport)
  assert.equal(quiet.chats.length, 0)
  // A hosted API is never probed for its dialect, even with --probe.
  const hosted = standIn({ server: "vllm" })
  const [cloud] = await doctor(await registryOn({ baseURL: "https://api.example.com/v1" }), true, {}, hosted.transport)
  assert.deepEqual([cloud.ok, cloud.dialect, hosted.dialect().length], [true, undefined, 0])
  // Main pinned to slot 0: the dialect probe goes to another slot, as doctor's probe does, so main's cached prefix survives.
  const pinned = standIn({ off: (body) => body.chat_template_kwargs?.enable_thinking === false })
  const slotted = await registryOn({ contextSource: "llama.cpp", parallelSlots: 3 }, { slot: 0 })
  const [main] = await doctor(slotted, true, {}, pinned.transport)
  assert.equal(main.dialect.control, "chat_template_kwargs.enable_thinking")
  assert.ok(pinned.dialect().length && pinned.dialect().every((body) => body.id_slot !== undefined && body.id_slot !== 0), JSON.stringify(pinned.dialect().map((body) => body.id_slot)))
  // A server failing mid-probe: the model's check passes, and its dialect stays unverified.
  const failing = standIn({ fail: (body) => body.chat_template_kwargs?.enable_thinking === false })
  const [busy] = await doctor(await registryOn({ contextSource: "llama.cpp" }), true, {}, failing.transport)
  assert.deepEqual([busy.ok, busy.dialect], [true, undefined])
  // A model the registry says does not think is not asked.
  const off = standIn()
  await doctor(await registryOn({ contextSource: "llama.cpp" }, { reasoning: false }), true, {}, off.transport)
  assert.equal(off.dialect().length, 0)
})

test("a recorded dialect is validated and lands only on the model and server it was found on", async () => {
  const registry = await registryOn({})
  const observed = { baseURL: "http://192.168.1.20:8080/v1", id: "Qwen3.6-35B-A3B" }
  for (const thinkingDialect of [{ thinks: true, control: "reasoning_effort", tried: { reasoning_effort: "ignored" }, observed },
    { thinks: true, tried: { enable_thinking: "off" }, observed }, { thinks: true, tried: { reasoning_effort: "off" }, observed },
    { thinks: "yes", tried: {}, observed }, { thinks: true, tried: {} }, { thinks: false, tried: {}, observed, extra: 1 }]) {
    const candidate = structuredClone(registry)
    candidate.providers.lan.models.qwen.thinkingDialect = thinkingDialect
    assert.throws(() => validateRegistry(candidate), /thinkingDialect must record what a probe found/, JSON.stringify(thinkingDialect))
  }
  const dialect = { thinks: true, control: "reasoning_effort", tried: { "chat_template_kwargs.enable_thinking": "ignored", reasoning_effort: "off" } }
  assert.equal(recordDialect(registry, [{ model: "lan/qwen", dialect: { ...dialect, observed: { ...observed, baseURL: "http://other.lan:8080/v1" } } }]).providers.lan.models.qwen.thinkingDialect, undefined)
  assert.equal(recordDialect(registry, [{ model: "lan/qwen", dialect: { ...dialect, observed } }]).providers.lan.models.qwen.thinkingDialect.control, "reasoning_effort")
})
