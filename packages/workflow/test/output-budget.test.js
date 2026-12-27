import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { outputBudget, outputBudgets, fitOutput, roleOf, recordThinking, thinks } from "../src/output-budget.js"
import { generationFetch } from "../src/generation-runtime.js"
import { buildConfig } from "../src/config.js"
import { doctor } from "../src/endpoints.js"
import { updateGeneration, generationReport } from "../src/generation.js"
import { validateRegistry } from "../src/registry.js"
import { applyModelChanges } from "../src/model-sync.js"
import { workflowRoster } from "../src/status.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// The study's servers: Ornith and Qwen 3.6 on Radiance (.45), whose own thinking caps are 64K and
// 16K and which take a cap per request; Pennyroyal on SGLang (.40), which takes none.
const ornith = { id: "ornith", tools: true, reasoning: true, context: 262144, contextMode: "manual", outputMode: "server", thinking: { source: "radiance", server: 65536 } }
const qwen = { ...ornith, id: "qwen36", thinking: { source: "radiance", server: 16384 } }
const pennyroyal = { id: "pennyroyal", tools: true, reasoning: true, context: 262144, contextMode: "manual", outputMode: "server" }

// The room a 262,144-token context leaves for an empty prompt: everything but the reserve (2%).
const ROOM = 262144 - 5243

test("every role asks for the room its context leaves, up to the thinking it may do and the largest file an agent writes in one call", () => {
  // A review may think up to Ornith's own 64K cap and then write up to 32K.
  assert.deepEqual(outputBudget(ornith, "reviewer"), { maxTokens: 98304, thinking: 65536, field: "thinking_token_budget" })
  assert.deepEqual(outputBudget(ornith, "council"), { maxTokens: 65536, thinking: 32768, field: "thinking_token_budget" }, "a request lowers Ornith's own cap for a council turn, and asks for that much less")
  // Qwen's server keeps its thinking to 16K; no role asks it for more.
  assert.deepEqual(outputBudget(qwen, "coder"), { maxTokens: 49152, thinking: 16384, field: "thinking_token_budget" })
  assert.deepEqual(outputBudget(qwen, "reviewer").thinking, 16384)
  // SGLang without strict thinking takes no cap: a turn may think as long as its role's thinking watchdog
  // lets it, and a summary is not capped, since one cut while thinking fails with no text.
  const uncapped = outputBudgets(pennyroyal)
  assert.deepEqual(Object.fromEntries(["coordinator", "coder", "reviewer", "council"].map((role) => [role, [uncapped[role].maxTokens, uncapped[role].field]])),
    { coordinator: [65536, undefined], coder: [49152, undefined], reviewer: [98304, undefined], council: [65536, undefined] })
  assert.equal(uncapped.summary.maxTokens, undefined, "a summary cut while thinking would fail with no text")
  assert.deepEqual(outputBudget({ ...pennyroyal, thinking: { source: "sglang" } }, "coder"), { maxTokens: 49152, thinking: 16384, field: "custom_params.thinking_budget" })
  // Left to the server, its own cap is what applies, and the room is never capped short.
  assert.deepEqual(outputBudget({ ...ornith, generation: { thinkingTokens: "server" } }, "coordinator"), { maxTokens: ROOM, thinking: 65536, answer: 16384, room: true })
  // A set thinking cap is the thinking a reply may do.
  assert.equal(outputBudget({ ...pennyroyal, generation: { thinkingTokens: 100000 } }, "coordinator").maxTokens, 132768)
  // A gateway's extend may think up to the ceiling its offer publishes.
  assert.equal(outputBudget({ ...pennyroyal, gateway: { thinking: { modes: ["extend"], ceilings: { budget: 131072, wall: 2400 } } } }, "coordinator").maxTokens, 163840)
  // A model that does not think gets no cap field, even on a server that takes one, and one large file.
  assert.deepEqual(outputBudget({ ...qwen, reasoning: false }, "coder"), { maxTokens: 32768, thinking: 0 })
  // An explicit cap is the user's: it stays, however large.
  assert.equal(outputBudget({ ...pennyroyal, generation: { maxOutputTokens: 200000 } }, "coder").maxTokens, 200000)
  assert.equal(outputBudget({ ...pennyroyal, generation: { maxOutputTokens: "server" } }, "coder").maxTokens, undefined)
  // A small context, a server's own output cap and a summary's room bound it; thinking keeps its
  // share of a room smaller than the role's thinking and answer. A manual model asks for its own cap.
  assert.deepEqual(outputBudget({ ...pennyroyal, context: 32768 }, "reviewer"), { maxTokens: 30720, thinking: 24576, answer: 16384, room: true })
  assert.deepEqual(outputBudget({ ...pennyroyal, serverOutput: 4096 }, "coder"), { maxTokens: 4096, thinking: 1365, answer: 32768, room: true })
  assert.deepEqual(outputBudget({ ...pennyroyal, serverOutput: -1, context: 65536 }, "reviewer"), { maxTokens: 63488, thinking: 50790, answer: 16384, room: true }, "an unlimited server default is the room")
  assert.deepEqual(outputBudget({ ...qwen, context: 32768 }, "summary"), { maxTokens: 16000, thinking: 4000, answer: 24576, room: true, field: "thinking_token_budget" })
  assert.deepEqual(outputBudget({ id: "cloud", tools: true, reasoning: true, output: 8192 }, "coordinator"), { maxTokens: 8192, thinking: 5461, manual: true })
  assert.deepEqual(outputBudget({ id: "cloud", tools: true, output: 64000 }, "coordinator"), { maxTokens: 64000, thinking: 0, manual: true })
  assert.deepEqual(outputBudget({ id: "cloud", tools: true, reasoning: true, output: 64000, context: 262144 }, "summary"), { maxTokens: 32768, thinking: 8192, manual: true })
  assert.throws(() => outputBudget(pennyroyal, "planner"), /Unknown output role planner/)
})

