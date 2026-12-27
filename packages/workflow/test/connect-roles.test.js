import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { loadRegistry, saveRegistry, validateRegistry } from "../src/registry.js"
import { buildConfig } from "../src/config.js"
import { chainChoices, gatewayFor, loadConnectRoles, roleChoiceProblem, roleRows, saveRoleChoice } from "../src/connect-roles.js"
import { KEY, sample, provider, fixture, gatewayRegistry, fakeGateway, folder } from "./fixtures/nurel-gateway.js"
import { cachedConnect } from "../src/nurel-connect.js"

// A gateway that also offers a "fast" role (on swift-small, then glm), which no agent uses.
const withFast = { ...structuredClone(sample), roles: { ...sample.roles, fast: ["swift-small", "glm"] } }

test("each role is listed in NurelCode's order with its chain, its source, what answers it now and its context", async () => {
  const rows = roleRows(await fixture("roles"), withFast)
  assert.deepEqual(rows.map((row) => row.role), ["main", "coder", "reviewer", "fast"], "main, coder and reviewer first, then the gateway's others")
  assert.deepEqual(rows[1], { role: "coder", chain: ["qwen36", "pennyroyal"], source: "operator", active: "qwen36", model: "qwen36-a", context: 262144,
    about: "worker agents: tools and the most parallel streams, not the coordinator's model", tools: true })
  assert.equal(rows[2].model, undefined, "a role answered by the alias itself names no other model")
  assert.deepEqual([rows[3].chain, rows[3].source, rows[3].active, rows[3].context, rows[3].tools], [["swift-small", "glm"], "default", undefined, undefined, false],
    "a role only the connect document has keeps its chain there; no agent uses it, so it needs no tool calls")
  assert.equal(roleRows({ roles: {} }, withFast, new Set(["main", "coder", "reviewer", "fast"]))[3].tools, true, "a role an agent uses needs tool calls")
})

test("a role's chain takes the gateway's models running ones first, refuses those without tool calls for an agents' role", () => {
  const [coder, fast] = roleRows({ roles: {} }, withFast).filter((row) => ["coder", "fast"].includes(row.role))
  const choices = chainChoices(withFast, coder, ["qwen36"])
  assert.ok(!choices.some((choice) => choice.alias === "qwen36"), "a model already in the chain is not offered again")
  assert.deepEqual(choices.filter((choice) => choice.running).map((choice) => choice.alias), ["ornith", "pennyroyal", "pr-262k", "pr-524k", "qwen36-a", "qwen36-b"])
  assert.deepEqual(choices.slice(0, 6).map((choice) => choice.alias), choices.filter((choice) => choice.running).map((choice) => choice.alias), "running ones first")
  const standby = choices.find((choice) => choice.alias === "swift")
  assert.deepEqual([standby.running, standby.state, standby.tools, standby.context], [false, "standby", true, 262144])
  assert.match(standby.reason, /not loaded on the gateway now \(standby\)/)
  assert.deepEqual(choices.at(-1), { alias: "glm", state: "offline", running: false, tools: false, vision: false, context: 524288, reason: choices.at(-1).reason,
    refused: "glm takes no tool calls, which the agents on @coder need" }, "the one without tool calls last, with why")
  assert.equal(chainChoices(withFast, fast).find((choice) => choice.alias === "glm").refused, undefined, "a role no agent uses may take it")
  assert.equal(roleChoiceProblem(withFast, coder, []), "Choose at least one model for @coder, or go back to the gateway's choice")
  assert.equal(roleChoiceProblem(withFast, coder, ["qwen36", "nope"], "nurel (system)"), `nurel (system) offers your key no model named nope; it offers ${sample.models.map((model) => model.alias).join(", ")}`)
  assert.equal(roleChoiceProblem(withFast, coder, ["qwen36", "glm"]), "glm takes no tool calls, which the agents on @coder need; choose models with tool calling")
  assert.equal(roleChoiceProblem(withFast, fast, ["glm"]), undefined)
  assert.equal(roleChoiceProblem(withFast, coder, ["pr-262k", "qwen36"]), undefined)
})

