import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { readCatalog, filterCatalog, importCatalogModel, catalogCommand, catalogProvider, updateRouting, refreshCatalog, FALLBACK_OUTPUT } from "../src/catalog.js"
import { loadRegistry, saveRegistry, updateRegistry, validateRegistry, modelCost } from "../src/registry.js"
import { buildConfig, keyNotes } from "../src/config.js"
import { offerModel, addAgent, selectModel } from "../src/agents.js"
import { syncContext } from "../src/context.js"
import { effortProfile, effortOptions } from "../src/effort-policy.js"
import { keyStore } from "../src/keys.js"
import { doctor } from "../src/endpoints.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
function registry() {
  const value = structuredClone(example)
  value.providers.lan.models.glm = { id: "local-main", tools: true, context: 524288, contextMode: "manual", output: 32768 }
  return value
}
function model(id, fields = {}) {
  return { id, name: id, context_length: 131072, pricing: { prompt: "0", completion: "0", request: "0" },
    supported_parameters: ["tools", "reasoning"], architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    top_provider: { context_length: 131072, max_completion_tokens: 4096 }, ...fields }
}
function catalog(rows, calls = []) {
  return async (url, options) => {
    calls.push({ url, options })
    return Response.json({ data: rows })
  }
}
async function workspace(t, value = registry()) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-catalog-"))
  removeLast(t, directory)
  const filename = path.join(directory, "registry.json")
  if (value) await saveRegistry(filename, value)
  return { directory, filename }
}

test("public catalog preserves capabilities and prices without forwarding credentials or probing models", async () => {
  const calls = []
  const rows = await readCatalog(catalogProvider(registry()), catalog([model("vendor/model:free")], calls))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/models")
  assert.equal(calls[0].options.method, "GET")
  assert.equal(calls[0].options.headers.Authorization, undefined)
  assert.equal(calls[0].options.body, undefined)
  assert.equal(calls[0].options.redirect, "error")
  assert.equal(rows[0].context_length, 131072)
  assert.equal(rows[0].free, true)
  assert.equal(rows[0].tools, true)
  assert.equal(rows[0].vision, true)
  assert.equal(rows[0].reasoning, true)
  assert.deepEqual(rows[0].pricePerMillion, { input: 0, output: 0 })
  assert.deepEqual(rows[0].pricing, model("x").pricing)
})

test("free classification rejects missing, invalid and paid fees; prices convert per token to per million", async () => {
  const prices = [undefined, null, "", " ", "NaN", "Infinity", "-1", "0x0", "1e-999", false, 0, "0.0000025"]
  const rows = await readCatalog(undefined, catalog(prices.map((prompt, index) => model(`vendor/${index}:free`, { pricing: { prompt, completion: "0" } }))))
  assert.ok(rows.every((row) => !row.free), "the :free suffix is not a substitute for zero pricing")
  assert.equal(rows.at(-1).pricePerMillion.input, 2.5)
  const fees = await readCatalog(undefined, catalog([model("request-fee", { pricing: { prompt: "0", completion: "0", request: "0.01" } }),
    model("image-fee", { pricing: { prompt: "0", completion: "0", image: "0.01" } }),
    model("zero", { pricing: { prompt: "0e-6", completion: "0.0" } })]))
  assert.deepEqual(fees.map((row) => row.free), [false, false, true])
})

test("combined filters use advertised data and apply limit after filtering and sorting", async () => {
  const rows = await readCatalog(undefined, catalog([
    model("vendor/paid", { name: "Qwen Paid", pricing: { prompt: "0.000001", completion: "0.000002" } }),
    model("vendor/small", { name: "Qwen Small", context_length: 32768 }),
    model("vendor/no-tools", { name: "Qwen No Tools", supported_parameters: ["reasoning"] }),
    model("vendor/large", { name: "Qwen Large", context_length: 262144 }),
    model("vendor/medium", { name: "Qwen Medium", context_length: 131072 }),
  ]))
  const filtered = filterCatalog(rows, { free: true, tools: true, vision: true, reasoning: true, context: "131072", search: "QWEN", sort: "context", limit: "1" })
  assert.equal(filtered.total, 2)
  assert.deepEqual(filtered.models.map((row) => row.id), ["vendor/large"])
  assert.equal(rows[0].id, "vendor/paid", "sorting does not mutate the source catalog")
  assert.equal(filterCatalog(rows, { sort: "price" }).models.at(-1).id, "vendor/paid")
  for (const options of [{ limit: "0" }, { limit: "1.5" }, { limit: "1001" }, { context: "-1" }, { context: "NaN" }, { sort: "bogus" }])
    assert.throws(() => filterCatalog(rows, options), /--limit|--context|--sort/)
})

