import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { doctor, inspectVision } from "../src/endpoints.js"
import { visionIdentity, visionReport, setVision, recordVision } from "../src/vision.js"
import { saveRegistry, loadRegistry, updateRegistry, validateRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const cli = new URL("../src/cli.js", import.meta.url).pathname

function registry() {
  const data = structuredClone(example)
  data.providers.lan.baseURL = "http://vision-fixture.invalid/v1"
  data.providers.lan.models.glm.id = "glm/vision"
  data.providers.lan.models.glm.contextMode = "manual"
  data.providers.lan.parallelSlots = 3
  data.providers.lan.models.glm.slot = 0
  data.providers.lan.models.worker = { ...data.providers.lan.models.glm, slot: 1 }
  Object.assign(data.specialists["code-review"], { model: "lan/worker", enabled: true })
  return data
}

function backend(modalities = { vision: true }) {
  const calls = []
  const transport = async (url, init) => {
    const parsed = new URL(url)
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ path: parsed.pathname, query: parsed.searchParams, body, headers: new Headers(init.headers), method: init.method })
    if (parsed.pathname === "/v1/models") return Response.json({ data: [{ id: "glm/vision" }, { id: "second-model" }] })
    if (parsed.pathname === "/slots") return Response.json([0, 1, 2].map((id) => ({ id, n_ctx: 524288 })))
    if (parsed.pathname === "/props") return Response.json({ modalities })
    if (parsed.pathname === "/api/tags") return Response.json({ models: [{ name: "ollama-vision" }] })
    if (parsed.pathname === "/api/show") return Response.json({ capabilities: ["completion", "tools", "vision"] })
    throw new Error(`Unexpected request ${url}`)
  }
  return { calls, transport }
}

test("doctor detects llama.cpp image input on all slots without enabling it or generating", async () => {
  const data = registry()
  const wire = backend({ vision: true, video: true })
  const results = await doctor(data, false, {}, wire.transport)
  assert.deepEqual(results.map((item) => [item.model, item.ok, item.vision.available]), [["lan/glm", true, true], ["lan/worker", true, true]])
  assert.match(results[0].warning, /image input \(not in use\).*model vision lan\/glm on/)
  const props = wire.calls.filter((item) => item.path === "/props")
  assert.equal(props.length, 1, "Aliases of one loaded model share a metadata read")
  assert.equal(props[0].method, "GET")
  assert.equal(props[0].query.get("model"), "glm/vision")
  assert.equal(props[0].query.get("autoload"), "false")
  const saved = recordVision(data, results)
  assert.equal(saved.providers.lan.models.glm.vision, undefined)
  assert.equal(saved.providers.lan.models.worker.vision, undefined)
  assert.equal(visionReport(saved, "lan/glm").available, true)
  assert.equal(visionReport(saved, "lan/worker").available, true)
  assert.equal(data.providers.lan.models.glm.visionDetected, undefined, "Recording cannot mutate the loaded registry")
})

test("Ollama capabilities detect image input without loading the model", async () => {
  const data = registry()
  data.providers.ollama.baseURL = "http://ollama-fixture.invalid/v1"
  data.providers.ollama.models.vision = { id: "ollama-vision", offered: true, tools: true }
  const wire = backend()
  const results = await doctor(data, false, {}, wire.transport)
  const row = results.find((item) => item.model === "ollama/vision")
  assert.equal(row.vision.available, true)
  assert.equal(row.vision.source, "Ollama /api/show")
  assert.equal(row.optional, true)
  assert.deepEqual(wire.calls.filter((item) => item.path.startsWith("/api/")).map((item) => item.path), ["/api/tags", "/api/show"])
  assert.equal(recordVision(data, results).providers.ollama.models.vision.vision, undefined)
})

test("vision metadata keeps authentication and encodes model routing without autoload", async () => {
  const data = registry()
  data.providers.lan.apiKeyEnv = "VISION_KEY"
  data.providers.lan.models.glm.id = "vendor/model & other#tag"
  const wire = backend()
  const result = await inspectVision(data.providers.lan, data.providers.lan.models.glm, { VISION_KEY: "fixture-secret" }, wire.transport)
  assert.equal(result.available, true)
  assert.equal(wire.calls[0].query.get("model"), "vendor/model & other#tag")
  assert.equal(wire.calls[0].query.get("autoload"), "false")
  assert.equal(wire.calls[0].headers.get("authorization"), "Bearer fixture-secret")
  assert.ok(!JSON.stringify(result).includes("fixture-secret"))
  assert.equal(await inspectVision(data.providers.openrouter, { id: "vendor/vision" }, {}, async () => { throw new Error("Cloud metadata was contacted") }), undefined)
})