// The report: Flash-Next, an Ornith GGUF path, MiMo and M3 had no reasoning flag and no known family,
// so each got a 16,384-token answer budget and ended its first Blender turn at exactly that, still
// thinking, with no tool call. A model nothing knows about now asks for its room like any other; a
// registry's reasoning: false is the user's word that it does not think.
test("a model nothing knows about asks for as much as one that thinks, and its summary is not capped", () => {
  const unknown = { id: "/models/ornith-q8.gguf", tools: true, context: 204800, outputMode: "server" }
  assert.deepEqual(outputBudget(unknown, "coordinator"), { maxTokens: 65536, thinking: 0 })
  assert.deepEqual(outputBudget(unknown, "reviewer").maxTokens, 98304)
  assert.equal(outputBudget(unknown, "summary").maxTokens, undefined, "a summary that may think is not cut before its text")
  assert.equal(thinks(unknown), undefined)
  assert.equal(outputBudget({ ...unknown, reasoning: false }, "summary").maxTokens, 32768, "a summary of a model that does not think keeps to its room")
  // A model without an output mode or cap is not capped at 8,192 either.
  assert.equal(outputBudget({ id: "flashnext", tools: true, context: 98304 }, "coordinator").maxTokens, 65536)
  assert.equal(outputBudget({ id: "flashnext", tools: true, context: 65536 }, "coordinator").maxTokens, 65536 - 2048, "a smaller room is the room")
})

test("a gateway role asks for what its thinking and one large file take, within its window, everywhere its budget is read", async () => {
  const { connectModels, GATEWAY_KEY } = await import("../src/nurel-connect.js")
  const { sample, changed, provider, gatewayRegistry, KEY } = await import("./fixtures/nurel-gateway.js")
  const doc = changed({ glm: { state: "ready", caps: { tools: true, vision: false, embeddings: false } } }, { ...sample.roles, main: ["glm"] })
  const main = connectModels(doc).find((entry) => entry.model.id === "@main").model
  const cap = 65536 + 32768
  assert.deepEqual([main.gateway.serves, main.reasoning, main.serverOutput], ["glm", undefined, 524288])
  assert.deepEqual(outputBudget(main, "coordinator", provider()), { maxTokens: cap, thinking: 65536 })
  assert.equal(thinks(main, provider()), true)
  assert.equal(thinks(main), undefined, "read without its server, nothing says")
  assert.equal(thinks({ ...main, reasoning: false }, provider()), false, "the registry's word wins")
  // What main's requests ask for, the roster's limit (the status line's cut-off reading) and the
  // cut-off plugin's cap agree.
  const registry = await gatewayRegistry(doc)
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp", { [GATEWAY_KEY]: KEY })
  const options = (name) => config.plugin.find(([url]) => url.endsWith(`/${name}`))[1]
  assert.equal(options("generation-plugin.js").models[registry.main].budgets.coordinator.maxTokens, cap)
  // Compacted between turns one turn's room (64,000) below the runtime's point (419,430).
  assert.deepEqual(options("cut-off-plugin.js").models[registry.main], { context: 524288, output: cap, compactAt: 355430 })
  assert.equal(workflowRoster(registry).main.output, cap)
  assert.deepEqual(workflowRoster(registry).main.cut, { output: cap })
  assert.equal(generationReport(registry).budgets.coordinator.maxTokens, `${cap} (the thinking it may do and the largest file an agent writes in one call, below the model's room)`)
})