test("missing capability metadata stays unknown rather than inferring capabilities from a name", async () => {
  const rows = await readCatalog(undefined, catalog([{ id: "vision-thinking-tools:free", context_length: null }]))
  assert.equal(rows[0].free, false)
  assert.equal(rows[0].tools, false)
  assert.equal(rows[0].vision, false)
  assert.equal(rows[0].reasoning, false)
  assert.equal(rows[0].context_length, null)
  assert.deepEqual(rows[0].pricePerMillion, { input: null, output: null })
})

test("catalog rejects malformed inventory and HTTP errors without disclosing response bodies", async () => {
  await assert.rejects(readCatalog(undefined, async () => Response.json({ models: [] })), /no data array/)
  await assert.rejects(readCatalog(undefined, catalog([{}])), /without an ID/)
  await assert.rejects(readCatalog(undefined, async () => new Response("sensitive-provider-message", { status: 401 })), (error) => {
    assert.match(error.message, /HTTP 401/)
    assert.doesNotMatch(error.message, /sensitive-provider-message/)
    return true
  })
})

test("explicit import preserves local-only launch, main, agents, advertised metadata and bounded output", async () => {
  const original = registry()
  const [row] = await readCatalog(undefined, catalog([model("vendor/remote:free")]))
  const imported = importCatalogModel(original, "openrouter", row, "cloud")
  assert.equal(imported.main, original.main)
  assert.deepEqual(imported.specialists, original.specialists)
  assert.deepEqual(original.providers.openrouter.models, {})
  const selected = imported.providers.openrouter.models.cloud
  assert.equal(selected.id, "vendor/remote:free")
  assert.equal(selected.context, 131072)
  assert.equal(selected.contextMode, "manual")
  assert.equal(selected.output, 4096)
  assert.equal(selected.offered, undefined)
  assert.deepEqual(selected.catalog.supported_parameters, row.supported_parameters)
  assert.deepEqual(selected.catalog.pricing, row.pricing)
  assert.equal(buildConfig(imported, "/tmp/registry", "/tmp/work", {}).provider.openrouter, undefined, "unused import requires no key and changes no launch provider")
  assert.deepEqual(buildConfig(imported, "/tmp/registry", "/tmp/work", {}), buildConfig(original, "/tmp/registry", "/tmp/work", {}), "an inactive import leaves the entire local harness configuration unchanged")
  assert.throws(() => importCatalogModel(imported, "openrouter", row, "cloud"), /already exists/)
  for (const alias of ["", "../escape", "Wrong", "__proto__", "a".repeat(49)])
    assert.throws(() => importCatalogModel(original, "openrouter", row, alias), /--alias/)
})

test("offered and selected imports route through existing provider/config and context mechanisms", async () => {
  const [row] = await readCatalog(undefined, catalog([model("vendor/model-with/slashes:free")]))
  const imported = importCatalogModel(registry(), "openrouter", row, "cloud", { offered: true })
  assert.equal(buildConfig(imported, "/tmp/r", "/tmp/w", {}).provider.openrouter, undefined)
  const config = buildConfig(imported, "/tmp/r", "/tmp/w", { OPENROUTER_API_KEY: "fixture-only-secret" })
  assert.equal(config.provider.openrouter.npm, "@openrouter/ai-sdk-provider")
  assert.equal(config.provider.openrouter.models.cloud.id, row.id)
  assert.equal(config.provider.openrouter.models.cloud.limit.context, 131072)
  assert.equal(config.provider.openrouter.models.cloud.limit.output, 4096)
  assert.equal(config.provider.openrouter.models.cloud.attachment, true)
  assert.equal(config.provider.openrouter.options.apiKey, "{env:OPENROUTER_API_KEY}")
  assert.ok(!JSON.stringify(config).includes("fixture-only-secret"))
  const context = await syncContext(imported, "openrouter", {}, async () => { assert.fail("catalog context is configured, not a local allocation probe") })
  assert.equal(context[0].context, 131072)
  const selected = selectModel(imported, "openrouter/cloud")
  assert.equal(buildConfig(selected, "/tmp/r", "/tmp/w", { OPENROUTER_API_KEY: "fixture" }).model, "openrouter/cloud")
  const assigned = await addAgent(imported, "cloud-review", { model: "openrouter/cloud", disabled: true })
  assert.equal(assigned.specialists["cloud-review"].model, "openrouter/cloud")
  assert.equal(offerModel(imported, "openrouter/cloud", false).providers.openrouter.models.cloud.offered, undefined)
})

// The catalogue as OpenRouter served it, trimmed (test/fixtures/openrouter-models.json).
const served = JSON.parse(await readFile(new URL("./fixtures/openrouter-models.json", import.meta.url), "utf8"))