test("offered local models get metadata only even when doctor probes active models", async () => {
  const data = registry()
  delete data.providers.lan.models.glm.slot
  data.providers.lan.models.glm.tools = false
  data.specialists["code-review"].enabled = false
  data.providers.lan.models.worker.offered = true
  data.providers.lan.models.second = { id: "second-model", offered: true, tools: true }
  data.providers.openrouter.models.cloud = { id: "vendor/model", offered: true, tools: true }
  const wire = backend()
  const chats = []
  const results = await doctor(data, true, {}, async (url, init) => {
    if (!url.endsWith("/chat/completions")) return wire.transport(url, init)
    const body = JSON.parse(init.body)
    chats.push(body.model)
    const marker = body.messages[0].content.match(/nurel-[a-f0-9-]+/)[0]
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: marker }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  })
  assert.deepEqual(chats, ["glm/vision"])
  assert.deepEqual(results.map((row) => [row.model, row.ok, row.optional ?? false]), [["lan/glm", true, false], ["lan/worker", true, true], ["lan/second", true, true]])
  assert.deepEqual(wire.calls.filter((call) => call.path === "/props").map((call) => call.query.get("model")), ["glm/vision", "second-model"])
})

test("unreachable offered model remains optional and cannot block doctor", async () => {
  const data = registry()
  data.providers.ollama.models.offline = { id: "offline-model", tools: true, offered: true }
  const wire = backend()
  const results = await doctor(data, false, {}, (url, init) => url.includes("11434") ? Promise.reject(new Error("offline")) : wire.transport(url, init))
  assert.deepEqual(results.map((row) => [row.ok, row.optional ?? false]), [[true, false], [true, false], [false, true]])
})

test("unknown and missing modalities are not mistaken for positive vision evidence", async () => {
  for (const modalities of [{}, { vision: "true" }, ["vision"], { video: true }]) {
    const data = registry()
    const wire = backend(modalities)
    const results = await doctor(data, false, {}, wire.transport)
    assert.equal(results[0].ok, true)
    assert.equal(results[0].vision.available, null)
    assert.equal(results[0].warning, undefined)
  }
  const data = registry()
  const observed = await inspectVision(data.providers.lan, data.providers.lan.models.glm, {}, async () => new Response("no props", { status: 404 }))
  assert.equal(observed.available, null)
  assert.match(observed.error, /HTTP 404/)
})

test("explicit false metadata is reported and does not silently disable a configured native model", async () => {
  const data = setVision(registry(), "lan/glm", true)
  const results = await doctor(data, false, {}, backend({ vision: false }).transport)
  assert.equal(results[0].ok, false)
  assert.match(results[0].error, /no image input/)
  assert.equal(results[0].vision.available, false)
  const saved = recordVision(data, results)
  assert.equal(saved.providers.lan.models.glm.vision, true)
  assert.equal(visionReport(saved, "lan/glm").available, false)
})

test("explicit vision control follows upstream aliases but respects endpoint, id, kind and key boundaries", () => {
  const data = registry()
  data.providers.same = structuredClone(data.providers.lan)
  data.providers.same.baseURL = "http://VISION-FIXTURE.invalid/v1/"
  for (const model of Object.values(data.providers.same.models)) delete model.slot
  data.providers.otherpath = { ...structuredClone(data.providers.same), baseURL: "http://vision-fixture.invalid/router/v1" }
  data.providers.otherkey = { ...structuredClone(data.providers.same), apiKeyEnv: "DIFFERENT_KEY" }
  data.providers.otherkind = { ...structuredClone(data.providers.same), kind: "ollama" }
  data.providers.lan.models.second = { id: "second-model", tools: true }
  data.providers.lan.models.unselected = { id: null, tools: true }
  const enabled = setVision(data, "lan/glm", true)
  assert.deepEqual(visionReport(enabled, "lan/glm").aliases, ["lan/glm", "lan/worker", "same/glm", "same/worker"])
  for (const id of ["lan", "same"]) assert.equal(enabled.providers[id].models.worker.vision, true)
  for (const id of ["otherpath", "otherkey", "otherkind"]) assert.equal(enabled.providers[id].models.glm.vision, undefined)
  assert.equal(enabled.providers.lan.models.second.vision, undefined)
  assert.equal(enabled.providers.lan.models.unselected.vision, undefined)
  assert.equal(data.providers.lan.models.glm.vision, undefined)
  const disabled = setVision(enabled, "same/worker", false)
  assert.equal(disabled.providers.lan.models.glm.vision, false)
  assert.equal(disabled.providers.same.models.worker.vision, false)
  assert.throws(() => setVision(data, "lan/unselected", true), /no upstream model ID/)
})

