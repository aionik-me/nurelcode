import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { loadRegistry, saveRegistry, validateRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { gatewayUpdates, readConnect } from "../src/nurel-connect.js"
import { syncModels, gatewayFetch, gatewayEvent, describeModelChange, watchModelChanges, applyModelChanges } from "../src/model-sync.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import { generationReport } from "../src/generation.js"
import { useRuntime } from "../src/engine/index.js"
import { KEY, ROOT, sample, changed, gatewayRegistry, fakeGateway, folder } from "./fixtures/nurel-gateway.js"

test("model sync follows the connect document: budgets, capabilities, states, role switches, new and withdrawn models", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const state = { doc: sample }
  const gateway = await fakeGateway(t, { doc: () => state.doc })
  const base = await gatewayRegistry()
  base.providers.nurel.baseURL = `${gateway.url}/v1`
  base.providers.nurel.models.coder.strengths = ["coding"]
  base.specialists.pinned = { kind: "agent", enabled: true, model: "nurel/swift", description: "pinned to a model", steps: 32 }
  await saveRegistry(filename, validateRegistry(base))
  const env = { NUREL_CONNECT_KEY: KEY }
  assert.deepEqual((await syncModels({ filename, env })).updates, [], "a registry set up from the same document has nothing to follow")
  // qwen36 goes down and swift is withdrawn; a new model appears; pr-262k is no longer offered.
  state.doc = { ...changed({ qwen36: { state: "offline" }, deepseek: { state: "ready" } }), rev: 37 }
  state.doc.models = [...state.doc.models.filter((model) => !["swift", "pr-262k"].includes(model.alias)), { ...sample.models[2], alias: "ornith-2", context: { window: 131072, max_output: 32768 } }]
  const synced = await syncModels({ filename, env })
  const notes = Object.fromEntries(synced.updates.map((update) => [update.alias, update.notes.join("; ")]))
  assert.equal(notes.coder, "now answers with pennyroyal (was qwen36); 524,288 tokens of context (was 262,144); 12 parallel streams (was 8)")
  assert.equal(notes.qwen36, "offline (was ready)")
  assert.equal(notes.deepseek, "ready (was standby)")
  assert.equal(notes.swift, "the gateway no longer offers it to your key; kept as offline because it is in use: move what uses it to a role")
  assert.equal(notes["pr-262k"], "the gateway no longer offers it; removed")
  assert.equal(notes["ornith-2"], "the gateway offers it now")
  const saved = await loadRegistry(filename)
  assert.deepEqual([saved.providers.nurel.models.coder.context, saved.providers.nurel.models.coder.gateway.serves, saved.providers.nurel.models.coder.strengths], [524288, "pennyroyal", ["coding"]])
  assert.deepEqual([saved.providers.nurel.models.swift.gateway.state, saved.providers.nurel.models["pr-262k"], saved.providers.nurel.models["ornith-2"].serverOutput], ["offline", undefined, 32768])
  assert.ok(synced.backup, "a change of budget or models is backed up")
  // Sessions follow a role another model serves from their next request: no restart.
  assert.equal(describeModelChange(synced.updates.find((update) => update.alias === "coder")),
    "nurel/coder (@coder): now answers with pennyroyal (was qwen36); 524,288 tokens of context (was 262,144); 12 parallel streams (was 8). Running sessions follow it from their next request.")
  buildConfig(saved, filename, directory, { NUREL_CONNECT_KEY: "placeholder" })
  // A change of state alone needs no backup; an unchanged document is a 304.
  state.doc = { ...structuredClone(state.doc), models: state.doc.models.map((model) => model.alias === "deepseek" ? { ...model, state: "standby" } : model) }
  const quiet = await syncModels({ filename, env })
  assert.deepEqual([quiet.updates.map((update) => [update.alias, update.stateOnly]), quiet.backup], [[["deepseek", true]], undefined])
  const before = gateway.seen.length
  assert.deepEqual((await syncModels({ filename, env, gatewaysOnly: true })).updates, [])
  assert.deepEqual(gateway.seen.slice(before).map((request) => request.url), ["/nurel/v1/connect?view=thinking"], "gateways only, and only the document")
  // A change that would break the registry is refused with its reason: @coder losing tool calling.
  state.doc = { ...changed(Object.fromEntries(["qwen36", "pennyroyal"].map((alias) => [alias, { caps: { tools: false, vision: true, embeddings: false } }]))), rev: 38 }
  const refused = await syncModels({ filename, env })
  assert.ok(refused.refused.some((item) => item.alias === "coder" && /tools: true/.test(item.reason)), JSON.stringify(refused.refused.map((item) => [item.alias, item.reason])))
  assert.equal((await loadRegistry(filename)).providers.nurel.models.coder.tools, true)
  const unreachable = await syncModels({ filename, env: { NUREL_CONNECT_KEY: "nk-wrong" } })
  assert.match(unreachable.unreachable[0].error, /refused the key in NUREL_CONNECT_KEY/)
})