test("an OpenRouter agent added by its id takes the catalogue's limits, and the plain default only when the catalogue cannot say", async () => {
  const asked = []
  const listing = async (url, init) => {
    asked.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") })
    return Response.json(served)
  }
  const add = (id, transport) => addAgent(example, "cloud-review", { url: "https://openrouter.ai", "provider-kind": "openrouter", model: id, disabled: true }, transport)
    .then((registry) => registry.providers["cloud-review"].models.model)
  const listed = await add("qwen/qwen4-35b-a3b", listing)
  assert.deepEqual([listed.context, listed.contextMode, listed.output, listed.outputMode], [1048576, "manual", 65536, "manual"], "the top provider's completion maximum, not 8192")
  assert.equal(listed.catalog.top_provider.max_completion_tokens, 65536, "kept for catalog refresh")
  assert.deepEqual(asked, [{ url: "https://openrouter.ai/api/v1/models", authorization: null }], "one keyless read of the catalogue")
  // A routing variant takes its base model's limits, as catalog import does.
  assert.equal((await add("qwen/qwen4-35b-a3b:nitro", listing)).output, 65536)
  for (const [label, id, transport] of [["the catalogue unreadable", "qwen/qwen4-35b-a3b", async () => new Response("down", { status: 503 })],
    ["offline", "qwen/qwen4-35b-a3b", async () => { throw new TypeError("fetch failed") }], ["not listed", "vendor/unlisted", listing]]) {
    const fallback = await add(id, transport)
    assert.deepEqual([fallback.context, fallback.output, fallback.contextMode, fallback.catalog], [32768, 8192, undefined, undefined], label)
  }
  // Another server kind reads no catalogue.
  await addAgent(example, "local-review", { url: "http://127.0.0.1:9/v1", model: "local", disabled: true }, async () => assert.fail("no catalogue read"))
})

test("a fresh installation can select an imported cloud main without discovering a LAN server", async () => {
  const [row] = await readCatalog(undefined, catalog([model("vendor/free")]))
  const imported = importCatalogModel(example, "openrouter", row, "cloud")
  const selected = selectModel(imported, "openrouter/cloud")
  const config = buildConfig(selected, "/tmp/registry", "/tmp/work", { OPENROUTER_API_KEY: "fixture" })
  assert.equal(config.model, "openrouter/cloud")
  assert.deepEqual(Object.keys(config.provider), ["openrouter"])
  assert.equal(imported.main, "lan/glm", "selection was explicit")
})

test("imports respect top-provider context/output and refuse unusable or non-chat entries", async () => {
  const rows = await readCatalog(undefined, catalog([
    model("bounded", { top_provider: { context_length: 8192, max_completion_tokens: 16384 } }),
    model("no-tools", { supported_parameters: [], top_provider: {} }),
    model("bad-context", { context_length: 0 }),
    model("image-output", { architecture: { input_modalities: ["text"], output_modalities: ["image"] } }),
    model("tiny-context", { top_provider: { context_length: 1 } }),
  ]))
  const bounded = importCatalogModel(registry(), "openrouter", rows[0], "cloud").providers.openrouter.models.cloud
  assert.equal(bounded.context, 8192)
  assert.equal(bounded.output, 4096, "the output budget must leave input headroom")
  assert.equal(importCatalogModel(registry(), "openrouter", rows[1], "cloud").providers.openrouter.models.cloud.tools, false)
  assert.throws(() => importCatalogModel(registry(), "openrouter", rows[1], "cloud", { offered: true }), /tool calling/)
  assert.throws(() => importCatalogModel(registry(), "openrouter", rows[2], "cloud"), /context limit/)
  assert.throws(() => importCatalogModel(registry(), "openrouter", rows[3], "cloud"), /text\/chat models/)
  assert.throws(() => importCatalogModel(registry(), "openrouter", rows[4], "cloud"), /input\/output context/)
})

// A trimmed snapshot of the live catalogue (test/fixtures/openrouter-models.json): real limits and prices.
const snapshot = JSON.parse(await readFile(new URL("./fixtures/openrouter-models.json", import.meta.url), "utf8")).data

