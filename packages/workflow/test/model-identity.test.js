import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { validateRegistry, saveRegistry, loadRegistry } from "../src/registry.js"
import { syncModels, describeModelChange } from "../src/model-sync.js"
import { buildConfig } from "../src/config.js"
import { newRegistry } from "../src/endpoint-setup.js"
import { visionIdentity } from "../src/vision.js"
import { thinks, outputBudget } from "../src/output-budget.js"
import { cachedContexts, saveContexts } from "../src/context.js"
import { currentID } from "../src/provider-models.js"
import { effortProfile } from "../src/effort-policy.js"
import { capabilityCard } from "../src/task-profiles.js"
import { learnedModels, readOutcomes, recordOutcomes } from "../src/team-outcomes.js"
import { teamStore } from "../src/team-store.js"
import { generationFetch } from "../src/generation-runtime.js"
import { withNewAgent } from "../src/agent-admin.js"
import { useRuntime } from "../src/engine/index.js"
import modelSyncPlugin from "../src/model-sync-plugin.js"
import { identityText, modelIdentity } from "../src/model-identity.js"
import { servers } from "./fixtures/server-metadata.js"
import { sample, gatewayRegistry, provider as gatewayProvider, KEY } from "./fixtures/nurel-gateway.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

// The team's inference servers swap models under one name and rename the ones they keep. These are
// the stand-ins: the model report's llama.cpp server (Ornith, started with --alias main), an Ollama
// library and the connect kit's gateway document. No request reaches a real model server.

const env = { NUREL_CONNECT_KEY: KEY }
const ORNITH = servers["ornith.invalid"]["/props"]
const PLAIN = servers["m3.invalid"]["/props"].chat_template
// What llama.cpp reports runs (src/model-identity.js): the weights file's full path and a hash of the
// metadata /v1/models gives about its weights.
const ORNITH_ID = "/models/ornith/Ornith-35B-Q8_0.gguf#db2a70e7341223f5"
const FLASHNEXT_ID = "/models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf#4ac81212f03817b1"

// The Ornith llama.cpp server as --alias main, with what its /props says changed.
function llama({ path: weights = ORNITH.model_path, template = ORNITH.chat_template, vision = true, nCtx = 204800, meta = {}, alias = "main" } = {}) {
  const models = structuredClone(servers["ornith.invalid"]["/v1/models"])
  models.data[0].id = alias
  Object.assign(models.data[0].meta, meta)
  return { "/v1/models": models, "/props": { ...structuredClone(ORNITH), model_path: weights, chat_template: template, modalities: { vision, audio: false },
    default_generation_settings: { ...structuredClone(ORNITH.default_generation_settings), n_ctx: nCtx } } }
}

// A fetch answering from routes by path, at any host.
const serve = (routes) => async (url) => {
  const body = routes()[new URL(url).pathname]
  return body === undefined ? new Response("not found", { status: 404 }) : Response.json(body)
}

async function folder(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-identity-")))
  removeLast(t, directory)
  return directory
}

// Main on the llama.cpp server's alias, a reviewer on it too, and the vision helper reading images
// with it; with everything NurelCode learned about Ornith there.
async function local() {
  const provider = { kind: "openai-compatible", baseURL: "http://ornith.invalid/v1", contextSource: "llama.cpp", models: {} }
  const model = { id: "main", tools: true, vision: true, context: 204800, outputMode: "server", serverOutput: 32768, strengths: ["review"],
    reasoningDetected: { source: "probe reply" }, thinking: { source: "llama.cpp" },
    thinkingDialect: { thinks: true, control: "chat_template_kwargs.enable_thinking", tried: { "chat_template_kwargs.enable_thinking": "off" }, observed: { baseURL: provider.baseURL, id: "main" } } }
  model.visionDetected = { available: true, source: "llama.cpp /props", identity: visionIdentity(provider, model) }
  const registry = await newRegistry()
  registry.providers.llama = { ...provider, models: { main: model } }
  registry.main = "llama/main"
  registry.specialists["image-to-text"] = { ...registry.specialists["image-to-text"], enabled: true, model: "llama/main" }
  registry.specialists["code-review"] = { ...registry.specialists["code-review"], enabled: true, model: "llama/main" }
  return validateRegistry(registry)
}