test("a role choice is saved on the fixture gateway for the key, the registry follows at once, and the gateway's choice comes back", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const gateway = await fakeGateway(t)
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  await saveRegistry(filename, validateRegistry(registry))
  const env = { NUREL_CONNECT_KEY: KEY }
  const view = await loadConnectRoles(filename, { env })
  assert.deepEqual([view.providerID, view.name, view.user, view.doc.rev], ["nurel", "nurel (system)", "example-user", 36])
  assert.deepEqual(view.roles.map((row) => [row.role, row.chain.join(","), row.source, row.active, row.tools]),
    [["main", "pennyroyal,qwen36", "operator", "pennyroyal", true], ["coder", "qwen36,pennyroyal", "operator", "qwen36", true], ["reviewer", "ornith,pennyroyal", "operator", "ornith", true]])
  // A chain the gateway cannot serve for agents is refused before anything is sent.
  await assert.rejects(saveRoleChoice(filename, { role: "coder", aliases: ["glm"], env }), /glm takes no tool calls, which the agents on @coder need/)
  await assert.rejects(saveRoleChoice(filename, { role: "coder", aliases: ["nope"], env }), /nurel \(system\) offers your key no model named nope/)
  assert.ok(!gateway.seen.some((request) => request.method === "PUT"), "nothing refused reached the gateway")
  const saved = await saveRoleChoice(filename, { role: "coder", aliases: ["pr-262k", "qwen36"], env })
  assert.deepEqual(JSON.parse(gateway.seen.find((request) => request.method === "PUT").body), { coder: ["pr-262k", "qwen36"] })
  assert.deepEqual([saved.providerID, saved.entry.chain, saved.entry.source, saved.entry.active], ["nurel", ["pr-262k", "qwen36"], "user", "pr-262k"])
  assert.deepEqual(saved.synced.updates.map((update) => [update.alias, update.notes[0]]), [["coder", "now answers with pr-262k (was qwen36)"]], "model sync followed the new document")
  const followed = await loadRegistry(filename)
  assert.deepEqual([followed.providers.nurel.models.coder.name, followed.providers.nurel.models.coder.gateway.serves], ["@coder · pr-262k", "pr-262k"], "the cards' model name follows")
  buildConfig(followed, filename, directory, { NUREL_CONNECT_KEY: "placeholder" })
  assert.deepEqual((await loadConnectRoles(filename, { env })).roles.find((row) => row.role === "coder").source, "user")
  const reset = await saveRoleChoice(filename, { role: "coder", aliases: null, env })
  assert.deepEqual(JSON.parse(gateway.seen.filter((request) => request.method === "PUT")[1].body), { coder: null }, "going back sends null")
  assert.deepEqual([reset.entry.source, reset.entry.active, (await loadRegistry(filename)).providers.nurel.models.coder.name], ["operator", "qwen36", "@coder · qwen36"])
  // The gateway's own refusal reads as gatewayMessage writes it.
  await assert.rejects(loadConnectRoles(filename, { env: { NUREL_CONNECT_KEY: "nk-wrong" } }), /refused the key in NUREL_CONNECT_KEY \(unauthorized: a valid user key is required\)\. Save your key with nurelcode key set NUREL_CONNECT_KEY/)
  await assert.rejects(saveRoleChoice(filename, { role: "coder", aliases: null, env: { NUREL_CONNECT_KEY: "nk-wrong" } }), /refused the key in NUREL_CONNECT_KEY/)
  for (const request of gateway.seen) assert.doesNotMatch(request.body, new RegExp(KEY), "the key never travels in a body")
})

test("a dedicated vision helper can use a ready image reader without tools", async (t) => {
  const filename = path.join(await folder(t), "workflow.json")
  const doc = structuredClone(sample)
  doc.roles.vision = ["sleeping", "reader"]
  doc.models.push(...doc.roles.vision.map((alias) => ({ alias, state: alias === "reader" ? "ready" : "offline",
    context: { window: 65536 }, caps: { tools: false, vision: true } })))
  const gateway = await fakeGateway(t, { doc: () => doc })
  const registry = await gatewayRegistry(doc)
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  registry.specialists.reader = { kind: "vision", enabled: true, model: "nurel/vision", description: "Reads screenshots" }
  await saveRegistry(filename, validateRegistry(registry))
  assert.equal(registry.providers.nurel.models.vision.gateway.serves, "reader")
  const view = await loadConnectRoles(filename, { env: { NUREL_CONNECT_KEY: KEY } })
  const row = view.roles.find((item) => item.role === "vision")
  assert.equal(row.tools, false)
  assert.equal(roleChoiceProblem(view.doc, row, ["reader"]), undefined)
})