test("imports take the top provider's completion maximum and the prices reach the runtime as cost per million tokens", async () => {
  const rows = await readCatalog(undefined, catalog(snapshot))
  const imported = (id) => importCatalogModel(registry(), "openrouter", rows.find((row) => row.id === id), "cloud", { offered: true })
  const large = imported("openai/gpt-6.2-astra-pro")
  assert.equal(large.providers.openrouter.models.cloud.output, 128000, "a 128000-token maximum is no longer cut to 8192")
  assert.equal(imported("liquid/lfm-3-1.7b").providers.openrouter.models.cloud.output, 8192)
  assert.equal(importCatalogModel(registry(), "openrouter", model("no-maximum", { context_length: 262144, top_provider: {} }), "cloud").providers.openrouter.models.cloud.output, FALLBACK_OUTPUT)
  const config = buildConfig(large, "/tmp/r", "/tmp/w", { OPENROUTER_API_KEY: "fixture" }).provider.openrouter.models.cloud
  assert.equal(config.limit.output, 128000)
  assert.deepEqual(config.cost, { input: 8, output: 40, cache_read: 0.4, cache_write: 10 })
  const qwen = buildConfig(imported("qwen/qwen4-35b-a3b"), "/tmp/r", "/tmp/w", { OPENROUTER_API_KEY: "fixture" }).provider.openrouter.models.cloud
  assert.deepEqual(qwen.cost, { input: 0.06, output: 0.36, cache_read: 0.003 })
  assert.deepEqual(buildConfig(imported("~recursive/flint-latest:free"), "/tmp/r", "/tmp/w", { OPENROUTER_API_KEY: "fixture" }).provider.openrouter.models.cloud.cost,
    { input: 0, output: 0 }, "a free model costs a real zero")
  // A router's "-1" price varies by the model it picks: unknown, so the runtime keeps no cost.
  const router = { ...model("router"), pricing: { prompt: "-1", completion: "-1" } }
  assert.equal(modelCost(importCatalogModel(registry(), "openrouter", router, "cloud").providers.openrouter.models.cloud), undefined)
  assert.equal(modelCost({ id: "local" }), undefined, "a model without catalogue prices has no cost")
})

test("a routing variant imports on its base model's metadata, keeps its suffix in requests and passes doctor", async (t) => {
  const { filename } = await workspace(t)
  const listing = catalog(snapshot)
  for (const [id, alias] of [["qwen/qwen4-35b-a3b:nitro", "fast"], ["mistralai/mistral-medium-3-5:online", "online"], ["openai/gpt-6.2-astra-pro:floor", "cheap"]])
    assert.equal((await catalogCommand(filename, "openrouter", id, { alias }, {}, listing)).id, id)
  const saved = await loadRegistry(filename)
  const fast = saved.providers.openrouter.models.fast
  assert.equal(fast.id, "qwen/qwen4-35b-a3b:nitro")
  assert.equal(fast.name, "Qwen: Qwen4 35B A3B (nitro)")
  assert.equal(fast.output, 65536)
  assert.deepEqual(fast.catalog.pricing, snapshot.find((row) => row.id === "qwen/qwen4-35b-a3b").pricing)
  assert.deepEqual(fast.effort.levels, ["xhigh", "high", "low", "none"])
  // A variant the catalogue lists as its own entry is taken as listed; an unknown base is still refused.
  await catalogCommand(filename, "openrouter", "~recursive/flint-latest:free", { alias: "flint" }, {}, listing)
  assert.equal((await loadRegistry(filename)).providers.openrouter.models.flint.name, snapshot.find((row) => row.id === "~recursive/flint-latest:free").name)
  await assert.rejects(catalogCommand(filename, "openrouter", "vendor/missing:nitro", { alias: "missing" }, {}, listing), /not advertised/)
  const selected = selectModel(saved, "openrouter/fast")
  assert.equal(buildConfig(selected, filename, path.dirname(filename), { OPENROUTER_API_KEY: "fixture" }).provider.openrouter.models.fast.id, "qwen/qwen4-35b-a3b:nitro")
  const results = await doctor(selected, false, { OPENROUTER_API_KEY: "fixture" }, listing)
  assert.deepEqual(results.filter((item) => item.model.startsWith("openrouter/")).map((item) => [item.model, item.ok, item.error]), [["openrouter/fast", true, undefined]])
})