const launches = (registry, filename) => buildConfig(registry, filename, path.dirname(filename), env)

test("a llama.cpp server restarted on other weights under the same URL and alias is another model: what was learned goes, and images go elsewhere", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, await local())
  const server = { routes: llama() }
  // The first check records what runs under the name; it is no change to say or back up.
  const first = await syncModels({ filename, fetch: serve(() => server.routes) })
  assert.deepEqual([first.updates, first.recorded.length], [[], 1])
  assert.deepEqual((await loadRegistry(filename)).providers.llama.models.main.served, { identity: ORNITH_ID, thinks: true, vision: true })
  assert.deepEqual((await readdir(directory)).filter((name) => ["backups", "model-changes.jsonl"].includes(name)), [], "no backup, no change log")
  // The server is restarted on Flashnext's weights, still answering as main at the same URL.
  server.routes = llama({ path: "/models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf", template: PLAIN, vision: false, nCtx: 131072, meta: { n_params: 30000000000, size: 18000000000 } })
  const result = await syncModels({ filename, fetch: serve(() => server.routes) })
  assert.equal(result.updates.length, 1)
  assert.equal(describeModelChange(result.updates[0]), "llama/main now runs /models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf under the same name (was /models/ornith/Ornith-35B-Q8_0.gguf); code-review and image-to-text follow it"
    + " (strengths review dropped: new model); what NurelCode learned about the previous model was dropped, and main hears of it with its next message."
    + " Its image input is off, and image-to-text is set aside: images go to main's own model or a description.")
  const saved = await loadRegistry(filename)
  const model = saved.providers.llama.models.main
  assert.deepEqual(model, { id: "main", tools: true, vision: false, context: 131072, outputMode: "server", contextFrom: "llama.cpp /props (per slot)",
    served: { identity: FLASHNEXT_ID, thinks: false, vision: false, replaced: ORNITH_ID },
    visionDetected: { available: false, source: "llama.cpp /props", identity: visionIdentity(saved.providers.llama, model) } })
  assert.equal(thinks(model, saved.providers.llama), undefined, "Ornith's reasoning says nothing of Flashnext")
  assert.deepEqual([saved.specialists["image-to-text"].enabled, saved.specialists["code-review"].enabled, saved.main], [false, true, "llama/main"])
  assert.ok((await readdir(path.join(directory, "backups"))).length === 1, "backed up like every registry edit")
  const log = (await readFile(path.join(directory, "model-changes.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual([log.at(-1).change, log.at(-1).identity], ["replaced", { from: ORNITH_ID, to: FLASHNEXT_ID }])
  launches(saved, filename)
})

test("two weights files of one name are two models: another folder or other weights in place is a replacement, and the launch cache keeps neither's context for the other", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, await local())
  // Two servers' worth of weights, both called model.gguf, thinking and reading images alike.
  const ornith = { path: "/models/ornith/model.gguf", meta: { n_params: 35000000000, size: 37000000000 }, nCtx: 409600 }
  const deepseek = { path: "/models/deepseek/model.gguf", meta: { n_params: 30000000000, size: 18000000000 }, nCtx: 65536 }
  const server = { routes: llama(ornith) }
  await syncModels({ filename, fetch: serve(() => server.routes) })
  const first = await loadRegistry(filename)
  // A launch read 409,600 tokens for it.
  const cache = path.join(directory, "contexts.json")
  await saveContexts(cache, first, [{ model: "llama/main", context: 409600, source: "llama.cpp /props (per slot)" }])
  server.routes = llama(deepseek)
  const result = await syncModels({ filename, fetch: serve(() => server.routes) })
  assert.equal(result.updates.length, 1, "another model is a change")
  const saved = await loadRegistry(filename)
  const model = saved.providers.llama.models.main
  // What a probe and a reply showed about Ornith, its thinking cap and the strengths the user gave it
  // go; DeepSeek's own chat template says it thinks.
  assert.deepEqual([model.reasoningDetected, model.thinkingDialect, model.thinking, model.serverOutput, model.strengths], [{ source: "llama.cpp chat template" }, undefined, undefined, undefined, undefined])
  assert.deepEqual(result.updates[0].strengthsDropped, ["review"], "a file called model.gguf names no family the strengths could stay with")
  assert.deepEqual([...await cachedContexts(cache, saved)], [], "DeepSeek starts from its own allocation")
  assert.equal(saved.providers.llama.models.main.context, 65536)
  assert.match(describeModelChange(result.updates[0]), /^llama\/main now runs \/models\/deepseek\/model\.gguf under the same name \(was \/models\/ornith\/model\.gguf\)/)
  assert.deepEqual([model.served.identity, model.served.replaced], ["/models/deepseek/model.gguf#4ac81212f03817b1", "/models/ornith/model.gguf#db2a70e7341223f5"])
  // Other weights copied over the same file: the same path, other metadata.
  server.routes = llama({ ...ornith, path: "/models/deepseek/model.gguf" })
  const inPlace = await syncModels({ filename, fetch: serve(() => server.routes) })
  assert.equal(describeModelChange(inPlace.updates[0]).split(";")[0],
    "llama/main now runs /models/deepseek/model.gguf (weights db2a70e7) under the same name (was /models/deepseek/model.gguf (weights 4ac81212))")
  assert.equal(inPlace.updates[0].replaced, true)
})