// A native thinking cap makes a gateway stand aside, also from an operator's extend trial: a gateway
// model never gets one, whatever its record says, and NurelCode's own requests to it carry the
// thinking report header instead.
test("a gateway model gets no native thinking cap field, and NurelCode's own requests to a gateway ask for the thinking report", async () => {
  const { provider } = await import("./fixtures/nurel-gateway.js")
  const { request } = await import("../src/endpoints.js")
  const recorded = { id: "@coder", context: 262144, reasoning: true, outputMode: "server", thinking: { source: "sglang" } }
  assert.equal(outputBudget(recorded, "coder", provider()).field, undefined)
  assert.equal(outputBudget(recorded, "coder", { kind: "openai-compatible", baseURL: "http://192.168.1.2:30000/v1" }).field, "custom_params.thinking_budget", "another server keeps its cap")
  const sent = []
  const transport = async (url, init) => { sent.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return Response.json({ choices: [] }) }
  await request(provider(), "chat/completions", { model: "@coder", messages: [], thinking_budget_tokens: 2048, custom_params: { thinking_budget: 2048 }, reasoning_effort: "high" }, { NUREL_CONNECT_KEY: "nk-test" }, 1000, transport, "vision")
  await request({ kind: "openai-compatible", baseURL: "http://192.168.1.2:30000/v1" }, "chat/completions", { model: "m", messages: [], thinking_budget_tokens: 2048 }, {}, 1000, transport)
  assert.equal(sent[0].headers["X-Nurel-Thinking"], "v=2")
  assert.deepEqual(sent[0].body, { model: "@coder", messages: [], reasoning_effort: "high" })
  assert.equal(sent[1].headers["X-Nurel-Thinking"], undefined)
  assert.equal(sent[1].body.thinking_budget_tokens, 2048, "only a gateway loses its native fields")
})

test("registry overrides set one role's budget or every role's, and server leaves it to the server", () => {
  const tuned = { ...ornith, generation: { maxOutputTokens: 16384, roles: { reviewer: { maxOutputTokens: 98304, thinkingTokens: 65536 }, coder: { maxOutputTokens: "server" } } } }
  assert.deepEqual(outputBudget(tuned, "reviewer"), { maxTokens: 98304, thinking: 65536, field: "thinking_token_budget" })
  assert.deepEqual(outputBudget(tuned, "coordinator"), { maxTokens: 16384, thinking: 10922, field: "thinking_token_budget" }, "the model-wide cap keeps the role's share of thinking")
  assert.deepEqual(outputBudget(tuned, "coder"), { maxTokens: undefined, thinking: 16384, field: "thinking_token_budget" })
  assert.deepEqual(roleOf("compaction", { compaction: "coder" }), "summary")
  assert.equal(roleOf("code-review", { "code-review": "reviewer" }), "reviewer")
  assert.equal(roleOf("title", { "code-review": "reviewer" }), "coordinator")
  assert.equal(roleOf("constructor", {}), "coordinator")
})

test("a request carries max_tokens up to the room its prompt leaves, and its role's thinking cap", async () => {
  const sent = []
  const wires = []
  const transport = async (_url, init) => { sent.push(JSON.parse(init.body)); return stream() }
  const policies = { "gpu45-review/reviewer": { context: 262144, budgets: outputBudgets(ornith) }, "main40/worker": { context: 262144, budgets: outputBudgets(pennyroyal) },
    "lan/strict": { context: 262144, budgets: outputBudgets({ ...pennyroyal, thinking: { source: "sglang" } }) }, "lan/llama": { context: 262144, budgets: outputBudgets({ ...pennyroyal, thinking: { source: "llama.cpp" } }) },
    "cloud/manual": { context: 32768, budgets: outputBudgets({ id: "cloud", tools: true, reasoning: true, context: 32768, output: 8192 }) } }
  const wrapped = generationFetch(transport, policies, { roles: { "code-review": "reviewer", "nurel-writer": "coder", nurel: "coordinator" } })
  const send = async (reference, agent, body) => {
    wires.push(JSON.stringify(body))
    return (await wrapped("http://fixture.invalid/v1/chat/completions", { method: "POST",
      headers: { "x-nurel-generation": reference, ...(agent ? { "x-nurel-agent": agent } : {}) }, body: wires.at(-1) })).text()
  }
  // The room: the context less the prompt's estimate (three characters a token) and the reserve.
  const room = (index) => 262144 - Math.ceil(wires[index].length / 3) - 5243
  // The runtime's own clamp (and the SDK's alias) never reaches the server.
  await send("gpu45-review/reviewer", "code-review", { model: "ornith", stream: true, max_tokens: 32000, max_completion_tokens: 32000, messages: [{ role: "user", content: "Review" }] })
  assert.deepEqual([sent[0].max_tokens, sent[0].max_completion_tokens, sent[0].thinking_token_budget], [98304, undefined, 65536], "a room past its thinking and one large file asks for those")
  await send("main40/worker", "nurel-writer", { model: "pennyroyal", stream: true, messages: [{ role: "user", content: "Code" }] })
  assert.deepEqual([sent[1].max_tokens, sent[1].thinking_token_budget, sent[1].custom_params], [49152, undefined, undefined], "SGLang without strict thinking gets no cap field")
  await send("lan/strict", "nurel-writer", { model: "pennyroyal", stream: true, custom_params: { keep: true }, messages: [{ role: "user", content: "Code" }] })
  assert.deepEqual(sent[2].custom_params, { keep: true, thinking_budget: 16384 })
  await send("lan/llama", "code-review", { model: "pennyroyal", stream: true, messages: [{ role: "user", content: "Review" }] })
  assert.equal(sent[3].thinking_budget_tokens, 65536)
  // A long prompt leaves less room: SGLang would refuse prompt + max_tokens over its context.
  await send("gpu45-review/reviewer", "code-review", { model: "ornith", stream: true, messages: [{ role: "user", content: "x".repeat(450000) }] })
  assert.equal(sent[4].max_tokens, 98304)
  assert.ok(Math.ceil(wires[4].length / 3) + sent[4].max_tokens < 262144, "the prompt and max_tokens fit the context")
  assert.equal(sent[4].thinking_token_budget, 65536, "a room larger than the cap keeps the whole thinking cap")
  // A room smaller than the cap keeps thinking's share of it, so an answer still fits.
  await send("gpu45-review/reviewer", "code-review", { model: "ornith", stream: true, messages: [{ role: "user", content: "x".repeat(600000) }] })
  assert.equal(sent[5].max_tokens, room(5))
  assert.ok(sent[5].max_tokens >= 4096 && sent[5].max_tokens < 98304, `max_tokens ${sent[5].max_tokens}`)
  assert.ok(Math.abs(sent[5].thinking_token_budget / sent[5].max_tokens - 65536 / 98304) < 0.001, "thinking keeps its share")
  // A prompt that leaves only a little room is the server's to bound, not cut at ~2K tokens.
  await send("main40/worker", "code-review", { model: "pennyroyal", stream: true, messages: [{ role: "user", content: "x".repeat(764000) }] })
  assert.equal(sent[6].max_tokens, undefined)
  // A manual-output model keeps its own cap, shrunk to the room but never below 1024, and never dropped.
  await send("cloud/manual", "nurel", { model: "cloud", stream: true, messages: [{ role: "user", content: "Plan" }] })
  await send("cloud/manual", "nurel", { model: "cloud", stream: true, messages: [{ role: "user", content: "x".repeat(97000) }] })
  assert.deepEqual([sent[7].max_tokens, sent[8].max_tokens], [8192, 1024])
})