test("provider routing and fallbacks are validated and reach every request option of the model", async () => {
  const [row] = await readCatalog(undefined, catalog([model("vendor/remote")]))
  const imported = importCatalogModel(registry(), "openrouter", row, "cloud", { offered: true })
  const provider = updateRouting(imported, "openrouter", { "data-collection": "deny", zdr: "on", "provider-sort": "price" })
  const routed = updateRouting(provider, "openrouter/cloud", { order: "anthropic, deepinfra/turbo", "allow-fallbacks": "off", "provider-sort": "throughput",
    "max-price": "prompt=3,completion=15", fallbacks: "vendor/second,vendor/third" })
  assert.deepEqual(routed.providers.openrouter.routing, { data_collection: "deny", zdr: true, sort: "price" })
  const options = buildConfig(routed, "/tmp/r", "/tmp/w", { OPENROUTER_API_KEY: "fixture" }).provider.openrouter.models.cloud.options
  assert.deepEqual(options.provider, { data_collection: "deny", zdr: true, sort: "throughput", order: ["anthropic", "deepinfra/turbo"], allow_fallbacks: false, max_price: { prompt: 3, completion: 15 } })
  assert.deepEqual(options.models, ["vendor/remote", "vendor/second", "vendor/third"])
  const cleared = updateRouting(updateRouting(routed, "openrouter", { "data-collection": "default", zdr: "default", "provider-sort": "default" }), "openrouter/cloud",
    { order: "default", "allow-fallbacks": "default", "provider-sort": "default", "max-price": "default", fallbacks: "default" })
  assert.equal(cleared.providers.openrouter.routing, undefined)
  assert.deepEqual(cleared.providers.openrouter.models.cloud, imported.providers.openrouter.models.cloud, "default removes every field it set")
  for (const [target, values, reason] of [["openrouter", { fallbacks: "vendor/x" }, /one model/], ["lan", { zdr: "on" }, /not an OpenRouter/], ["openrouter/none", { zdr: "on" }, /Unknown model/],
    ["openrouter", {}, /Name what to set/], ["openrouter", { zdr: "maybe" }, /routing.zdr/], ["openrouter", { "provider-sort": "cheapest" }, /routing.sort/],
    ["openrouter", { "data-collection": "never" }, /data_collection/], ["openrouter", { order: "Bad Name!" }, /routing.order/], ["openrouter", { "max-price": "prompt=-1" }, /max_price/],
    ["openrouter", { "max-price": "tokens=1" }, /max_price/], ["openrouter/cloud", { fallbacks: "vendor/remote" }, /fallbacks/], ["openrouter/cloud", { fallbacks: "," }, /fallbacks/]])
    assert.throws(() => updateRouting(imported, target, values), reason, `${target} ${JSON.stringify(values)}`)
  assert.throws(() => validateRegistry({ ...registry(), providers: { ...registry().providers, lan: { ...registry().providers.lan, routing: { zdr: true } } } }), /only an openrouter provider/)
})

test("routing set and show work from the command line", async (t) => {
  const { filename } = await workspace(t, importCatalogModel(registry(), "openrouter", (await readCatalog(undefined, catalog([model("vendor/remote")])))[0], "cloud"))
  const cli = (...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "--registry", filename, ...args], { stdio: ["ignore", "pipe", "pipe"] })
    const output = { stdout: "", stderr: "" }
    child.stdout.on("data", (chunk) => { output.stdout += chunk })
    child.stderr.on("data", (chunk) => { output.stderr += chunk })
    child.once("close", (code) => resolve({ code, ...output }))
  })
  const set = await cli("routing", "set", "openrouter/cloud", "--only", "anthropic", "--fallbacks", "vendor/second")
  assert.equal(set.code, 0, set.stderr)
  assert.deepEqual((await loadRegistry(filename)).providers.openrouter.models.cloud.routing, { only: ["anthropic"] })
  assert.deepEqual(JSON.parse((await cli("routing", "show", "openrouter/cloud")).stdout)[0].models.cloud, { id: "vendor/remote", provider: { only: ["anthropic"] }, models: ["vendor/remote", "vendor/second"] })
  const refused = await cli("routing", "set", "openrouter/cloud", "--zdr", "sometimes")
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /routing.zdr/)
  assert.match((await cli("agents", "--zdr", "on")).stderr, /applies to routing/)
})