test("the same weights file under a new llama.cpp alias is the same model renamed: what was learned stays", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, await local())
  const weights = { path: "/models/ornith/model.gguf", meta: { n_params: 35000000000, size: 37000000000 } }
  const server = { routes: llama(weights) }
  await syncModels({ filename, fetch: serve(() => server.routes) })
  server.routes = llama({ ...weights, alias: "ornith" })
  const result = await syncModels({ filename, fetch: serve(() => server.routes) })
  assert.equal(describeModelChange(result.updates[0]), "llama now serves main as ornith: the same model (/models/ornith/model.gguf); code-review and image-to-text follow it, and what NurelCode learned about it still applies.")
  const model = (await loadRegistry(filename)).providers.llama.models.main
  assert.deepEqual([model.id, model.served.identity, model.served.replaced, model.reasoningDetected, model.thinkingDialect.observed.id, model.strengths, model.serverOutput],
    ["ornith", "/models/ornith/model.gguf#db2a70e7341223f5", undefined, { source: "probe reply" }, "ornith", ["review"], 32768])
})

test("a model that loses thinking or image input keeps what still applies and drops the rest; thinking found again is recorded", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const registry = await local()
  registry.providers.llama.models.main.served = { identity: ORNITH_ID, thinks: true, vision: true }
  await saveRegistry(filename, registry)
  // The same weights, restarted with a template that renders no thinking and without its projector.
  const server = { routes: llama({ template: PLAIN, vision: false }) }
  const lost = await syncModels({ filename, fetch: serve(() => server.routes) })
  assert.equal(describeModelChange(lost.updates[0]), "llama/main no longer thinks and no longer takes images, as its server says; code-review and image-to-text follow it;"
    + " its thinking budget and settings follow from its next request once nothing runs, and main hears of it. Its image input is off, and image-to-text is set aside: images go to main's own model or a description.")
  const saved = (await loadRegistry(filename)).providers.llama.models.main
  assert.deepEqual([saved.reasoningDetected, saved.thinkingDialect, saved.thinking, saved.vision, saved.visionDetected.available], [undefined, undefined, undefined, false, false])
  assert.deepEqual([saved.strengths, saved.serverOutput, saved.served], [["review"], 32768, { identity: ORNITH_ID, thinks: false, vision: false }], "the same model keeps what still applies")
  assert.equal((await loadRegistry(filename)).specialists["image-to-text"].enabled, false)
  launches(await loadRegistry(filename), filename)
  server.routes = llama({ vision: false })
  await syncModels({ filename, fetch: serve(() => server.routes) })
  const back = await loadRegistry(filename)
  assert.deepEqual(back.providers.llama.models.main.reasoningDetected, { source: "llama.cpp chat template" })
  assert.equal(thinks(back.providers.llama.models.main, back.providers.llama), true)

  // A gateway model that no longer thinks: what a reply showed and the levels it published go,
  // although the same alias still serves the role.
  const gateway = await gatewayRegistry(sample)
  const reasoned = structuredClone(sample)
  reasoned.models.find((model) => model.alias === "pennyroyal").caps.reasoning = { default: true, efforts: ["low", "high"], defaultEffort: "high" }
  const before = await gatewayRegistry(reasoned)
  before.providers.nurel.models.main.reasoningDetected = { source: "reasoning in a reply" }
  await saveRegistry(filename, before)
  const plain = await syncModels({ filename, env, fetch: async (url) => new URL(url).pathname === "/nurel/v1/connect" ? Response.json(sample) : new Response("{}", { status: 404 }) })
  const main = (await loadRegistry(filename)).providers.nurel.models.main
  assert.deepEqual([main.gateway.serves, main.reasoningDetected, main.effort, main.gateway.reasoning], ["pennyroyal", undefined, undefined, undefined])
  assert.equal(thinks(main, gateway.providers.nurel), undefined)
  // @main's chain holds models that publish no effort levels, so the role never had any to remove; pennyroyal's go.
  assert.match(plain.updates.map(describeModelChange).join("\n"), /nurel\/main \(@main\): no longer said to think\.\nnurel\/pennyroyal: no longer said to think; effort levels removed/)
})