test("a context refusal is asked once more without max_tokens; other refusals come back as they were", async () => {
  const sent = []
  const answers = []
  const transport = async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return answers.shift() ?? stream()
  }
  const wrapped = generationFetch(transport, { "main40/worker": { context: 262144, budgets: outputBudgets(pennyroyal) } }, { roles: { "code-review": "reviewer" } })
  const send = () => wrapped("http://fixture.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "main40/worker", "x-nurel-agent": "code-review" },
    body: JSON.stringify({ model: "pennyroyal", stream: true, messages: [{ role: "user", content: "Review" }] }) })
  // SGLang's words when the estimate left too little room.
  answers.push(Response.json({ object: "error", message: "Requested token count exceeds the model's maximum context length of 262144 tokens." }, { status: 400 }))
  assert.equal((await send()).status, 200)
  const asked = sent[0].max_tokens
  assert.equal(asked, 98304, "the first request asks for its reviewer's thinking and one large file")
  assert.deepEqual(sent.map((body) => body.max_tokens), [asked, undefined])
  // llama.cpp's words for the same refusal.
  answers.push(Response.json({ error: { code: 400, message: "the request exceeds the available context size, try increasing it", type: "exceed_context_size_error" } }, { status: 400 }))
  assert.equal((await send()).status, 200)
  assert.deepEqual(sent.slice(2).map((body) => body.max_tokens), [asked, undefined])
  // SGLang's words for max_tokens over its window (the inference team verified both, 2026-10-29).
  answers.push(Response.json({ object: "error", message: "max_completion_tokens is too large: 300000. This model supports at most 262144 completion tokens." }, { status: 400 }))
  assert.equal((await send()).status, 200)
  assert.deepEqual(sent.slice(4).map((body) => body.max_tokens), [asked, undefined])
  answers.push(Response.json({ error: { message: "Invalid model name" } }, { status: 400 }))
  assert.equal((await send()).status, 400)
  assert.equal(sent.length, 7, "only a context refusal is retried")
  // A manual-output model keeps its configured cap: its refusal comes back as it was.
  const manual = generationFetch(transport, { "cloud/manual": { context: 32768, budgets: outputBudgets({ id: "cloud", tools: true, output: 8192 }) } })
  answers.push(Response.json({ error: { message: "This model's maximum context length is 32768 tokens" } }, { status: 400 }))
  const refused = await manual("http://fixture.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "cloud/manual" },
    body: JSON.stringify({ model: "cloud", stream: true, messages: [{ role: "user", content: "Plan" }] }) })
  assert.deepEqual([refused.status, sent.length], [400, 8])
})