test("refresh brings imported aliases to the catalogue and warns of retired or vanished models", async (t) => {
  const { filename, directory } = await workspace(t)
  // Imported a while ago: the old 8192 cap, older prices and levels, a model since withdrawn.
  const old = (id, fields) => ({ ...snapshot.find((row) => row.id === id), ...fields })
  const before = catalog([old("openai/gpt-6.2-astra-pro", { top_provider: { context_length: 1050000, max_completion_tokens: 8192 }, pricing: { prompt: "0.00001", completion: "0.00005" } }),
    old("mistralai/mistral-medium-3-5", { expiration_date: null }), old("qwen/qwen4-35b-a3b", { reasoning: { supported_efforts: ["high"] } }), model("vendor/withdrawn")])
  for (const [id, alias] of [["openai/gpt-6.2-astra-pro", "astra"], ["mistralai/mistral-medium-3-5", "medium"], ["qwen/qwen4-35b-a3b:nitro", "fast"], ["vendor/withdrawn", "gone"]])
    await catalogCommand(filename, "openrouter", id, { alias }, {}, before)
  // An effort profile the user set by hand stays theirs.
  await updateRegistry(filename, (current) => { current.providers.openrouter.models.medium.effort = { transport: "openai", levels: ["high", "low"] }; return current }, { machine: true })
  const calls = []
  const result = await refreshCatalog(filename, "openrouter", catalog(snapshot, calls), Date.parse("2026-12-04"))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.headers.Authorization, undefined, "the public catalogue gets no key")
  assert.deepEqual(result.updated.map((item) => [item.model, item.changes]), [
    ["openrouter/astra", ["output 8192 → 128000", "prices"]],
    ["openrouter/fast", ["effort xhigh, high, low, none"]],
  ])
  assert.deepEqual(result.warnings, [
    "openrouter/medium: OpenRouter retires mistralai/mistral-medium-3-5 on 2027-01-31; import a successor before then and move what uses it.",
    "openrouter/gone: OpenRouter no longer lists vendor/withdrawn, so its requests will fail; import another (nurelcode catalog openrouter --search NAME) and move what uses it.",
  ])
  const saved = await loadRegistry(filename)
  assert.equal(saved.providers.openrouter.models.astra.output, 128000)
  assert.deepEqual(modelCost(saved.providers.openrouter.models.astra), { input: 8, output: 40, cache_read: 0.4, cache_write: 10 })
  assert.equal(saved.providers.openrouter.models.fast.id, "qwen/qwen4-35b-a3b:nitro", "a variant keeps its suffix")
  assert.deepEqual(saved.providers.openrouter.models.medium.effort, { transport: "openai", levels: ["high", "low"] })
  assert.equal(saved.providers.openrouter.models.medium.catalog.expiration_date, "2027-01-31")
  assert.equal(saved.providers.openrouter.models.gone.id, "vendor/withdrawn", "a vanished model is left as it was")
  assert.equal((await readdir(path.join(directory, "backups"))).filter((name) => name.includes("catalog-refresh")).length, 1)
  // A second refresh finds nothing to change, so it backs nothing up.
  assert.deepEqual((await refreshCatalog(filename, "openrouter", catalog(snapshot), Date.parse("2027-02-01"))).updated, [])
  assert.match((await refreshCatalog(filename, "openrouter", catalog(snapshot), Date.parse("2027-02-01"))).warnings[0], /OpenRouter retired mistralai/)
  assert.equal((await readdir(path.join(directory, "backups"))).filter((name) => name.includes("catalog-refresh")).length, 1)
})

test("refresh keeps a context or output set by hand, says so, and --reset takes the catalogue's", async (t) => {
  const { filename } = await workspace(t)
  await catalogCommand(filename, "openrouter", "vendor/long", { alias: "long" }, {}, catalog([model("vendor/long")]))
  // The user lowered the context by hand; the output is still the one the catalogue gave.
  await updateRegistry(filename, (current) => { current.providers.openrouter.models.long.context = 65536; return current }, { machine: true })
  const now = catalog([model("vendor/long", { context_length: 262144, top_provider: { context_length: 262144, max_completion_tokens: 8192 } })])
  const result = await refreshCatalog(filename, "openrouter", now)
  assert.deepEqual(result.updated.map((item) => item.changes), [["output 4096 → 8192"]])
  assert.deepEqual(result.kept, [{ model: "openrouter/long", id: "vendor/long", kept: ["context 65536 (the catalogue's: 262144)"] }])
  const kept = (await loadRegistry(filename)).providers.openrouter.models.long
  assert.deepEqual([kept.context, kept.contextMode, kept.output], [65536, "manual", 8192])
  // The next refresh compares with the catalogue's value saved now, and still finds the hand's.
  assert.deepEqual((await refreshCatalog(filename, "openrouter", now)).kept.map((item) => item.kept), [["context 65536 (the catalogue's: 262144)"]])
  const reset = await refreshCatalog(filename, "openrouter", now, Date.now(), { reset: true })
  assert.deepEqual(reset.updated.map((item) => item.changes), [["context 65536 → 262144"]])
  assert.deepEqual(reset.kept, [])
  assert.equal((await loadRegistry(filename)).providers.openrouter.models.long.context, 262144)
})

test("an offered cloud model without its key is skipped while a local main remains usable", async () => {
  const [row] = await readCatalog(undefined, catalog([model("optional-cloud")]))
  const local = registry()
  const imported = importCatalogModel(local, "openrouter", row, "cloud", { offered: true })
  assert.deepEqual(buildConfig(imported, "/tmp/registry.json", "/tmp", {}), buildConfig(local, "/tmp/registry.json", "/tmp", {}))
  assert.deepEqual(keyNotes(imported, {}).map((note) => note.text), ["OPENROUTER_API_KEY is not set on this machine: offered model openrouter/cloud sits out of this session."])
  assert.deepEqual(keyNotes(imported, { OPENROUTER_API_KEY: "fixture-key" }), [])
  assert.equal(buildConfig(imported, "/tmp/registry.json", "/tmp", { OPENROUTER_API_KEY: "fixture-key" }).provider.openrouter.models.cloud.id, "optional-cloud")
  assert.equal(imported.providers.openrouter.models.cloud.offered, true, "skipping does not remove the user's setting")
  // A keyless main starts as it is and waits for its key; a keyless agent sits out.
  assert.equal(buildConfig(selectModel(imported, "openrouter/cloud"), "/tmp/registry.json", "/tmp", {}).model, "openrouter/cloud")
  imported.specialists["code-review"] = { ...imported.specialists["code-review"], enabled: true, model: "openrouter/cloud" }
  assert.deepEqual(buildConfig(imported, "/tmp/registry.json", "/tmp", {}).agent["code-review"], { disable: true })
  assert.deepEqual(keyNotes(imported, {}).map((note) => note.text), ["OPENROUTER_API_KEY is not set on this machine: code-review sits out of this session."],
    "an enabled specialist is required, not an optional listing")
})