for (const asRequest of [false, true]) test(`the gateway fetch keeps ${asRequest ? "Request" : "URL"} calls within today's budget and rereads a changed document`, async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const registry = await gatewayRegistry()
  registry.providers.nurel.models.reviewer.context = 40000
  registry.providers.nurel.models.reviewer.serverOutput = 8192
  await saveRegistry(filename, registry)
  const env = { NUREL_CONNECT_KEY: KEY }
  await readConnect(registry.providers.nurel, env, async () => new Response(JSON.stringify(sample), { headers: { etag: "\"r36\"" } }))
  const rechecks = []
  const sent = []
  const answers = []
  const transport = async (url, init) => {
    sent.push(JSON.parse(init.body))
    return answers.shift() ?? new Response("{}", { headers: { "x-nurel-rev": "36" } })
  }
  const request = gatewayFetch(transport, { registry: filename, provider: "nurel", env, recheck: async () => rechecks.push(Date.now()) })
  const post = (body) => {
    const url = `${ROOT}/v1/chat/completions`
    const init = { method: "POST", body: JSON.stringify(body) }
    return request(asRequest ? new Request(url, init) : url, asRequest ? undefined : init)
  }
  await post({ model: "@reviewer", max_tokens: 65536, messages: [] })
  await post({ model: "@main", max_tokens: 49152, messages: [] })
  assert.deepEqual(sent.map((body) => body.max_tokens), [8192, 49152], "a model's current output cap holds; a smaller request is unchanged")
  // llama.cpp's unlimited n_predict (-1), or 0, bounds nothing: the request is only fitted to the context.
  for (const serverOutput of [-1, 0]) {
    await saveRegistry(filename, { ...registry, providers: { ...registry.providers, nurel: { ...registry.providers.nurel, models: { ...registry.providers.nurel.models,
      reviewer: { ...registry.providers.nurel.models.reviewer, serverOutput } } } } })
    await post({ model: "@reviewer", max_tokens: 8000, messages: [] })
    assert.equal(sent.at(-1).max_tokens, 8000, `serverOutput ${serverOutput}`)
  }
  await saveRegistry(filename, registry)
  sent.length = 0
  assert.equal(rechecks.length, 0, "the same rev and budget read nothing")
  answers.push(new Response("{}", { headers: { "x-nurel-rev": "37" } }))
  await post({ model: "@main", messages: [] })
  assert.equal(rechecks.length, 1, "a new rev rereads the document")
  // @main answered by a model with another budget: reread once, not on every request.
  for (let count = 0; count < 3; count++) answers.push(new Response("{}", { headers: { "x-nurel-rev": "36", "x-nurel-model": "qwen36" } }))
  for (let count = 0; count < 3; count++) await post({ model: "@main", messages: [] })
  assert.equal(rechecks.length, 2)
  // The same answer for another provider's request passes untouched.
  const plain = gatewayFetch(async () => new Response("{}"), { registry: filename, provider: "missing", env })
  assert.equal(await (await plain(`${ROOT}/v1/chat/completions`, { method: "POST", body: "{}" })).text(), "{}")
})

test("connect.changed and role.changed reread the document at once; other events do not", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const state = { doc: sample }
  const gateway = await fakeGateway(t, { doc: () => state.doc })
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  await saveRegistry(filename, registry)
  const own = process.env.NUREL_CONNECT_KEY === undefined
  if (own) process.env.NUREL_CONNECT_KEY = KEY
  t.after(() => { if (own) delete process.env.NUREL_CONNECT_KEY })
  const results = []
  t.after(watchModelChanges(filename, (result) => results.push(result)))
  assert.equal(await gatewayEvent(filename, { type: "lease.moved", rev: 36 }), undefined)
  state.doc = changed({ ornith: { state: "loading" } })
  const result = await gatewayEvent(filename, { type: "role.changed", rev: 36, role: "reviewer", from: "ornith", to: "pennyroyal", reason: "availability", context: { window: 524288, max_output: 524288 } })
  assert.ok(result.updates.some((update) => update.alias === "reviewer" && update.notes[0] === "now answers with pennyroyal (was ornith)"), JSON.stringify(result.updates.map((update) => update.notes)))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(results.length, 1, "the plugin's watchers see the change")
})

test("gateway updates are pure and leave the registry untouched", async () => {
  const registry = await gatewayRegistry()
  const before = structuredClone(registry)
  const updates = gatewayUpdates(registry, "nurel", changed({ ornith: { state: "busy" } }))
  // @reviewer answers with ornith, so its state follows.
  assert.deepEqual(updates.map((update) => [update.alias, update.notes, update.stateOnly]), [["reviewer", ["busy (was ready)"], true], ["ornith", ["busy (was ready)"], true]])
  assert.deepEqual(registry, before)
})

test("an unreachable gateway is reported and changes nothing", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await writeFile(filename, `${JSON.stringify(await gatewayRegistry(), null, 2)}\n`)
  const synced = await syncModels({ filename, env: { NUREL_CONNECT_KEY: KEY }, fetch: async () => { throw new TypeError("fetch failed") } })
  assert.match(synced.unreachable[0].error, /Cannot reach the nurel gateway at http:\/\/127\.0\.0\.1:18088: fetch failed/)
  assert.deepEqual(synced.updates, [])
})

