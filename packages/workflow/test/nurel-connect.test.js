import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { validateRegistry } from "../src/registry.js"
import { buildConfig, keyNotes } from "../src/config.js"
import { newRegistry, addEndpoint, readEndpoint } from "../src/endpoint-setup.js"
import { teamPolicy, teamRoster, equivalentModels } from "../src/team-config.js"
import { placeAgent } from "../src/slots.js"
import { claimSlots } from "../src/lease.js"
import { discover } from "../src/endpoints.js"
import { agentHealth } from "../src/agent-proposals.js"
import { connectModels, gatewayConnection, gatewayCounts, gatewayHello, readConnect, readRoles, roleImages, roleServing, roleSwitchNote, setRoleChoice, GATEWAY_KEY } from "../src/nurel-connect.js"
import { KEY, ROOT, sample, provider, changed, gatewayRegistry, fakeGateway, thinkingView } from "./fixtures/nurel-gateway.js"
import { providerTimeouts } from "../src/engine/index.js"

test("authenticated gateway metadata requests keep one agent identity through cached reads and role changes", async (t) => {
  const gateway = await fakeGateway(t)
  const connection = { ...provider(), baseURL: `${gateway.url}/v1` }
  const env = { [GATEWAY_KEY]: KEY }
  await gatewayHello(gateway.url)
  const first = await readConnect(connection, env)
  assert.equal(await readConnect(connection, env), first, "a conditional read keeps the cached document")
  await readRoles(connection, env)
  await setRoleChoice(connection, "coder", ["pennyroyal", "qwen36"], env)
  await setRoleChoice(connection, "coder", null, env)
  const metadata = gateway.seen.filter((request) => request.authorization)
  assert.deepEqual(metadata.map((request) => `${request.method} ${request.url}`), [
    "GET /nurel/v1/connect?view=thinking", "GET /nurel/v1/connect?view=thinking", "GET /nurel/v1/roles", "PUT /nurel/v1/roles", "PUT /nurel/v1/roles",
  ])
  assert.ok(metadata.every((request) => typeof request.agent === "string" && request.agent.length > 0 && request.agent.length <= 128), "each authenticated request names its agent")
  assert.equal(new Set(metadata.map((request) => request.agent)).size, 1, "the controller keeps its identity across routes and methods")
  assert.doesNotMatch(metadata[0].agent, new RegExp(KEY), "the identity never contains the key")
  assert.equal(gateway.seen[0].authorization, undefined, "hello needs no key")
})

test("an unchanged connect document reads as a 304 where fetch counts it a redirect, and a redirect never takes the key elsewhere", async (t) => {
  const gateway = await fakeGateway(t)
  const connection = { ...provider(), baseURL: `${gateway.url}/v1` }
  const env = { [GATEWAY_KEY]: KEY }
  // The runtime's fetch (Bun's) refuses any 3xx, a 304 among them, when asked for redirect: "error".
  const bunLike = (url, init) => fetch(url, init).then((response) => {
    if (init.redirect === "error" && response.status >= 300 && response.status < 400) throw new TypeError(`UnexpectedRedirect fetching "${url}"`)
    return response
  })
  const first = await readConnect(connection, env, bunLike)
  assert.equal(await readConnect(connection, env, bunLike), first, "the 304 keeps the document read before")
  assert.deepEqual(gateway.seen.filter((request) => request.url === "/nurel/v1/connect?view=thinking").length, 2)
  const moved = await fakeGateway(t)
  const elsewhere = { ...provider(), baseURL: `${moved.url}/v1` }
  const redirecting = (url, init) => init.redirect === "manual" ? new Response(null, { status: 307, headers: { location: `${gateway.url}/nurel/v1/roles` } }) : fetch(url, init)
  await assert.rejects(readRoles(elsewhere, env, redirecting), (error) => error.status === 307 && /redirects roles elsewhere; NurelCode does not send your key on to another address/.test(error.message))
})