test("effort profiles use explicitly advertised levels and exclude disable for mandatory reasoning", async () => {
  const rows = await readCatalog(undefined, catalog([
    model("levels", { reasoning: { supported_efforts: ["high", "medium", "none"], default_effort: "medium", mandatory: true } }),
    model("all", { reasoning: { supported_efforts: null, default_effort: "low" } }),
    model("missing", { reasoning: { supports_max_tokens: true } }),
    model("malformed", { reasoning: { supported_efforts: ["default", null] } }),
  ]))
  const imported = importCatalogModel(registry(), "openrouter", rows[0], "cloud")
  const selected = imported.providers.openrouter.models.cloud
  const profile = effortProfile(imported.providers.openrouter, selected)
  assert.deepEqual(profile.levels, ["high", "medium"])
  assert.equal(profile.default, "medium")
  assert.deepEqual(effortOptions(profile, "high"), { reasoning: { effort: "high" } })
  assert.deepEqual(selected.catalog.reasoning, rows[0].reasoningOptions)
  assert.ok(importCatalogModel(registry(), "openrouter", rows[1], "cloud").providers.openrouter.models.cloud.effort.levels.includes("none"))
  for (const row of rows.slice(2)) assert.equal(importCatalogModel(registry(), "openrouter", row, "cloud").providers.openrouter.models.cloud.effort, undefined)
})

test("browsing before init needs neither registry nor key; import requires an existing registry", async (t) => {
  const { filename } = await workspace(t, null)
  const calls = []
  const result = await catalogCommand(filename, "openrouter", undefined, { free: true, tools: true }, {}, catalog([model("vendor/free")], calls))
  assert.equal(result.total, 1)
  assert.equal(calls.length, 1)
  await assert.rejects(readFile(filename), { code: "ENOENT" })
  await assert.rejects(catalogCommand(filename, "openrouter", "vendor/free", { alias: "cloud" }, {}, catalog([])), { code: "ENOENT" })
})

test("import adds a default provider to old registries without credentials or activation", async (t) => {
  const value = registry()
  delete value.providers.openrouter
  const { filename } = await workspace(t, value)
  const calls = []
  const result = await catalogCommand(filename, "openrouter", "vendor/free", { alias: "cloud" }, {}, catalog([model("vendor/free")], calls))
  const saved = await loadRegistry(filename)
  assert.equal(result.model, "openrouter/cloud")
  assert.equal(result.offered, false)
  assert.equal(saved.providers.openrouter.apiKeyEnv, "OPENROUTER_API_KEY")
  assert.deepEqual(saved.providers.lan, value.providers.lan)
  assert.deepEqual(saved.specialists, value.specialists)
  assert.equal(saved.main, value.main)
  assert.equal(calls.length, 1)
})

test("offer requires a key but metadata requests never forward it or persist its value", async (t) => {
  const { filename } = await workspace(t)
  const calls = []
  await assert.rejects(catalogCommand(filename, "openrouter", "vendor/free", { alias: "cloud", offer: true }, { XDG_CONFIG_HOME: path.dirname(filename), NURELCODE_KEY_STORE: "file" }, catalog([], calls)), /Set OPENROUTER_API_KEY/)
  assert.equal(calls.length, 0)
  const result = await catalogCommand(filename, "openrouter", "vendor/free", { alias: "cloud", offer: true }, { OPENROUTER_API_KEY: "fixture-secret" }, catalog([model("vendor/free")], calls))
  assert.equal(result.offered, true)
  assert.equal(calls[0].options.headers.Authorization, undefined)
  assert.ok(!(await readFile(filename, "utf8")).includes("fixture-secret"))
})