test("a shrinking context window is recorded with the output limit the gateway publishes now", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, await gatewayRegistry(sample))
  const smaller = structuredClone(sample)
  smaller.models.find((model) => model.alias === "pennyroyal").context = { window: 131072 }
  await syncModels({ filename, env, fetch: async (url) => new URL(url).pathname === "/nurel/v1/connect" ? Response.json(smaller) : new Response("{}", { status: 404 }) })
  const saved = await loadRegistry(filename)
  for (const name of ["main", "pennyroyal"]) {
    const model = saved.providers.nurel.models[name]
    assert.deepEqual([model.context, model.serverOutput], [131072, undefined], `${name} keeps no output limit larger than its window`)
    assert.equal(outputBudget({ ...model, generation: { thinkingTokens: "server" } }, "coordinator", saved.providers.nurel).maxTokens, 131072 - 2622, "the room follows the window")
  }
})

test("a launch never starts another model on the context its cache kept for the one that ran under the name", async (t) => {
  const directory = await folder(t)
  const registry = await local()
  registry.providers.llama.models.main.served = { identity: ORNITH_ID }
  // A launch read 409,600 tokens for Ornith there.
  const cache = path.join(directory, "contexts.json")
  await saveContexts(cache, registry, [{ model: "llama/main", context: 409600, source: "llama.cpp /props (per slot)" }])
  const swapped = structuredClone(registry)
  swapped.providers.llama.models.main.served = { identity: FLASHNEXT_ID, replaced: ORNITH_ID }
  swapped.providers.llama.models.main.context = 131072
  assert.deepEqual([...await cachedContexts(cache, swapped)], [])
  assert.equal(swapped.providers.llama.models.main.context, 131072)
  assert.deepEqual([...await cachedContexts(cache, registry)], ["llama/main"], "the same model still starts from its cached allocation")
})