test("the connect document becomes the gateway's models: roles first with the budget answering them now, then every alias", () => {
  const entries = connectModels(sample)
  assert.deepEqual(entries.slice(0, 3).map((entry) => [entry.name, entry.model.id, entry.model.gateway.serves, entry.model.context, entry.model.gateway.streams]),
    [["main", "@main", "pennyroyal", 524288, 12], ["coder", "@coder", "qwen36", 262144, 8], ["reviewer", "@reviewer", "ornith", 262144, 4]])
  assert.equal(entries.length, 3 + sample.models.length)
  const deepseek = entries.find((entry) => entry.model.id === "deepseek").model
  assert.deepEqual(deepseek, { id: "deepseek", name: "deepseek", tools: true, vision: false, context: 524288, serverOutput: 524288, outputMode: "server", gateway: { state: "standby", streams: 3 } })
  assert.equal(entries.find((entry) => entry.model.id === "glm").model.tools, false, "capabilities come from the document")
  // A role follows the first entry with tools that can serve now; its capabilities are its chain's.
  const down = connectModels(changed({ qwen36: { state: "standby" } }))
  assert.deepEqual([down[1].model.gateway.serves, down[1].model.context, down[1].model.gateway.state, down[1].model.name], ["pennyroyal", 524288, "ready", "@coder · pennyroyal"])
  const toolless = connectModels(changed({ qwen36: { caps: { tools: false, vision: true, embeddings: false } } }))
  assert.equal(toolless[1].model.gateway.serves, "pennyroyal", "an entry without tools is skipped, as the gateway skips it for agents")
  // Without a published budget a role keeps the last one known (connect kit v1.2), and says nothing serves.
  const blind = changed({ qwen36: { state: "offline", context: undefined }, pennyroyal: { state: "offline", context: undefined } })
  const kept = connectModels(blind, { coder: { id: "@coder", context: 200000, serverOutput: 100000 } })[1].model
  assert.deepEqual([kept.context, kept.serverOutput, kept.gateway.state], [200000, 100000, "offline"])
  // Names stay with their models; a gateway alias called main does not take the role's name.
  const named = connectModels({ ...sample, models: [...sample.models, { ...sample.models[0], alias: "main" }, { ...sample.models[0], alias: "embed", caps: { tools: false, embeddings: true } }] },
    { "my-coder": { id: "@coder" } })
  assert.deepEqual(named.filter((entry) => ["@coder", "main"].includes(entry.model.id)).map((entry) => entry.name), ["my-coder", "main-1"])
  assert.ok(!named.some((entry) => entry.model.id === "embed"), "embedding-only models are not chat models")
})