test("import preserves concurrent unrelated edits and rejects endpoint changes or alias replacement atomically", async (t) => {
  const { filename } = await workspace(t)
  const result = await catalogCommand(filename, "openrouter", "vendor/free", { alias: "cloud" }, {}, async (...args) => {
    await updateRegistry(filename, (current) => { current.providers.lan.models.glm.name = "concurrent edit"; return current }, { machine: true })
    return catalog([model("vendor/free")])(...args)
  })
  assert.equal(result.model, "openrouter/cloud")
  assert.equal((await loadRegistry(filename)).providers.lan.models.glm.name, "concurrent edit")
  const before = await readFile(filename, "utf8")
  await assert.rejects(catalogCommand(filename, "openrouter", "vendor/free", { alias: "cloud" }, {}, catalog([model("vendor/free")])), /already exists/)
  assert.equal(await readFile(filename, "utf8"), before)
  await assert.rejects(catalogCommand(filename, "openrouter", "vendor/free", { alias: "second" }, {}, async (...args) => {
    await updateRegistry(filename, (current) => { current.providers.openrouter.baseURL = "https://other.invalid/v1"; return current }, { machine: true })
    return catalog([model("vendor/free")])(...args)
  }), /provider changed/)
  assert.equal((await loadRegistry(filename)).providers.openrouter.models.second, undefined)
})

test("invalid catalog options fail before any network call or registry edit", async (t) => {
  const { filename } = await workspace(t)
  const before = await readFile(filename, "utf8")
  for (const [id, options] of [[undefined, { limit: "0" }], [undefined, { offer: true }], ["vendor/free", {}], ["vendor/free", { alias: "cloud", free: true }]])
    await assert.rejects(catalogCommand(filename, "openrouter", id, options, {}, async () => { assert.fail("invalid options must not fetch") }))
  await assert.rejects(catalogCommand(filename, "lan", undefined, {}, {}, async () => { assert.fail("wrong provider must not fetch") }), /not an OpenRouter/)
  assert.equal(await readFile(filename, "utf8"), before)
})

test("custom OpenRouter provider destinations and key names survive import", async (t) => {
  const value = registry()
  value.providers.cloud = { kind: "openrouter", baseURL: "https://proxy.invalid/api/v1", apiKeyEnv: "CLOUD_KEY", models: {} }
  const { filename } = await workspace(t, value)
  const calls = []
  await catalogCommand(filename, "cloud", "vendor/free", { alias: "cloud" }, {}, catalog([model("vendor/free")], calls))
  assert.equal(calls[0].url, "https://proxy.invalid/api/v1/models")
  assert.equal((await loadRegistry(filename)).providers.cloud.apiKeyEnv, "CLOUD_KEY")
  await assert.rejects(catalogCommand(filename, "unknown", undefined, {}, {}, catalog([])), /Unknown OpenRouter/)
})

test("catalog root/provider/import CLI help works without a registry and includes actionable examples", async () => {
  for (const args of [["catalog", "-h"], ["catalog", "openrouter", "-h"], ["catalog", "openrouter", "import", "-h"]]) {
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "--registry", "/nonexistent/registry.json", ...args], { stdio: ["ignore", "pipe", "pipe"] })
      let output = ""
      let errors = ""
      child.stdout.on("data", (chunk) => { output += chunk })
      child.stderr.on("data", (chunk) => { errors += chunk })
      child.once("close", (code) => resolve({ code, output, errors }))
    })
    assert.equal(result.code, 0, result.errors)
    assert.match(result.output, /--alias/)
    assert.match(result.output, /nurelcode catalog openrouter import/)
  }
})

Array.of("first-import", "custom-provider").forEach((mode) => test(`offering a catalog model loads the effective saved key without forwarding it: ${mode}`, async (t) => {
  const value = registry()
  delete value.providers.openrouter
  const target = mode === "first-import" ? "openrouter" : "custom-router"
  const key = mode === "first-import" ? "OPENROUTER_API_KEY" : "CUSTOM_CATALOG_KEY"
  if (mode === "custom-provider") value.providers[target] = { kind: "openrouter", baseURL: "https://catalog.invalid/v1", apiKeyEnv: key, models: {} }
  const setup = await workspace(t, value)
  const env = { XDG_CONFIG_HOME: setup.directory, NURELCODE_KEY_STORE: "file" }
  await keyStore({ platform: "linux", env }).set(key, "private-catalog-dummy")
  const calls = []
  const result = await catalogCommand(setup.filename, target, "vendor/free", { alias: "saved", offer: true }, env,
    catalog([model("vendor/free")], calls))
  assert.equal(result.offered, true)
  assert.equal(env[key], "private-catalog-dummy")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.headers.Authorization, undefined, "public catalog metadata never gets the key")
  assert.equal(calls[0].options.body, undefined)
  const saved = await loadRegistry(setup.filename)
  assert.equal(saved.providers[target].apiKeyEnv, key)
  assert.equal(saved.providers[target].models.saved.offered, true)
  assert.doesNotMatch(await readFile(setup.filename, "utf8"), /private-catalog-dummy/)
  assert.equal(buildConfig(saved, setup.filename, setup.directory, env).provider[target].options.apiKey, `{env:${key}}`)
}))