test("the registry takes only the served records and rename trails model sync writes", async () => {
  const registry = await local()
  const refuse = (change, pattern) => {
    const next = structuredClone(registry)
    change(next.providers.llama.models.main)
    assert.throws(() => validateRegistry(next), pattern)
  }
  refuse((model) => { model.served = { identity: "" } }, /Invalid served record for llama\/main/)
  refuse((model) => { model.served = { identity: "Ornith.gguf", weights: "/models" } }, /Invalid served record/)
  refuse((model) => { model.served = { family: "Qwen 3" } }, /Invalid served record/)
  refuse((model) => { model.served = { thinks: "yes" } }, /Invalid served record/)
  refuse((model) => { model.formerly = ["Swift"] }, /Invalid formerly for llama\/main/)
  refuse((model) => { model.formerly = ["a", "b", "c", "d", "e"] }, /Invalid formerly/)
  const kept = structuredClone(registry)
  Object.assign(kept.providers.llama.models.main, { served: { identity: "Ornith-35B-Q8_0.gguf", family: "qwen3", thinks: true, vision: false, replaced: "digest:aaaaaaaaaaaaaaaa" }, formerly: ["swift"] })
  validateRegistry(kept)
})

test("an Ollama tag pulled again (another digest) is another model under the same name", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const provider = { kind: "ollama", baseURL: "http://ollama.invalid:11434/v1", models: {} }
  const model = { id: "qwen3:8b", tools: true, vision: true, reasoningDetected: { source: "Ollama /api/show" }, effort: { levels: ["none", "low", "high"], transport: "openai", source: "ollama" } }
  model.visionDetected = { available: true, source: "Ollama /api/show", identity: visionIdentity(provider, model) }
  const registry = await newRegistry()
  registry.providers.ollama = { ...provider, models: { qwen: model } }
  registry.main = "ollama/qwen"
  await saveRegistry(filename, validateRegistry(registry))
  const library = { digest: "a".repeat(64) }
  const tags = async (url) => new URL(url).pathname === "/api/tags"
    ? Response.json({ models: [{ name: "qwen3:8b", model: "qwen3:8b", digest: library.digest, details: { family: "qwen3", parameter_size: "8.2B" } }] }) : new Response("", { status: 404 })
  assert.equal((await syncModels({ filename, fetch: tags })).recorded.length, 1)
  assert.deepEqual((await loadRegistry(filename)).providers.ollama.models.qwen.served, { identity: "digest:aaaaaaaaaaaaaaaa", family: "qwen3" })
  library.digest = `sha256:${"b".repeat(64)}`
  const result = await syncModels({ filename, fetch: tags })
  assert.match(describeModelChange(result.updates[0]), /^ollama\/qwen now runs the build with digest bbbbbbbbbbbbbbbb under the same name \(was the build with digest aaaaaaaaaaaaaaaa\)/)
  const saved = (await loadRegistry(filename)).providers.ollama.models.qwen
  assert.deepEqual(saved, { id: "qwen3:8b", tools: true, vision: true, served: { identity: "digest:bbbbbbbbbbbbbbbb", family: "qwen3", replaced: "digest:aaaaaaaaaaaaaaaa" } },
    "its thinking, effort levels and image evidence are read again from the new build")
  launches(await loadRegistry(filename), filename)
})

// The connect kit's document with aliases renamed: { from: { alias, display } }, in its roles too.
function renamed(changes, doc = sample) {
  const next = structuredClone(doc)
  next.rev += 1
  next.models = next.models.map((model) => changes[model.alias] ? { ...model, ...changes[model.alias] } : model)
  next.roles = Object.fromEntries(Object.entries(next.roles).map(([role, chain]) => [role, chain.map((alias) => changes[alias]?.alias ?? alias)]))
  return next
}

const gatewaySync = (filename, doc) => syncModels({ filename, env, fetch: async (url) => new URL(url).pathname === "/nurel/v1/connect" ? Response.json(doc) : new Response("{}", { status: 404 }) })