test("a thinking cap the server refuses is dropped, for the rest of the process, at the budget of a server that takes none", async () => {
  const sent = []
  const answers = []
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    sent.push({ host: new URL(url).hostname, max: body.max_tokens, thinking: body.thinking_token_budget })
    return answers.shift() ?? (body.thinking_token_budget !== undefined
      ? Response.json({ error: { message: "thinking_token_budget needs a reasoning block that ends in one token", param: "thinking_token_budget" } }, { status: 400 }) : stream())
  }
  // model.thinking was read at launch; the server no longer takes the cap.
  const stale = { ...ornith, id: "stale" }
  const policies = { "radiance/stale": { context: 262144, budgets: outputBudgets(stale), uncapped: outputBudgets({ ...stale, thinking: undefined }) } }
  const wrapped = generationFetch(transport, policies, { roles: { "nurel-writer": "coder" } })
  const send = (host) => wrapped(`http://${host}/v1/chat/completions`, { method: "POST", headers: { "x-nurel-generation": "radiance/stale", "x-nurel-agent": "nurel-writer" },
    body: JSON.stringify({ model: "stale", stream: true, messages: [{ role: "user", content: "Code" }] }) })
  assert.equal((await send("stale.invalid")).status, 200)
  assert.equal((await send("stale.invalid")).status, 200)
  assert.deepEqual(sent, [{ host: "stale.invalid", max: 49152, thinking: 16384 }, { host: "stale.invalid", max: 49152, thinking: undefined },
    { host: "stale.invalid", max: 49152, thinking: undefined }], "one refusal, then the field is never sent again to that server and model")
  // At most one retry: a refusal of the retry comes back as it is.
  sent.length = 0
  answers.push(Response.json({ error: { message: "thinking_token_budget is not supported" } }, { status: 400 }),
    Response.json({ error: { message: "Requested token count exceeds the model's maximum context length" } }, { status: 400 }))
  assert.equal((await send("other.invalid")).status, 400)
  assert.equal(sent.length, 2)
})

test("template switches a server refuses are dropped once, for the rest of the process on that server and model", async () => {
  const sent = []
  const transport = async (_url, init) => {
    const body = JSON.parse(init.body)
    sent.push(body.chat_template_kwargs)
    return body.chat_template_kwargs ? Response.json({ error: { message: "extra inputs are not permitted: chat_template_kwargs" } }, { status: 400 }) : stream()
  }
  const wrapped = generationFetch(transport, { "local/keep": { context: 262144, templateKwargs: { preserve_thinking: true, clear_thinking: false } } })
  const send = () => wrapped("http://strict.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "local/keep" },
    body: JSON.stringify({ model: "keep", stream: true, messages: [{ role: "user", content: "Code" }] }) })
  assert.equal((await send()).status, 200)
  assert.equal((await send()).status, 200)
  assert.deepEqual(sent, [{ preserve_thinking: true, clear_thinking: false }, undefined, undefined], "one refusal, then never sent again")
})

test("a summary on a server that cannot cap its thinking asks for no max_tokens, so it is never cut before its text", async () => {
  const sent = []
  const records = []
  const wrapped = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return stream() },
    { "main40/worker": { context: 262144, budgets: outputBudgets(pennyroyal) }, "gpu45-review/reviewer": { context: 262144, budgets: outputBudgets(ornith) } },
    { onTiming: (record) => records.push(record) })
  for (const reference of ["main40/worker", "gpu45-review/reviewer"])
    await (await wrapped("http://fixture.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": reference, "x-nurel-agent": "compaction", "x-session-affinity": "ses_summary" },
      body: JSON.stringify({ model: "m", stream: true, max_tokens: 32000, messages: [{ role: "user", content: "Summarize" }] }) })).text()
  assert.deepEqual(sent.map((body) => [body.max_tokens, body.thinking_token_budget]), [[undefined, undefined], [32768, 8192]],
    "SGLang without a thinking cap gets none; Radiance caps the summary's thinking and leaves its answer room")
  assert.deepEqual(records.map((record) => record.maxTokens), [undefined, 32768], "the timing record keeps the max_tokens a request asked for")
})

test("a summary role override is reserved before its final request can reach the provider", async () => {
  const sent = []
  const wrapped = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return stream() }, {
    "lan/summary-role": { context: 524288, budgets: outputBudgets({ outputMode: "server", context: 524288,
      generation: { roles: { summary: { maxOutputTokens: 65536 } } } }) },
  })
  const response = await wrapped("http://summary-role.invalid/v1/chat/completions", { headers: {
    "x-nurel-generation": "lan/summary-role", "x-nurel-agent": "compaction",
  }, body: JSON.stringify({ model: "summary-role", stream: true, max_tokens: 1024, messages: [{ role: "user", content: "x".repeat(491000 * 3) }] }) })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /does not fit/)
  assert.equal(sent.length, 0, "the role's actual 64K reply allowance must fit before any provider dispatch")
})