// qwen36 publishing effort levels and thinking, so what follows the model serving a role shows.
const thinking = () => changed({ qwen36: { caps: { tools: true, vision: true, embeddings: false, reasoning: { efforts: ["low", "high"], defaultEffort: "high", default: true } } } })

test("a role another model serves takes that model's budget, effort and thinking, leaves the previous model's learned facts, and stays until a newer document decides", async () => {
  const registry = await gatewayRegistry()
  const main = registry.providers.nurel.models.main
  const observed = { baseURL: registry.providers.nurel.baseURL, id: "@main" }
  Object.assign(main, { reasoningDetected: { source: "reasoning in a reply" }, thinking: { field: "thinking_budget", observed: undefined },
    thinkingDialect: { thinks: true, control: "reasoning_effort", tried: { reasoning_effort: "off" }, observed } })
  delete main.thinking
  const before = validateRegistry(registry)
  const doc = thinking()
  const update = gatewayUpdates(before, "nurel", doc, { main: { model: "qwen36", rev: 36 } }).find((item) => item.alias === "main")
  assert.deepEqual(update.serves, { from: "pennyroyal", to: "qwen36" })
  assert.deepEqual([update.model.name, update.model.context, update.model.serverOutput, update.model.gateway.serves, update.model.gateway.answered, update.model.gateway.reasoning, update.model.effort],
    ["@main · qwen36", 262144, 262144, "qwen36", 36, true, undefined], "pennyroyal, in @main's chain, publishes no effort levels, so the role sends none")
  assert.deepEqual([update.model.reasoningDetected, update.model.thinkingDialect], [undefined, undefined], "what pennyroyal showed says nothing of qwen36")
  assert.equal(describeModelChange(update), "nurel/main (@main): now answers with qwen36 (was pennyroyal); 262,144 tokens of context (was 524,288); 8 parallel streams (was 12); thinks. Running sessions follow it from their next request.")
  // What generation show and the capability facts read follow the registry at once.
  const saved = validateRegistry(applyModelChanges(before, [update]))
  const shown = generationReport(saved, "main")
  assert.deepEqual([shown.model, shown.context.tokens, shown.serverOutput.tokens, shown.thinks.value], ["nurel/main", 262144, 262144, true])
  // Another process, which never saw that response, reads the same from the registry while the
  // document is no newer: nothing flips back. A newer document decides again.
  assert.deepEqual(gatewayUpdates(saved, "nurel", doc).filter((item) => item.alias === "main"), [])
  const newer = gatewayUpdates(saved, "nurel", { ...doc, rev: 37 }).find((item) => item.alias === "main")
  assert.deepEqual([newer.serves, newer.model.name, newer.model.context, newer.model.gateway.answered], [{ from: "qwen36", to: "pennyroyal" }, "@main · pennyroyal", 524288, undefined])
})

test("a role's response naming another model of its chain is saved by model sync at once, and main is told once on its next message", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const gateway = await fakeGateway(t, { doc: thinking })
  const registry = await gatewayRegistry(thinking())
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  await saveRegistry(filename, registry)
  const env = { NUREL_CONNECT_KEY: KEY }
  await readConnect(registry.providers.nurel, env)
  const own = process.env.NUREL_CONNECT_KEY === undefined
  if (own) process.env.NUREL_CONNECT_KEY = KEY
  t.after(() => { if (own) delete process.env.NUREL_CONNECT_KEY })
  const hooks = await modelSyncPlugin({ directory, client: { tui: { async showToast() {} } } }, { registry: filename, workspace: directory, coordinator: "nurel", chatAgents: [] })
  t.after(() => hooks.dispose())
  const say = async (id) => {
    const output = { message: { id, sessionID: "ses_main", role: "user", agent: "nurel" }, parts: [{ type: "text", text: "go on" }] }
    await hooks["chat.message"]({ sessionID: "ses_main", agent: "nurel", messageID: id }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  assert.deepEqual(await say("msg_1"), [], "the first message of a session is told nothing")
  // The gateway answers @main with qwen36 at the document's rev: model sync saves it, once.
  const rechecks = []
  const request = gatewayFetch(async () => new Response("{}", { headers: { "x-nurel-rev": "36", "x-nurel-model": "qwen36" } }),
    { registry: filename, provider: "nurel", env, recheck: () => rechecks[rechecks.push(syncModels({ filename, env, gatewaysOnly: true })) - 1] })
  for (let count = 0; count < 3; count++) await request(`${gateway.url}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "@main", messages: [] }) })
  assert.equal(rechecks.length, 1, "one answer, one reread")
  await Promise.all(rechecks)
  const main = (await loadRegistry(filename)).providers.nurel.models.main
  assert.deepEqual([main.name, main.context, main.gateway.serves, main.gateway.answered], ["@main · qwen36", 262144, "qwen36", 36])
  assert.deepEqual(await say("msg_2"), ["[NurelCode] @main is now served by qwen36 (was pennyroyal); context 256K, no effort levels, takes images."])
  assert.deepEqual(await say("msg_3"), [], "said once")
})