test("a gateway alias renamed under the same display name moves its registry entry, and main, agents and council members follow", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const before = renamed({ swift: { display: "Swift 1.2" } })
  const registry = await withNewAgent(await gatewayRegistry(before), { name: "second-look", model: "nurel/swift", role: "reviewer", description: "Second look on Swift" })
  registry.council = { members: { skeptic: { enabled: true, description: "Skeptical verifier", model: "nurel/swift" } } }
  Object.assign(registry.providers.nurel.models.swift, { strengths: ["review"], reasoningDetected: { source: "reasoning in a reply" } })
  assert.deepEqual(registry.providers.nurel.models.swift.served, { identity: "Swift 1.2" })
  await saveRegistry(filename, validateRegistry(registry))
  const result = await gatewaySync(filename, renamed({ swift: { alias: "swift-2", display: "Swift 1.2" } }, before))
  const update = result.updates.find((item) => item.renamed)
  assert.equal(describeModelChange(update), "nurel/swift-2: renamed from swift: the same model, which second-look and council member skeptic follow. Running sessions follow it from their next request.")
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers.nurel.models.swift, undefined, "no agent is left on a name that is gone")
  assert.deepEqual([saved.specialists["second-look"].model, saved.council.members.skeptic.model], ["nurel/swift-2", "nurel/swift-2"])
  const model = saved.providers.nurel.models["swift-2"]
  assert.deepEqual([model.id, model.formerly, model.strengths, model.reasoningDetected, model.served], ["swift-2", ["swift"], ["review"], { source: "reasoning in a reply" }, { identity: "Swift 1.2" }],
    "what NurelCode learned about it still applies")
  // A session launched before the rename names swift: its requests go to swift-2.
  assert.equal(currentID(saved, "nurel", { swift: "swift" }, "swift"), "swift-2")
  assert.ok((await readdir(path.join(directory, "backups"))).length >= 1)
  launches(saved, filename)
})

test("a gateway alias renamed without a display name is followed when one new alias has everything it had, and stays offline when that is not clear", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const registry = await withNewAgent(await gatewayRegistry(sample), { name: "quick-look", model: "nurel/qwen27b", role: "reviewer", description: "Quick look" })
  registry.main = "nurel/qwen27b"
  await saveRegistry(filename, validateRegistry(registry))
  await gatewaySync(filename, renamed({ qwen27b: { alias: "qwen27b-v2", display: "qwen27b-v2" } }))
  const saved = await loadRegistry(filename)
  assert.deepEqual([saved.main, saved.specialists["quick-look"].model, saved.providers.nurel.models.qwen27b, saved.providers.nurel.models["qwen27b-v2"].formerly],
    ["nurel/qwen27b-v2", "nurel/qwen27b-v2", undefined, ["qwen27b"]])
  launches(saved, filename)
  // swift and swift-b had exactly the same; one new alias could be either, so neither is followed:
  // what is on them stays, offline, answered by its role, and the notice says so.
  const two = await withNewAgent(await gatewayRegistry(sample), { name: "fast-look", model: "nurel/swift", role: "reviewer", description: "Fast look" })
  await saveRegistry(filename, validateRegistry(two))
  const doc = structuredClone(sample)
  doc.models = [...doc.models.filter((model) => !["swift", "swift-b"].includes(model.alias)), { ...structuredClone(doc.models.find((model) => model.alias === "swift")), alias: "swift-c", display: "swift-c" }]
  const unclear = await gatewaySync(filename, doc)
  const kept = await loadRegistry(filename)
  assert.deepEqual([kept.specialists["fast-look"].model, kept.providers.nurel.models.swift.gateway.state, kept.providers.nurel.models["swift-b"]], ["nurel/swift", "offline", undefined])
  assert.match(unclear.updates.map(describeModelChange).join("\n"), /nurel\/swift: the gateway no longer offers it to your key; kept as offline because it is in use: move what uses it to a role/)
  launches(kept, filename)
})