test("a summary retry rechecks its final allowance while keeping an uncapped fallback uncapped", async () => {
  const sent = []
  const model = { ...ornith, context: 524288 }
  const wrapped = generationFetch(async (_url, init) => {
    const body = JSON.parse(init.body)
    sent.push(body)
    return body.thinking_token_budget !== undefined
      ? Response.json({ error: { message: "thinking_token_budget is not supported" } }, { status: 400 }) : stream()
  }, { "lan/summary-retry": { context: model.context, budgets: outputBudgets(model), uncapped: outputBudgets({ ...model, thinking: undefined }) } })
  const response = await wrapped("http://summary-widening.invalid/v1/chat/completions", { headers: {
    "x-nurel-generation": "lan/summary-retry", "x-nurel-agent": "compaction",
  }, body: JSON.stringify({ model: "summary-retry", stream: true, max_tokens: 32000, messages: [{ role: "user", content: "x".repeat(460000 * 3) }] }) })
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(sent.length, 2)
  assert.equal(sent[0].max_tokens, 32768)
  assert.equal(sent[1].max_tokens, undefined, "the configured uncapped retry fits its existing 32K reserved room")
  assert.equal(sent[1].thinking_token_budget, undefined)
})

test("a summary retry rechecks a larger finite fallback before a second provider send", async () => {
  const sent = []
  const model = { ...ornith, context: 524288 }
  const wrapped = generationFetch(async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return sent.length === 1 ? Response.json({ error: { message: "thinking_token_budget is not supported" } }, { status: 400 }) : stream()
  }, { "lan/larger-summary-retry": { context: model.context, budgets: outputBudgets(model),
    uncapped: outputBudgets({ ...model, thinking: undefined, generation: { roles: { summary: { maxOutputTokens: 65536 } } } }) } })
  const response = await wrapped("http://larger-summary-retry.invalid/v1/chat/completions", { headers: {
    "x-nurel-generation": "lan/larger-summary-retry", "x-nurel-agent": "compaction",
  }, body: JSON.stringify({ model: "larger-summary-retry", stream: true, messages: [{ role: "user", content: "x".repeat(460000 * 3) }] }) })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /does not fit/)
  assert.equal(sent.length, 1, "the final validator also applies to callers supplying a larger fallback policy")
})

test("server leaves max_tokens out entirely, a request without a budget is sent as it came, and the body given is never changed", () => {
  const body = { max_tokens: 32000, max_completion_tokens: 32000 }
  assert.deepEqual(fitOutput(body, { maxTokens: undefined, thinking: 16384, field: "thinking_token_budget" }), { thinking_token_budget: 16384 })
  assert.deepEqual(body, { max_tokens: 32000, max_completion_tokens: 32000 })
  assert.deepEqual(fitOutput({ max_tokens: 32000 }, undefined), { max_tokens: 32000 })
})

test("a launch budgets each agent by its role, on the thinking caps its servers reported", () => {
  const registry = structuredClone(example)
  registry.main = "main40/coordinator"
  registry.providers.main40 = { kind: "openai-compatible", baseURL: "http://main40.invalid:8001/v1", models: { coordinator: { ...pennyroyal, context: 524288 } } }
  registry.providers["gpu45-review"] = { kind: "openai-compatible", baseURL: "http://gpu45.invalid:8081/v1", models: { reviewer: ornith } }
  registry.specialists["code-review"] = { ...registry.specialists["code-review"], enabled: true, model: "gpu45-review/reviewer" }
  registry.specialists.helper = { kind: "agent", role: "primary", enabled: true, model: "main40/coordinator", description: "Chat" }
  const config = buildConfig(validateRegistry(registry), "/tmp/workflow.json", "/tmp", {})
  const options = config.plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1]
  assert.deepEqual([options.roles.nurel, options.roles["nurel-writer"], options.roles.council, options.roles["code-review"], options.roles.helper],
    ["coordinator", "coder", "council", "reviewer", "coordinator"])
  assert.deepEqual(options.models["gpu45-review/reviewer"].budgets.reviewer, { maxTokens: 98304, thinking: 65536, field: "thinking_token_budget" })
  assert.deepEqual(options.models["gpu45-review/reviewer"].uncapped.reviewer, { maxTokens: 98304, thinking: 65536 }, "the budget should Ornith refuse its cap")
  assert.deepEqual(options.models["main40/coordinator"].budgets.coordinator, { maxTokens: 65536, thinking: 32768 })
  assert.equal(options.models["main40/coordinator"].uncapped, undefined)
  // The agent cards show each agent's budget, and a thinking cap only where the server enforces it.
  const roster = workflowRoster(validateRegistry(registry))
  assert.deepEqual([roster.main.output, roster.main.thinkingBudget], [65536, undefined])
  assert.deepEqual([roster.specialists.find((item) => item.id === "code-review").output, roster.specialists.find((item) => item.id === "code-review").thinkingBudget], [98304, 65536])
})