test("a nurel provider pins nothing: no slots, slot counts or context probes, and its agents share the gateway lane at its streams", async () => {
  const registry = await gatewayRegistry()
  assert.equal(registry.main, "nurel/main")
  assert.deepEqual(Object.entries(registry.specialists).filter(([, item]) => item.enabled).map(([name, item]) => [name, item.role ?? "reviewer", item.model]),
    [["code-review", "reviewer", "nurel/reviewer"], ["coder-1", "coder", "nurel/coder"], ["coder-2", "coder", "nurel/coder"]])
  for (const [change, pattern] of [[(next) => { next.providers.nurel.models.coder.slot = 1 }, /places requests itself; remove its slot/],
    [(next) => { next.providers.nurel.parallelSlots = 4 }, /remove its parallelSlots/], [(next) => { next.providers.nurel.contextSource = "llama.cpp" }, /remove its contextSource/],
    [(next) => { delete next.providers.nurel.apiKeyEnv }, /needs apiKeyEnv/], [(next) => { next.providers.nurel.baseURL = ROOT }, /reached at its \/v1/],
    [(next) => { next.providers.nurel.models.coder.gateway.state = "sleeping" }, /Invalid gateway settings for nurel\/coder/],
    [(next) => { next.providers.nurel.models.coder.gateway.role = "main" }, /Invalid gateway settings for nurel\/coder/],
    [(next) => { next.providers.nurel.gateway.url = "x" }, /Invalid gateway for nurel/],
    [(next) => { next.providers.lan = { kind: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", models: { m: { id: "m", gateway: { state: "ready", streams: 1 } } } } }, /only a nurel provider/]]) {
    const next = structuredClone(registry)
    change(next)
    assert.throws(() => validateRegistry(next), pattern)
  }
  // Placing an agent hands out no slot, and a launch claims no slot lease.
  assert.deepEqual(placeAgent(registry, "coder-1", "nurel/qwen36").reference, "nurel/qwen36")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-connect-leases-"))
  const leases = await claimSlots(registry, directory, { directory })
  assert.deepEqual([leases.warnings, await readdir(directory)], [[], []])
  await rm(directory, { recursive: true, force: true })
  // One lane at the gateway, admitting the roles' streams: pennyroyal 12 + qwen36 8 + ornith 4, at most 16.
  assert.equal(teamPolicy(registry, registry.providers.nurel).concurrency, 16)
  const shared = addEndpoint(await newRegistry(), { provider: provider(), doc: changed({}, { main: ["qwen36"], coder: ["qwen36"], reviewer: ["ornith"] }), main: "@main" }).registry
  assert.equal(teamPolicy(shared, shared.providers.nurel).concurrency, 12, "a model answering two roles counts once")
  // Main's roster names no number for the gateway, whose roles' models can change during a session.
  assert.deepEqual(teamRoster(registry).map((entry) => [entry.name, entry.lane, entry.slot, entry.capacity]),
    [["code-review", "127.0.0.1:18088", null, null], ["coder-1", "127.0.0.1:18088", null, null], ["coder-2", "127.0.0.1:18088", null, null]])
  assert.deepEqual(equivalentModels(registry, "nurel/coder"), [], "the gateway places its own work; nothing overflows")
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp", { [GATEWAY_KEY]: "placeholder" })
  assert.deepEqual(config.provider.nurel.options, { baseURL: `${ROOT}/v1`, apiKey: `{env:${GATEWAY_KEY}}`, ...providerTimeouts(1800000) })
  assert.deepEqual(Object.keys(config.provider.nurel.models).sort(), ["coder", "main", "reviewer"])
  assert.deepEqual(config.provider.nurel.models.main.limit, { context: 524288, output: 524288, input: 419430 })
  assert.equal(config.provider.nurel.models.coder.id, "@coder")
  const team = config.plugin.find((item) => String(item[0]).endsWith("team-plugin.js"))[1]
  assert.deepEqual(team.lanes.map((lane) => [lane.reference, lane.policy.concurrency, lane.model.slot]), [["nurel/main", 16, undefined]])
  assert.equal(config.plugin.find((item) => String(item[0]).endsWith("generation-plugin.js"))[1].models["nurel/main"].context, 524288)
  // On a machine without the key (a remote host, whose keys stay on the Mac) the launch still starts:
  // main waits for set key, and the agents on the gateway sit out until it is set.
  const empty = { HOME: directory, NURELCODE_KEY_STORE: "file" }
  const keyless = buildConfig(registry, "/tmp/registry.json", "/tmp", empty)
  assert.equal(keyless.model, "nurel/main")
  assert.deepEqual(keyless.agent["code-review"], { disable: true })
  assert.equal(keyless.plugin.find((item) => String(item[0]).endsWith("team-plugin.js")), undefined, "no coder runs without the key")
  assert.deepEqual(keyNotes(registry, empty).map((note) => note.text), [`${GATEWAY_KEY} is not set on this machine: main's model nurel/main cannot answer until it is, and code-review, coder-1 and coder-2 sit out of this session.`])
})

test("a URL that answers as a gateway is read from its connect document, and without a key says how to give one", async (t) => {
  const gateway = await fakeGateway(t, { doc: () => changed({ ornith: { state: "standby" } }) })
  assert.deepEqual((await gatewayHello(gateway.url)).gateway, { id: "nurel-system", name: "nurel (system)" })
  assert.equal(await gatewayHello("http://127.0.0.1:9"), undefined)
  const unkeyed = await readEndpoint({ url: gateway.url }, {}).catch((error) => error)
  assert.match(unkeyed.message, /is a nurel gateway \(nurel \(system\)\); it needs your key: paste it with nurelcode connect http:\/\/127\.0\.0\.1:\d+, or save it with nurelcode key set NUREL_CONNECT_KEY/)
  assert.deepEqual(unkeyed.gateway, { id: "nurel-system", name: "nurel (system)", keyEnv: "NUREL_CONNECT_KEY" })
  const read = await readEndpoint({ url: `${gateway.url}/v1` }, { NUREL_CONNECT_KEY: KEY })
  assert.deepEqual([read.provider.kind, read.provider.baseURL, read.models[0].id, read.models.length], ["nurel", `${gateway.url}/v1`, "@main", 17])
  const registry = addEndpoint(await newRegistry(), { provider: read.provider, doc: read.doc, main: "@main" }).registry
  assert.deepEqual((await discover(registry.providers.nurel, { NUREL_CONNECT_KEY: KEY })).slice(0, 3), [
    { id: "@main", name: "@main · pennyroyal", context: 524288, state: "ready" }, { id: "@coder", name: "@coder · qwen36", context: 262144, state: "ready" },
    { id: "@reviewer", name: "@reviewer · pennyroyal", context: 524288, state: "ready" }])
  // Agents on the gateway are the user's own fleet: contacted for their state, never called cloud.
  registry.specialists["code-review"] = { ...registry.specialists["code-review"], enabled: true, model: "nurel/ornith" }
  const health = await agentHealth(registry, { NUREL_CONNECT_KEY: KEY })
  assert.deepEqual(health.filter((row) => row.model?.startsWith("nurel/")).map((row) => [row.name, row.health]),
    [["nurel", "ok"], ["code-review", "standby on the gateway; its requests wait or fail until it can serve"]])
  assert.ok(!gateway.seen.some((request) => request.url.startsWith("/v1/")), "only the hello and the connect document are read")
})

test("the connect document is the source of truth for a gateway model's state: ready or busy serve, loading and standby wait, offline or withdrawn cannot", async () => {
  const doc = changed({ pennyroyal: { state: "offline" }, qwen36: { state: "busy" }, swift: { state: "loading" } })
  const models = Object.fromEntries(connectModels(doc).map((entry) => [entry.name, entry.model]))
  const state = (name) => gatewayConnection(doc, models, models[name] ?? { id: name })
  assert.deepEqual(state("qwen36"), { state: "ready", gateway: true, name: "qwen36" }, "busy only queues")
  assert.deepEqual(state("coder"), { state: "ready", gateway: true, name: "@coder · qwen36", serves: "qwen36" }, "a role names the model answering for it")
  assert.deepEqual(state("main"), { state: "ready", gateway: true, name: "@main · qwen36", serves: "qwen36" }, "main's chain skips its offline first model")
  assert.deepEqual([state("swift").state, state("deepseek").state], ["loading", "fallback"], "loading waits; on standby its agents' role answers")
  assert.match(state("deepseek").reason, /not loaded on the gateway now \(standby\)/)
  assert.deepEqual([state("pennyroyal").state, state("pennyroyal").reason], ["fallback", "pennyroyal is offline on the gateway; its agents are answered by their role (@main, @coder, @reviewer) until it is back"])
  assert.deepEqual(state("pennyroyal").roles, Object.fromEntries(connectModels(doc).filter((entry) => entry.model.gateway.role && entry.model.gateway.serves).map((entry) => [entry.model.gateway.role, entry.model.gateway.serves])), "each serving role and the model answering it")
  assert.deepEqual([state("retired").state, state("retired").offered], ["fallback", false], "no longer offered to this key, its agents' role answers")
  // With no role serving, a pinned model that cannot serve is unavailable.
  const dark = changed(Object.fromEntries(doc.models.map((model) => [model.alias, { state: "offline" }])))
  const darkModels = Object.fromEntries(connectModels(dark).map((entry) => [entry.name, entry.model]))
  assert.equal(gatewayConnection(dark, darkModels, darkModels.pennyroyal).state, "unavailable")
  assert.deepEqual(gatewayCounts(doc), { ready: 6, standby: 5, loading: 1, unavailable: 2 }, "aliases counted by state, roles left out")
})

// qwen36 publishing effort levels and thinking, so what follows the model serving a role shows.
const thinking = () => changed({ qwen36: { caps: { tools: true, vision: true, embeddings: false, reasoning: { efforts: ["low", "high"], defaultEffort: "high", default: true } } } })

test("a role is served by the model the document resolves, unless a response not older than the document named another model of its chain", () => {
  // The sample's @main chain is pennyroyal then qwen36, both ready, at rev 36.
  assert.equal(roleServing(sample, "main").alias, "pennyroyal", "the first entry with tools that can serve")
  assert.equal(roleServing(changed({ pennyroyal: { state: "offline" } }), "main").alias, "qwen36", "an offline first entry is skipped")
  assert.equal(roleServing(sample, "main", { model: "qwen36", rev: 36 }).alias, "qwen36", "a response at the document's rev says what answers the role")
  assert.equal(roleServing(sample, "main", { model: "qwen36", rev: 37 }).alias, "qwen36", "a newer response too, before the document is read again")
  assert.equal(roleServing(sample, "main", { model: "qwen36", rev: 35 }).alias, "pennyroyal", "an older response gives way to the document")
  assert.equal(roleServing(sample, "main", { model: "pr-262k", rev: 36 }).alias, "pennyroyal", "a pool's member leaves its chain entry serving")
  assert.equal(roleServing(sample, "main", { model: "ornith", rev: 36 }).alias, "pennyroyal", "a model outside the role's chain does not serve it")
  assert.equal(roleServing(sample, "main", { model: "qwen36" }).alias, "qwen36", "a response without a rev is not older")
  assert.equal(roleServing(sample, "unknown"), undefined, "a role the document lacks has nothing serving it")
})

test("the model serving a role names it everywhere and brings its own budget, effort levels and thinking; the registry's record of a response is read the same by every process", async () => {
  const doc = thinking()
  const main = (entries) => entries.find((entry) => entry.model.id === "@main").model
  const answered = main(connectModels(doc, {}, { main: { model: "qwen36", rev: 36 } }))
  assert.deepEqual([answered.name, answered.context, answered.serverOutput, answered.gateway.serves, answered.gateway.answered, answered.gateway.reasoning, answered.effort],
    ["@main · qwen36", 262144, 262144, "qwen36", 36, true, undefined], "pennyroyal, in @main's chain, publishes no levels: a level sent could reach it as it is")
  assert.equal(main(connectModels(doc, {}, { main: { model: "pennyroyal", rev: 36 } })).gateway.answered, undefined, "a response the document agrees with is not kept")
  // Saved in the registry, it serves the role for any reader of a document no newer than it: the
  // connector's record, the agent manager, nurelcode connect.
  const registry = await gatewayRegistry(doc)
  registry.providers.nurel.models.main = answered
  const models = validateRegistry(registry).providers.nurel.models
  assert.equal(main(connectModels(doc, models)).name, "@main · qwen36")
  assert.deepEqual(gatewayConnection(doc, models, models.main), { state: "ready", gateway: true, name: "@main · qwen36", serves: "qwen36" })
  assert.equal(main(connectModels({ ...doc, rev: 37 }, models)).name, "@main · pennyroyal", "a newer document decides again")
  assert.equal(roleSwitchNote(provider(), answered, "pennyroyal"), "@main is now served by qwen36 (was pennyroyal); context 256K, no effort levels, takes images.")
  assert.equal(roleSwitchNote(provider(), main(connectModels(sample)), "qwen36"), "@main is now served by pennyroyal (was qwen36); context 512K, no effort levels, takes images.")
})

// The inference team's contract, section 8: GET /nurel/v1/connect?view=thinking adds models[].thinking
test("a model a response named serves its role only while the document says it can answer: one gone offline at the same rev gives the role back to the document's choice", () => {
  const model = (alias, state) => ({ alias, state, caps: { tools: true }, context: { window: 262144, max_output: 32768 } })
  const doc = (flash) => ({ schema: "nurel.connect/v1", rev: 199, roles: { main: ["glm", "deepseek", "flashnext"] }, refresh: { max_age_s: 60 }, models: [model("glm", "offline"), model("deepseek", "ready"), model("flashnext", flash)] })
  // deepseek was busy and the gateway answered @main with flashnext: the response is kept at rev 199.
  const answer = { model: "flashnext", rev: 199 }
  assert.equal(roleServing(doc("ready"), "main", answer).alias, "flashnext")
  assert.equal(roleServing(doc("busy"), "main", answer).alias, "flashnext")
  // flashnext went offline; the gateway's rev stays 199. deepseek, the document's choice, serves.
  assert.equal(roleServing(doc("offline"), "main", answer).alias, "deepseek")
  assert.equal(roleServing(doc("loading"), "main", answer).alias, "deepseek")
  const main = connectModels(doc("offline"), {}, { main: answer }).find((entry) => entry.model.id === "@main").model
  assert.deepEqual([main.name, main.gateway.serves, main.gateway.state], ["@main · deepseek", "deepseek", "ready"])
})

test("a role's effort levels are those every model it can fall through to accepts, aliases included; one model publishing none leaves the role none", () => {
  const reasoning = (efforts, extra = {}) => ({ efforts, defaultEffort: efforts.at(-1), ...extra })
  const doc = { schema: "nurel.connect/v1", rev: 1, roles: { coder: ["flashnext", "other"] }, refresh: { max_age_s: 60 },
    models: [{ alias: "flashnext", state: "ready", caps: { tools: true, reasoning: reasoning(["none", "minimal", "low", "medium", "xhigh"], { aliases: { high: "xhigh", max: "xhigh" } }) }, context: { window: 262144, max_output: 32768 } },
      { alias: "other", state: "ready", caps: { tools: true, reasoning: reasoning(["low", "medium", "xhigh"], { aliases: { high: "xhigh" } }) }, context: { window: 131072, max_output: 32768 } }] }
  const coder = connectModels(doc).find((entry) => entry.model.id === "@coder").model
  assert.deepEqual(coder.effort, { levels: ["low", "medium", "xhigh", "high"], aliases: { high: "xhigh" }, recommended: "xhigh" }, "max is flashnext's alias only, none and minimal flashnext's levels only")
  const alone = connectModels(doc).find((entry) => entry.model.id === "flashnext").model
  assert.deepEqual(alone.effort, { levels: ["none", "minimal", "low", "medium", "xhigh", "high", "max"], aliases: { high: "xhigh", max: "xhigh" }, recommended: "xhigh" })
  const silent = { ...doc, models: [doc.models[0], { ...doc.models[1], caps: { tools: true } }] }
  assert.equal(connectModels(silent).find((entry) => entry.model.id === "@coder").model.effort, undefined)
})

// to each offer with a thinking policy; an absent field means off, and proposal_default_effort is not
// to be built on.
test("the connect thinking view: each offer's policy is kept on its model and on the role it serves, checked, shown by generation show, and a change of modes is noted", async (t) => {
  const doc = changed({ qwen36: { thinking: thinkingView() }, pennyroyal: { thinking: thinkingView({ modes: ["off", "observe", "guard"], report: { progress_s: 20 } }) },
    ornith: { thinking: { modes: "extend" } }, swift: { thinking: { modes: [] } } })
  const gateway = await fakeGateway(t, { doc: () => doc })
  const connection = { ...provider(), baseURL: `${gateway.url}/v1` }
  const read = await readConnect(connection, { [GATEWAY_KEY]: KEY })
  assert.equal(gateway.seen.at(-1).url, "/nurel/v1/connect?view=thinking", "NurelCode reads the document in its thinking view")
  const models = Object.fromEntries(connectModels(read.doc).map((entry) => [entry.model.id, entry.model]))
  const kept = { version: 2, modes: ["off", "observe", "guard", "extend"], defaultMode: "observe", scopes: ["all", "answer"],
    ceilings: { budget: 262144, folds: 4, wall: 3600, answer: 32768 }, defaults: { budget: 131072, folds: 3, wall: 2400, scope: "answer", loop: "tolerant" }, progress: 15 }
  assert.deepEqual(models.qwen36.gateway.thinking, kept, "no proposal, memory or header names are kept")
  assert.deepEqual(models["@coder"].gateway.thinking, kept, "a role carries the policy of the offer serving it")
  assert.deepEqual([models.pennyroyal.gateway.thinking.modes, models.pennyroyal.gateway.thinking.progress], [["off", "observe", "guard"], 20])
  assert.deepEqual([models.ornith.gateway.thinking, models.swift.gateway.thinking, models.deepseek.gateway.thinking], [undefined, undefined, undefined], "unreadable, empty or absent: off")
  const registry = await gatewayRegistry(doc)
  assert.deepEqual(registry.providers.nurel.models.coder.gateway.thinking, kept, "connect saves it")
  assert.throws(() => validateRegistry({ ...structuredClone(registry), providers: { ...registry.providers, nurel: { ...registry.providers.nurel, models: { ...registry.providers.nurel.models,
    coder: { ...registry.providers.nurel.models.coder, gateway: { ...registry.providers.nurel.models.coder.gateway, thinking: { modes: ["extend"], ceilings: { budget: -1 } } } } } } } }), /Invalid gateway settings/)
  const { generationReport } = await import("../src/generation.js")
  assert.deepEqual(generationReport(registry, "coder-1").thinkingGateway.offer, { modes: kept.modes, defaultMode: "observe", defaults: kept.defaults, ceilings: kept.ceilings, progressSeconds: 15 })
  assert.match(generationReport(registry, "nurel/deepseek").thinkingGateway.offer, /no thinking policy/)
  // A first record of a policy is quiet; a change of modes is said.
  const { gatewayUpdates } = await import("../src/nurel-connect.js")
  const plain = await gatewayRegistry()
  assert.ok(gatewayUpdates(plain, "nurel", doc).filter((update) => update.model?.gateway?.thinking).every((update) => update.quiet && !update.notes.some((note) => /thinking/.test(note))))
  const narrowed = changed({ qwen36: { thinking: thinkingView({ modes: ["off", "observe", "guard"] }) } })
  assert.ok(gatewayUpdates(registry, "nurel", narrowed).find((update) => update.alias === "qwen36").notes.includes("thinking modes off, observe, guard (was off, observe, guard, extend)"))
  assert.ok(gatewayUpdates(registry, "nurel", sample).find((update) => update.alias === "qwen36").notes.includes("no longer publishes a thinking policy"))
})

test("a role says whether the model answering it takes images: the role's note tells the agent what to do when it does not", () => {
  const doc = { schema: "nurel.connect/v1", rev: 1, roles: { main: ["glm", "deepseek", "small"] }, models: [
    { alias: "glm", state: "offline", caps: { tools: true, vision: true }, context: { window: 524288 } },
    { alias: "deepseek", state: "ready", caps: { tools: true, vision: false }, context: { window: 524288 } },
    { alias: "small", state: "ready", caps: { tools: true, vision: true }, context: { window: 82688 } }] }
  const main = (states) => connectModels({ ...doc, models: doc.models.map((model) => ({ ...model, state: states[model.alias] ?? model.state })) }).find((entry) => entry.model.id === "@main").model
  assert.equal(main({}).gateway.serves, "deepseek")
  assert.equal(main({}).gateway.images, "other", "small takes images, deepseek answers")
  assert.equal(main({ small: "offline" }).gateway.images, "none")
  assert.equal(main({ glm: "ready" }).gateway.images, "serving")
  assert.equal(main({}).vision, true, "the runtime's image input still follows the chain")
  assert.match(roleSwitchNote({ kind: "nurel" }, main({ small: "offline" }), "glm"), /^@main is now served by deepseek \(was glm\); .*, no model of the role takes images now: earlier images reach you as their reference lines and captions; workflow_image_view describes one in words/)
  assert.equal(roleImages(doc, "@main", { tokens: 200000 }).sees, "none", "the 200K conversation outgrows small")
  assert.equal(roleImages(doc, "@main", { tokens: 60000 }).sees, "other")
})

test("roles preserve the serving effort map and any fallback's disabled thinking levels", () => {
  const model = (alias, reasoning) => ({ alias, state: "ready", caps: { tools: true, reasoning }, context: { window: 131072, max_output: 32768 } })
  const doc = { schema: "nurel.connect/v1", rev: 1, roles: { coder: ["first", "second"] }, refresh: { max_age_s: 60 },
    models: [model("first", { efforts: ["minimal", "low", "high"], aliases: { medium: "high" } }),
      model("second", { efforts: ["minimal", "low", "medium", "high"], off: ["minimal"] })] }
  const coder = connectModels(doc).find((entry) => entry.model.id === "@coder").model
  assert.deepEqual(coder.effort, { levels: ["minimal", "low", "high", "medium"], aliases: { medium: "high" }, off: ["minimal"] })
})