test("outcomes and tuning belong to the model that ran: another model under the name, or serving the role, gets none of them", async (t) => {
  const workspace = await folder(t)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  // Five coding tasks ended on Ornith, as llama.cpp reported it then.
  const frozen = snapshot("coder")
  frozen.model.provider.models.writer.served = { identity: "Ornith-35B-Q8_0.gguf" }
  for (let index = 0; index < 5; index++) {
    const task = await store.createTask({ coordinator, title: `Task ${index}`, prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40),
      snapshot: { ...frozen, work: { kind: "implement", profile: "focused", by: "main", tier: "T1", domain: null, effort: { level: null } } } })
    await store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  }
  assert.equal(await recordOutcomes(store), 5)
  const outcomes = await readOutcomes(store)
  assert.deepEqual([...new Set(outcomes.map((outcome) => outcome.identity))], ["Ornith-35B-Q8_0.gguf"], "each outcome names what ran")
  const registry = validateRegistry({ ...await newRegistry(), main: "lan/main", providers: { lan: { kind: "openai-compatible", baseURL: "http://fixture.invalid:8090/v1", models: {
    main: { id: "main", tools: true, context: 131072 }, writer: { id: "fixture-model", tools: true, context: 524288, served: { identity: "Ornith-35B-Q8_0.gguf" } } } } },
    specialists: { coder: { kind: "agent", role: "coder", enabled: true, model: "lan/writer", description: "Writes code", steps: 32 } } })
  const record = (current) => capabilityCard(current, learnedModels(outcomes, current)).find((line) => line.startsWith("- lan/writer"))
  assert.match(record(registry), /focused: 5 tasks, median 0 min, 0 review rounds, 0% succeeded/)
  // The same server answers as fixture-model with DeepSeek's weights now: Ornith's record is not its.
  const swapped = structuredClone(registry)
  swapped.providers.lan.models.writer.served = { identity: "DeepSeek-V4-Flash-Q4_K_M.gguf", replaced: "Ornith-35B-Q8_0.gguf" }
  assert.doesNotMatch(record(swapped), /focused:/)
  // Outcomes recorded before identities count for the model the name has, until another takes it.
  const legacy = outcomes.map(({ identity, ...outcome }) => ({ ...outcome, usage: [] }))
  assert.match(capabilityCard(registry, learnedModels(legacy, registry)).find((line) => line.startsWith("- lan/writer")), /focused: 5 tasks/)
  assert.doesNotMatch(capabilityCard(swapped, learnedModels(legacy, swapped)).find((line) => line.startsWith("- lan/writer")), /focused:/)

  // A gateway role's record is its serving model's: @coder served by pennyroyal now has none of qwen36's.
  const gateway = await gatewayRegistry(sample)
  const roleFrozen = { reference: "nurel/coder", alias: "coder", provider: { ...gateway.providers.nurel, models: { coder: gateway.providers.nurel.models.coder } } }
  const roleOutcomes = outcomes.map((outcome) => ({ ...outcome, model: "nurel/coder", identity: roleFrozen.provider.models.coder.gateway.serves }))
  assert.equal(roleFrozen.provider.models.coder.gateway.serves, "qwen36")
  const card = (current) => capabilityCard(current, learnedModels(roleOutcomes, current)).find((line) => line.startsWith("- nurel/coder"))
  assert.match(card(gateway), /focused: 5 tasks/)
  const switched = structuredClone(gateway)
  Object.assign(switched.providers.nurel.models.coder.gateway, { serves: "pennyroyal" })
  switched.providers.nurel.models.coder.served = { replaced: "qwen36" }
  assert.doesNotMatch(card(switched), /focused:/)

  // Tuning overlays are kept by the same identity (src/model-identity.js modelIdentity): another model
  // under the name has another, a renamed one keeps its own.
  const lan = registry.providers.lan
  assert.equal(modelIdentity(lan, registry.providers.lan.models.writer), "Ornith-35B-Q8_0.gguf")
  assert.equal(modelIdentity(lan, swapped.providers.lan.models.writer), "DeepSeek-V4-Flash-Q4_K_M.gguf")
  assert.equal(modelIdentity(lan, { ...registry.providers.lan.models.writer, id: "ornith-renamed" }), "Ornith-35B-Q8_0.gguf")
})