test("doctor reads which thinking cap each server takes, records it once and retires it when the server or model changes", async () => {
  const requests = []
  const servers = {
    "radiance.invalid": { owner: "radiance", info: { capabilities: { reasoning: true }, request_defaults: { thinking_token_budget: 65536, max_tokens: null } } },
    "sglang.invalid": { owner: "sglang", info: { enable_strict_thinking: false, reasoning_parser: "qwen3", api_key: "sglang-key-never-recorded" } },
    "strict.invalid": { owner: "sglang", info: { enable_strict_thinking: true, reasoning_parser: "qwen3", api_key: "sglang-key-never-recorded" } },
    "llama.invalid": { owner: "llamacpp", props: { build_info: "b9700-abc123" } },
    "vllm.invalid": { owner: "vllm" },
  }
  const transport = async (url) => {
    const target = new URL(url)
    const server = servers[target.hostname]
    requests.push(`${target.hostname}${target.pathname}`)
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "thinker", owned_by: server.owner }] })
    if (target.pathname === "/server_info" && server.info) return Response.json(server.info)
    if (target.pathname === "/props" && server.props) return Response.json(server.props)
    return new Response("not found", { status: 404 })
  }
  const registry = structuredClone(example)
  for (const host of Object.keys(servers)) registry.providers[host.split(".")[0]] = { kind: "openai-compatible", baseURL: `http://${host}/v1`, models: { thinker: { ...pennyroyal, id: "thinker" } } }
  registry.main = "radiance/thinker"
  for (const host of Object.keys(servers).slice(1)) registry.specialists[`${host.split(".")[0]}-review`] = { kind: "agent", enabled: true, model: `${host.split(".")[0]}/thinker`, description: "Review" }
  const checked = validateRegistry(registry)
  const results = await doctor(checked, false, {}, transport)
  const thinking = Object.fromEntries(results.filter((item) => item.thinking).map((item) => [item.model, item.thinking]))
  assert.deepEqual(thinking, {
    "radiance/thinker": { source: "radiance", server: 65536, observed: { baseURL: "http://radiance.invalid/v1", id: "thinker" } },
    "strict/thinker": { source: "sglang", observed: { baseURL: "http://strict.invalid/v1", id: "thinker" } },
    "llama/thinker": { source: "llama.cpp", observed: { baseURL: "http://llama.invalid/v1", id: "thinker" } },
  })
  assert.ok(!requests.includes("vllm.invalid/server_info"), "a server known to take no cap is not asked")
  assert.doesNotMatch(JSON.stringify(results), /sglang-key-never-recorded/, "SGLang's key in its server info is never kept")
  const recorded = recordThinking(checked, results.filter((item) => item.thinking))
  assert.deepEqual(recorded.providers.radiance.models.thinker.thinking, { source: "radiance", server: 65536 })
  assert.equal(recorded.providers.sglang.models.thinker.thinking, undefined)
  assert.deepEqual(outputBudget(recorded.providers.strict.models.thinker, "coder").field, "custom_params.thinking_budget")
  // Read again, nothing changed: nothing to record.
  assert.deepEqual((await doctor(recorded, false, {}, transport)).filter((item) => item.thinking), [])
  // Strict thinking turned off on its server: the recorded cap is retired.
  servers["strict.invalid"].info.enable_strict_thinking = false
  const retired = (await doctor(recorded, false, {}, transport)).filter((item) => item.thinking)
  assert.deepEqual(retired.map((item) => [item.model, item.thinking.remove]), [["strict/thinker", true]])
  assert.equal(recordThinking(recorded, retired).providers.strict.models.thinker.thinking, undefined)
  // A server that could not be read keeps what was recorded.
  delete servers["radiance.invalid"].info
  assert.deepEqual((await doctor(recorded, false, {}, transport)).filter((item) => item.model === "radiance/thinker" && item.thinking), [])
  // A cap read from one model or server never lands on another.
  assert.equal(recordThinking(checked, [{ model: "sglang/thinker", thinking: { source: "sglang", observed: { baseURL: "http://elsewhere.invalid/v1", id: "thinker" } } }]).providers.sglang.models.thinker.thinking, undefined)
  // The server's cap belonged to its model: a model change retires it until the next launch reads it.
  const moved = applyModelChanges(recorded, [{ provider: "radiance", alias: "thinker", from: "thinker", to: "successor", name: "Successor", context: 262144, references: [] }])
  assert.equal(moved.providers.radiance.models.thinker.thinking, undefined)
})