test("an agent on another role makes it an agents' role; the gateway is found by name, main or as the only one", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const gateway = await fakeGateway(t, { doc: () => withFast })
  const registry = await gatewayRegistry(withFast)
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  registry.specialists["coder-2"].model = "nurel/fast"
  await saveRegistry(filename, validateRegistry(registry))
  const env = { NUREL_CONNECT_KEY: KEY }
  assert.equal((await loadConnectRoles(filename, { env })).roles.find((row) => row.role === "fast").tools, true)
  await assert.rejects(saveRoleChoice(filename, { role: "fast", aliases: ["glm"], env }), /glm takes no tool calls, which the agents on @fast need/)
  const two = { main: "lan/main", providers: { nurel: provider(), other: provider(), lan: { kind: "openai-compatible" } } }
  assert.throws(() => gatewayFor(two), /Several gateways are set up \(nurel, other\); name one with --provider NAME/)
  assert.equal(gatewayFor(two, "other")[0], "other")
  assert.equal(gatewayFor({ ...two, main: "other/main" })[0], "other")
  assert.throws(() => gatewayFor(two, "lan"), /lan is not a nurel gateway set up here; gateways: nurel, other/)
  assert.throws(() => gatewayFor({ providers: {} }), /No nurel gateway is set up; connect one with nurelcode connect URL/)
})

test("@video is a role of video engines: listed apart from the chat models, ordered for the key, checked against its engines, and the capabilities follow", async (t) => {
  const directory = await folder(t)
  const filename = path.join(directory, "workflow.json")
  const video = [{ model: "ltx-2.5", inputs: { first_frame: true }, seconds: { auto: true }, state: "ready" },
    { model: "fasth3", inputs: { first_frame: true, last_frame: true, references: { images: 9 } }, seconds: { auto: false, default: "5.17" }, state: "ready" }]
  const gateway = await fakeGateway(t, { video })
  const registry = await gatewayRegistry()
  registry.providers.nurel.baseURL = `${gateway.url}/v1`
  await saveRegistry(filename, validateRegistry(registry))
  const env = { NUREL_CONNECT_KEY: KEY }
  const row = (await loadConnectRoles(filename, { env })).roles.find((item) => item.role === "video")
  assert.deepEqual([row.kind, row.chain, row.source, row.active, row.tools, row.available.map((item) => item.alias)], ["video", ["ltx-2.5", "fasth3"], "operator", "ltx-2.5", false, ["ltx-2.5", "fasth3"]],
    "no agent calls tools on it; its names are the engines, which no chat model list holds")
  assert.deepEqual(chainChoices(sample, row, ["fasth3"]), [{ alias: "ltx-2.5", state: "ready", running: true, video: true }], "only video engines are offered, those in the chain left out")
  assert.equal(roleChoiceProblem(sample, row, ["fasth3", "qwen36"], "nurel (system)"), "nurel (system) offers your key no video engine named qwen36; it offers ltx-2.5, fasth3")
  assert.equal(roleChoiceProblem(sample, row, ["fasth3"]), undefined, "one engine is a whole chain")
  assert.equal(roleChoiceProblem(sample, { ...row, available: [] }, ["sora"]), undefined, "without the engines listed, the gateway's refusal names them")
  await assert.rejects(saveRoleChoice(filename, { role: "video", aliases: ["glm"], env }), /offers your key no video engine named glm; it offers ltx-2\.5, fasth3/)
  assert.ok(!gateway.seen.some((request) => request.method === "PUT"), "refused before it is sent")
  const saved = await saveRoleChoice(filename, { role: "video", aliases: ["fasth3", "ltx-2.5"], env })
  assert.deepEqual(JSON.parse(gateway.seen.find((request) => request.method === "PUT").body), { video: ["fasth3", "ltx-2.5"] })
  assert.deepEqual([saved.entry.chain, saved.entry.source, saved.entry.active], [["fasth3", "ltx-2.5"], "user", "fasth3"])
  const provider = (await loadRegistry(filename)).providers.nurel
  assert.deepEqual(cachedConnect(provider, env).media.video.engines.map((engine) => engine.model), ["fasth3", "ltx-2.5"], "the capabilities were read again at once: the key's first engine leads")
  assert.deepEqual([cachedConnect(provider, env).media.video.model, cachedConnect(provider, env).media.video.order, cachedConnect(provider, env).media.video.order_source], ["fasth3", ["fasth3", "ltx-2.5"], "user"])
  assert.deepEqual(Object.keys((await loadRegistry(filename)).providers.nurel.models).filter((alias) => /video|fasth3|ltx/.test(alias)), [], "no video engine becomes a chat model")
  await saveRoleChoice(filename, { role: "video", aliases: null, env })
  assert.deepEqual(cachedConnect(provider, env).media.video.engines.map((engine) => engine.model), ["ltx-2.5", "fasth3"], "back to the operator's order")
})