test("the tool-call syntax a reply may write and the effort levels follow what runs, never a name another model took", async () => {
  const DSML = '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>'
  const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }]
  // A llama.cpp alias still called glm-5.3 while DeepSeek's weights run under it.
  const provider = { kind: "openai-compatible", baseURL: "http://glm.invalid/v1", contextSource: "llama.cpp", models: {} }
  const model = { id: "glm-5.3", tools: true, served: { identity: "DeepSeek-V4-Flash-Q4_K_M.gguf", replaced: "GLM-5.3-Q4_K_M.gguf" } }
  const registry = { providers: { lan: { ...provider, models: { glm: model } } } }
  const reply = async (markupName) => {
    const fetcher = generationFetch(async () => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: DSML }, finish_reason: "stop" }] }),
      { "lan/glm": { toolMarkup: true } }, { markupName })
    const response = await fetcher("http://glm.invalid/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": "nurel" },
      body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "list" }], tools }) })
    return (await response.json()).choices[0]
  }
  const recovered = await reply(async (reference) => identityText(registry.providers.lan, registry.providers[reference.split("/")[0]].models.glm))
  assert.deepEqual([recovered.finish_reason, recovered.message.tool_calls?.[0]?.function.name], ["tool_calls", "bash"], "DeepSeek's own syntax is read")
  // GLM's effort levels are not offered to DeepSeek; DeepSeek V4's are.
  assert.deepEqual(effortProfile(provider, model)?.levels, ["off", "high", "max"])
  assert.equal(effortProfile(provider, { id: "glm-5.3", tools: true })?.levels.join(), "low,high,max", "the name alone still says GLM where nothing else is known")
  // A gateway role respects published capabilities (never fabricating GLM levels when unpublished),
  // while a direct gateway glm alias keeps the family fallback.
  const gateway = gatewayProvider({ models: { main: { id: "@main", gateway: { role: "main", serves: "glm", state: "ready", streams: 1 } }, glm: { id: "glm", gateway: { state: "ready", streams: 1 } } } })
  assert.equal(effortProfile(gateway, gateway.models.main), undefined)
  assert.deepEqual(effortProfile(gateway, gateway.models.glm)?.levels, ["low", "high", "max"])
  assert.equal(effortProfile(gateway, { ...gateway.models.main, gateway: { ...gateway.models.main.gateway, serves: "flashnext" } }), undefined)
})

test("main hears once, on its next message, that another model runs under a name it uses, or that a model changed type", async (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, await local())
  const hooks = await modelSyncPlugin({ directory, client: { tui: { async showToast() {} } } }, { registry: filename, workspace: directory, coordinator: "nurel", chatAgents: [], intervalMs: 3600000 })
  t.after(() => hooks.dispose())
  const say = async (id) => {
    const output = { message: { id, sessionID: "ses_main", role: "user", agent: "nurel" }, parts: [{ type: "text", text: "go on" }] }
    await hooks["chat.message"]({ sessionID: "ses_main", agent: "nurel", messageID: id }, output)
    return output.parts.slice(1).map((part) => part.text)
  }
  assert.deepEqual(await say("msg_1"), [])
  // The first record of what runs under the name is no change to tell.
  await syncModels({ filename, fetch: serve(() => llama()) })
  assert.deepEqual(await say("msg_2"), [])
  const routes = llama({ path: "/models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf", template: PLAIN, vision: false, nCtx: 131072 })
  await syncModels({ filename, fetch: serve(() => routes) })
  // The same note carries tune mode's suggestion for the model new to the team, so main hears of the swap once.
  assert.deepEqual(await say("msg_2b"), ["[NurelCode] llama/main now runs /models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf (was /models/ornith/Ornith-35B-Q8_0.gguf); context 128K, thinking unknown, no image input, no effort levels. Tuning is suggested for /models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf (another model now runs as llama/main (/models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf, was /models/ornith/Ornith-35B-Q8_0.gguf)). The user runs it with nurelcode tune; mention it if it bears on the work."])
  assert.deepEqual(await say("msg_3"), [], "said once")
  const narrower = llama({ path: "/models/flashnext/Flashnext-30B-A3B-Q4_K_M.gguf", template: PLAIN, vision: false, nCtx: 65536 })
  await syncModels({ filename, fetch: serve(() => narrower) })
  assert.deepEqual(await say("msg_4"), ["[NurelCode] llama/main changed: context 64K (was context 128K)."])
})