test("generation set budgets one role or every role, and refuses settings that cannot launch", () => {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm = { ...ornith, name: "Ornith" }
  const tuned = updateGeneration(registry, "main", { role: "reviewer", "max-output": "98304", thinking: "65536" })
  assert.deepEqual(tuned.providers.lan.models.glm.generation.roles, { reviewer: { maxOutputTokens: 98304, thinkingTokens: 65536 } })
  assert.deepEqual(generationReport(tuned).budgets.reviewer, { maxTokens: 98304, thinking: 65536, sent: "thinking_token_budget" })
  assert.match(generationReport(tuned).thinkingCap, /set per request \(thinking_token_budget, radiance\); the server's own cap is 65536/)
  const reset = updateGeneration(tuned, "main", { role: "reviewer", "max-output": "default", thinking: "default" })
  assert.equal(reset.providers.lan.models.glm.generation.roles, undefined, "an emptied role leaves no entry")
  const everyRole = updateGeneration(registry, "main", { thinking: "server", "max-output": "server" })
  assert.deepEqual(generationReport(everyRole).budgets.coder, { maxTokens: "server", thinking: "65536 (the server's own cap)" })
  assert.equal(generationReport({ ...registry, providers: { ...registry.providers, lan: { ...registry.providers.lan, models: { glm: pennyroyal } } } }).budgets.coder.thinking, "not capped per request")
  for (const [values, message] of [[{ role: "planner", thinking: "1" }, /--role must be one of/], [{ role: "coder", temperature: "1" }, /--role applies only/],
    [{ thinking: "-1" }, /thinkingTokens must be a nonnegative integer or server/], [{ "max-output": "1.5" }, /maxOutputTokens must be a positive integer or server/],
    [{ role: "coder", thinking: "" }, /--thinking needs a number/]])
    assert.throws(() => updateGeneration(registry, "main", values), message)
  const manual = structuredClone(registry)
  manual.providers.lan.models.glm = { id: "cloud", tools: true, reasoning: true, output: 8192 }
  assert.throws(() => updateGeneration(manual, "main", { role: "coder", "max-output": "server" }), /requires a model configured with outputMode: server/)
  manual.providers.lan.models.glm.generation = { roles: { coder: { maxOutputTokens: "server" } } }
  assert.throws(() => validateRegistry(manual), /roles\.coder\.maxOutputTokens server requires/)
  for (const generation of [{ roles: { planner: { maxOutputTokens: 1 } } }, { roles: { coder: {} } }, { roles: { coder: { temperature: 1 } } }]) {
    manual.providers.lan.models.glm.generation = generation
    assert.throws(() => validateRegistry(manual), /output role|must set maxOutputTokens/)
  }
  delete manual.providers.lan.models.glm.generation
  for (const thinking of [{ source: "vllm" }, { source: "radiance", server: 0 }, { source: "radiance", field: "x" }]) {
    manual.providers.lan.models.glm.thinking = thinking
    assert.throws(() => validateRegistry(manual), /thinking must name the server/)
  }
})

function stream() {
  return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Done" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } })
}

test("a server-limited model's request reaches its server with the default cap, and a cap the user set reaches it as set", async (t) => {
  const { createServer } = await import("node:http")
  const { once } = await import("node:events")
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    seen.push(JSON.parse(Buffer.concat(chunks).toString("utf8")).max_tokens)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const fold = { id: "qwen36-fold", tools: true, context: 262144, outputMode: "server", serverOutput: 262144 }
  const policies = { "gw/fold": { context: 262144, budgets: outputBudgets(fold) },
    "gw/set": { context: 262144, budgets: outputBudgets({ ...fold, generation: { maxOutputTokens: 200000 } }) },
    "gw/manual": { context: 262144, budgets: outputBudgets({ ...fold, outputMode: "manual", output: 150000 }) } }
  const send = generationFetch(fetch, policies, { roles: { "nurel-writer": "coder" } })
  for (const [reference, agent] of [["gw/fold", "nurel"], ["gw/fold", "nurel-writer"], ["gw/set", "nurel"], ["gw/manual", "nurel"]])
    await (await send(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: "POST", headers: { "x-nurel-generation": reference, "x-nurel-agent": agent },
      body: JSON.stringify({ model: "qwen36-fold", stream: true, max_tokens: 32000, messages: [{ role: "user", content: "Write the page." }] }) })).text()
  assert.deepEqual(seen, [32768 + 32768, 16384 + 32768, 200000, 150000])
})

test("Main gets extended thinking only with confirmed room and retains user and placement limits", () => {
  const model = { ...ornith, serverOutput: 81920 }
  const budget = outputBudget(model, "coordinator")
  assert.equal(budget.thinking, 65536)
  assert.equal(budget.maxTokens, 81920)
  assert.equal(outputBudget({ ...model, serverOutput: 81919 }, "coordinator").thinking, 32768)
  assert.equal(outputBudget({ ...model, context: 100000 }, "coordinator").thinking, 32768)
  assert.equal(outputBudget({ ...model, generation: { thinkingTokens: 12000 } }, "coordinator").thinking, 12000)
  assert.equal(outputBudget({ ...model, gateway: { thinking: { ceilings: { budget: 32768 } } } }, "coordinator").thinking, 32768)
  assert.equal(outputBudget({ ...qwen, serverOutput: 81920 }, "coordinator").thinking, 16384)
  assert.equal(outputBudget(model, "coder").thinking, 16384)
  const nearEnd = fitOutput({}, budget, { context: 262144, size: 720000 })
  assert.ok(nearEnd.thinking_token_budget < nearEnd.max_tokens && nearEnd.max_tokens < 22000)
})