test("manual image input works when metadata is unknown and changes native configuration", () => {
  const data = registry()
  const enabled = setVision(data, "lan/glm", true)
  const config = buildConfig(enabled, "/tmp/vision-registry.json", "/tmp")
  assert.equal(config.provider.lan.models.glm.attachment, true)
  assert.deepEqual(config.provider.lan.models.worker.modalities.input, ["text", "image"])
  assert.doesNotMatch(config.agent.nurel.prompt, /cannot see images|reach you as descriptions/)
  assert.equal(visionReport(enabled, "lan/glm").available, null)
  const disabled = buildConfig(setVision(enabled, "lan/glm", false), "/tmp/vision-registry.json", "/tmp")
  assert.equal(disabled.provider.lan.models.worker.attachment, false)
  assert.deepEqual(disabled.provider.lan.models.glm.modalities.input, ["text"])
})

test("recorded vision evidence cannot attach to a concurrently changed model or endpoint", async () => {
  const original = registry()
  const observations = await doctor(original, false, {}, backend().transport)
  for (const change of [
    (provider) => { provider.baseURL = "http://another.invalid/v1" },
    (provider) => { provider.models.glm.id = "other-model"; provider.models.worker.id = "other-model" },
    (provider) => { provider.apiKeyEnv = "NEW_KEY" },
  ]) {
    const current = structuredClone(original)
    change(current.providers.lan)
    const saved = recordVision(current, observations)
    assert.equal(saved.providers.lan.models.glm.visionDetected, undefined)
    assert.equal(saved.providers.lan.models.worker.visionDetected, undefined)
  }
  const current = structuredClone(original)
  delete current.providers.lan.models.worker
  current.specialists["code-review"].model = "lan/glm"
  current.providers.lan.models.glm.vision = false
  const saved = recordVision(current, observations)
  assert.equal(saved.providers.lan.models.glm.vision, false)
  assert.equal(saved.providers.lan.models.glm.visionDetected.available, true)
})

test("fresh negative or unknown evidence retires positive detection while keeping manual settings", async () => {
  const data = registry()
  const detected = recordVision(data, await doctor(data, false, {}, backend().transport))
  for (const modalities of [{ vision: false }, {}]) {
    const refreshed = recordVision(detected, await doctor(detected, false, {}, backend(modalities).transport))
    assert.equal(visionReport(refreshed, "lan/glm").available, modalities.vision ?? null)
    assert.equal(refreshed.providers.lan.models.glm.vision, undefined)
  }
  detected.providers.lan.baseURL = "http://moved.invalid/v1"
  assert.equal(visionReport(detected, "lan/glm").available, null)
  assert.equal(visionReport(detected, "lan/glm").source, undefined)
})

test("disabling image input refuses active dependent vision helpers atomically", async (t) => {
  const data = setVision(registry(), "lan/glm", true)
  Object.assign(data.specialists["image-to-text"], { enabled: true, model: "lan/worker" })
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-vision-control-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, data)
  const before = await readFile(filename, "utf8")
  await assert.rejects(updateRegistry(filename, (current) => setVision(current, "lan/glm", false), { machine: true }), /deactivate image-to-text first/)
  assert.equal(await readFile(filename, "utf8"), before)
  data.specialists["image-to-text"].enabled = false
  assert.equal(setVision(data, "lan/glm", false).providers.lan.models.worker.vision, false)
})

test("registry rejects malformed image flags and learned metadata", () => {
  for (const vision of ["true", 1, null]) {
    const data = registry()
    data.providers.lan.models.glm.vision = vision
    assert.throws(() => validateRegistry(data), /Invalid vision flag/)
  }
  for (const metadata of [true, [], {}, { available: "true", source: "llama.cpp /props", identity: "x" }, { available: true, source: "guessed", identity: "x" }]) {
    const data = registry()
    data.providers.lan.models.glm.visionDetected = metadata
    assert.throws(() => validateRegistry(data), /Invalid visionDetected/)
  }
  assert.equal(visionIdentity(registry().providers.lan, { id: null }), undefined)
  assert.deepEqual(visionReport(example, "lan/glm"), { model: "lan/glm", enabled: false, available: null, aliases: ["lan/glm"] })
})

test("CLI vision subcommand shows, enables and disables matching aliases with contextual help", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-vision-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, registry())
  const run = (...args) => promisify(execFile)(process.execPath, [cli, "--registry", filename, ...args], { timeout: 15000 })
  const help = await run("model", "vision", "-h")
  assert.match(help.stdout, /model vision PROVIDER\/ALIAS/)
  assert.match(help.stdout, /model vision lan\/glm on/)
  assert.match(help.stdout, /same upstream model/)
  assert.equal(JSON.parse((await run("model", "vision", "lan/glm")).stdout).enabled, false)
  const on = await run("model", "vision", "lan/glm", "on")
  assert.match(on.stdout, /applies it once nothing runs; use a new session/)
  assert.equal((await loadRegistry(filename)).providers.lan.models.worker.vision, true)
  await run("model", "vision", "lan/worker", "off")
  assert.equal((await loadRegistry(filename)).providers.lan.models.glm.vision, false)
  await assert.rejects(run("model", "vision", "lan/glm", "maybe"), /on\|off\|show/)
})
