import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { connectAgents, connectionAgents, connectionPublisher, connectionServers, followRegistry, followedModels, serverRechecks, watchConnections } from "../src/connector.js"
import { connectionRecord, connectionView } from "../src/connect-status.js"
import { noteLine } from "../src/launch-choice.js"
import { setAgentModel } from "../src/agent-admin.js"
import { missionAgents } from "../src/ui/mission-model.js"
import { KEY, changed, fakeGateway, gatewayRegistry, vacantURL } from "./fixtures/nurel-gateway.js"
import { RUNTIME } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// Main on a llama.cpp server at gpu40, a reviewer on Ollama at gpu45.
function registry() {
  const data = structuredClone(example)
  data.providers.lan.baseURL = "http://gpu40.test:8080/v1"
  data.providers.lan.models.glm.id = "glm"
  data.providers.ollama.baseURL = "http://gpu45.test:11434/v1"
  data.providers.ollama.models.review = { id: "qwen", name: "Qwen review", tools: true, context: 32768, contextMode: "manual" }
  Object.assign(data.specialists["code-review"], { enabled: true, model: "ollama/review" })
  return data
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-connector-"))
  removeLast(t, directory)
  const executable = path.join(directory, "runtime.cjs")
  await writeFile(executable, `#!${process.execPath}\nconsole.log("${RUNTIME.version}")\n`, { mode: 0o700 })
  return { directory, executable, filename: path.join(directory, "workflow.json"), file: path.join(directory, "connect.json") }
}

// gpu40 serves `served` in place of main's glm; gpu45 serves the reviewer.
function servers(served) {
  return async (url) => {
    const { host, pathname } = new URL(url)
    if (host === "gpu40.test:8080" && pathname === "/health") return Response.json({ status: "ok" })
    if (host === "gpu40.test:8080" && pathname === "/v1/models") return Response.json({ data: served.map((id) => ({ id })) })
    if (host === "gpu40.test:8080" && pathname === "/slots") return Response.json([{ id: 0, n_ctx: 65536 }])
    if (host === "gpu40.test:8080" && pathname === "/props") return Response.json({ default_generation_settings: { n_ctx: 65536, params: { n_predict: -1 } }, total_slots: 1 })
    if (host === "gpu45.test:11434" && pathname === "/api/tags") return Response.json({ models: [{ name: "qwen" }] })
    if (host === "gpu45.test:11434" && pathname === "/api/show") return Response.json({ capabilities: ["completion", "tools"] })
    throw new TypeError("fetch failed")
  }
}

test("an unusable main model is reported with the models that answered instead, and the limits read are kept for the next start", async (t) => {
  const paths = await fixture(t)
  const data = registry()
  await writeFile(paths.filename, JSON.stringify(data))
  // Two models in place of main's: model sync cannot tell which one main should follow.
  const transport = servers(["other", "another"])
  const record = connectionRecord(connectionAgents(data))
  assert.deepEqual(Object.values(record.agents).map((agent) => [agent.model, agent.server]), [["lan/glm", "gpu40.test:8080"], ["ollama/review", "gpu45.test:11434"]])
  const publish = connectionPublisher(paths.file)
  await connectAgents({ registry: data, record, publish, filename: paths.filename, executable: paths.executable, env: {}, transport, signal: new AbortController().signal, intervalMs: 1 })
  assert.equal(record.done, true)
  assert.deepEqual(JSON.parse(await readFile(paths.file, "utf8")), JSON.parse(JSON.stringify(record)), "the last state is what the TUI reads")
  // The server answered with its model list: it is up, and main's model is what it cannot serve.
  assert.deepEqual([record.agents.nurel.state, record.agents["code-review"].state], ["unavailable", "ready"])
  assert.match(record.agents.nurel.reason, /Model ID glm not advertised\. Available: other, another/)
  assert.deepEqual({ model: "lan/glm", ...record.models["lan/glm"] }, record.agents.nurel, "an agent is in its model's state")
  assert.deepEqual(Object.fromEntries(Object.entries(record.servers).map(([host, entry]) => [host, entry.state])), { "gpu40.test:8080": "ready", "gpu45.test:11434": "ready" })
  assert.deepEqual(record.main, { model: "lan/glm", reason: record.agents.nurel.reason, choices: [{ reference: "ollama/review", name: "Qwen review", destination: "gpu45.test:11434" }] })
  const warnings = record.warnings.map(noteLine).join("\n")
  assert.match(warnings, /lan\/glm: glm is no longer served and the server offers other, another; nothing was changed/)
  assert.match(warnings, /lan\/glm \(used by main[^)]*\) cannot be used: Model ID glm not advertised/)
  // Main's model the server cannot serve is the record's first note, on its server.
  assert.deepEqual([record.warnings[0].group, record.warnings[0].server, record.warnings[0].models], ["models", "gpu40.test:8080", ["lan/glm"]])
  assert.ok(record.warnings.every((note) => note.group === "models"), "every note of these checks is about models and their servers")
  assert.match(warnings, /Models that answered instead of lan\/glm: ollama\/review \(Qwen review\)\./)
  assert.match(warnings, /Context limits for lan\/glm were read after this session started; automatic compaction uses them from the next start\./)
  assert.doesNotMatch(warnings, /Runtime|runtime version/, "the tested runtime raises no warning")
  const view = connectionView(record, { main: "nurel" })
  assert.equal(view.prompt, "main's model is unavailable; /models picks another model")
  assert.equal(view.main.model, "lan/glm")
  const cache = JSON.parse(await readFile(path.join(paths.directory, "context-cache.json"), "utf8"))
  assert.equal(cache.models["lan/glm"].context, 65536)
})

test("a model its server replaced is followed: main stays usable and the record says what changed", async (t) => {
  const paths = await fixture(t)
  const data = registry()
  await writeFile(paths.filename, JSON.stringify(data))
  const record = connectionRecord(connectionAgents(data))
  await connectAgents({ registry: data, record, publish: connectionPublisher(paths.file), filename: paths.filename, executable: paths.executable, env: {},
    transport: servers(["glm-next"]), signal: new AbortController().signal, intervalMs: 1 })
  assert.deepEqual(record.agents.nurel, { model: "lan/glm", server: "gpu40.test:8080", state: "changed", since: record.agents.nurel.since, from: "glm", to: "glm-next" })
  assert.equal(record.main, undefined, "a model sync followed is no unusable main model")
  assert.match(record.warnings.map(noteLine).join("\n"), /lan now serves glm-next \(was glm\)/)
  assert.doesNotMatch(record.warnings.map(noteLine).join("\n"), /cannot be used/)
  assert.equal(JSON.parse(await readFile(paths.filename, "utf8")).providers.lan.models.glm.id, "glm-next", "the registry follows the server")
  const view = connectionView(record, { main: "nurel" })
  assert.deepEqual([view.ready, view.total, view.prompt], [2, 2, undefined])
  assert.deepEqual(view.agents.nurel, { state: "changed", status: "model changed", notice: "now serves glm-next (was glm)" })
})

test("the checks stop when the session ends, even while a server is still loading", async (t) => {
  const paths = await fixture(t)
  const data = registry()
  data.specialists["code-review"].enabled = false
  await writeFile(paths.filename, JSON.stringify(data))
  const loading = async (url) => new URL(url).pathname === "/health" ? new Response(JSON.stringify({ error: { message: "Loading model" } }), { status: 503 }) : Response.json({})
  const record = connectionRecord(connectionAgents(data))
  const writes = []
  const stop = new AbortController()
  const finished = connectAgents({ registry: data, record, publish: (state) => { writes.push(structuredClone(state)) }, filename: paths.filename, executable: paths.executable,
    env: {}, transport: loading, signal: stop.signal, intervalMs: 60000 })
  const deadline = Date.now() + 5000
  while (!writes.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(writes.at(-1).servers["gpu40.test:8080"].state, "loading")
  stop.abort()
  const started = Date.now()
  await finished
  assert.ok(Date.now() - started < 2000, "an aborted wait ends at once, not after its interval")
  assert.equal(record.done, false, "an ended session's checks publish nothing more")
  assert.equal(writes.length, 1)
})

test("slow program starts are published before the checks finish, kept beside the registry, and told with the launch's warnings", async (t) => {
  const paths = await fixture(t)
  const data = registry()
  await writeFile(paths.filename, JSON.stringify(data))
  const record = connectionRecord(connectionAgents(data))
  const writes = []
  const measured = { version: 1, at: 5, slowMs: 150, targets: [
    { name: "NurelCode's git", file: "/usr/bin/git", args: ["--version"], ms: 11, runs: 3 },
    { name: "the git on your PATH", file: "/opt/homebrew/bin/git", args: ["--version"], ms: 640, runs: 3 },
    { name: "Node.js", file: process.execPath, args: ["--version"], error: "spawn EACCES" }] }
  const file = path.join(paths.directory, "start-cost.json")
  await connectAgents({ registry: data, record, publish: (state) => { writes.push(structuredClone(state)) }, filename: paths.filename, executable: paths.executable,
    env: {}, transport: servers(["glm"]), signal: new AbortController().signal, intervalMs: 1, starts: { file, measure: async () => measured } })
  const early = writes.find((state) => state.starts)
  assert.equal(early.done, false, "the measurement is published while the agents still connect")
  assert.deepEqual(early.starts.targets, [{ name: "NurelCode's git", file: "/usr/bin/git", ms: 11 }, { name: "the git on your PATH", file: "/opt/homebrew/bin/git", ms: 640 },
    { name: "Node.js", file: process.execPath, error: "spawn EACCES" }])
  assert.match(early.starts.warning, /the git on your PATH \(\/opt\/homebrew\/bin\/git\) 640 ms per start/)
  assert.deepEqual(connectionView(early, { main: "nurel" }).warnings, [{ group: "session", text: early.starts.warning }], "the sidebar counts it before the checks finish")
  assert.equal(writes.at(-1).done, true)
  assert.deepEqual(connectionView(writes.at(-1), { main: "nurel" }).warnings.at(-1), { group: "session", text: early.starts.warning })
  assert.doesNotMatch(writes.at(-1).warnings.map(noteLine).join("\n"), /Starting programs/, "the record's own warnings stay those of the checks")
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), measured)
  const healthy = connectionRecord(connectionAgents(data))
  await connectAgents({ registry: data, record: healthy, publish: () => {}, filename: paths.filename, executable: paths.executable, env: {}, transport: servers(["glm"]),
    signal: new AbortController().signal, intervalMs: 1, starts: { file, measure: async () => ({ ...measured, targets: measured.targets.slice(0, 1) }) } })
  assert.equal(healthy.starts.warning, undefined)
  assert.deepEqual(connectionView(healthy, { main: "nurel" }).warnings, healthy.warnings, "normal starts add no warning")
})

test("a server the network cannot reach yet is asked again before it counts as unreachable", async (t) => {
  const paths = await fixture(t)
  const data = registry()
  await writeFile(paths.filename, JSON.stringify(data))
  const healthy = servers(["glm"])
  const calls = { gpu40: 0 }
  // The first request to gpu40 fails as a network coming up does; then it answers.
  const transport = async (url, init) => {
    if (new URL(url).host === "gpu40.test:8080" && calls.gpu40++ === 0) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "EHOSTUNREACH" } })
    return healthy(url, init)
  }
  const record = connectionRecord(connectionAgents(data))
  await connectAgents({ registry: data, record, publish: () => {}, filename: paths.filename, executable: paths.executable, env: {}, transport, signal: new AbortController().signal, intervalMs: 1, retryMs: [1, 1] })
  assert.equal(record.agents.nurel.state, "ready")
  assert.equal(record.servers["gpu40.test:8080"].state, "ready")
})

// Timers a test runs by hand: each set returns its entry, run() fires the earliest due one.
function manualTimers() {
  const queue = []
  return {
    queue,
    set: (action, ms) => { const timer = { action, ms }; queue.push(timer); return timer },
    clear: (timer) => { if (queue.includes(timer)) queue.splice(queue.indexOf(timer), 1) },
    run: async () => {
      const timer = queue.shift()
      timer.action()
      await new Promise((resolve) => setImmediate(resolve))
      return timer.ms
    },
  }
}

async function until(condition, label, limitMs = 8000) {
  const deadline = Date.now() + limitMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("a server that cannot serve is asked again after 15 s, then twice as long each time up to 2 minutes; a ready one at its own pace, one check at a time", async () => {
  const timers = manualTimers()
  const outcomes = ["waiting", "waiting", "waiting", "waiting", "waiting", "ready", "ready", "waiting"]
  const asked = []
  const rechecks = serverRechecks({ timers, healthyMs: 90000, check: async (host) => { asked.push(host); return outcomes.shift() } })
  rechecks.settle("gpu40", "waiting")
  const waits = []
  for (let step = 0; step < 8; step++) waits.push(await timers.run())
  assert.deepEqual(waits, [15000, 30000, 60000, 120000, 120000, 120000, 90000, 90000], "doubling from 15 s to the 2 minute cap, then healthyMs apart once ready")
  assert.deepEqual(timers.queue.map((timer) => timer.ms), [15000], "not ready again: the wait starts over")
  assert.equal(asked.length, 8)
  // A change asks at once and starts the wait over; one already in flight is followed by one more, never two at a time.
  const gate = { open: undefined }
  const slow = serverRechecks({ timers: manualTimers(), check: (host) => { asked.push(host); return new Promise((resolve) => { gate.open = resolve }) } })
  const first = slow.now("gpu45")
  void slow.now("gpu45")
  void slow.now("gpu45")
  assert.equal(asked.filter((host) => host === "gpu45").length, 1, "one check in flight per server")
  gate.open("waiting")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(asked.filter((host) => host === "gpu45").length, 2, "the changes asked meanwhile take one more check after it")
  gate.open("ready")
  await first
  // Unchecked servers are never asked; stop ends every wait.
  const quiet = manualTimers()
  const stopped = serverRechecks({ timers: quiet, check: async () => "waiting" })
  stopped.settle("openrouter.ai", "unchecked")
  stopped.settle("gpu40", "waiting")
  assert.deepEqual(quiet.queue.map((timer) => timer.ms), [15000])
  stopped.stop()
  assert.deepEqual(quiet.queue, [])
})

test("after launch the record follows the registry: an agent moved to a model whose server is down is checked at once, and shows ready on its own once the server is back", async (t) => {
  const paths = await fixture(t)
  const data = registry()
  data.providers.spare = { kind: "openai-compatible", baseURL: "http://spare.test:9000/v1", models: { model: { id: "spare-model", name: "Spare", tools: true, context: 32768 } } }
  // A council of its own: the default one is not seeded onto the spare server.
  data.council = { members: {}, settings: {} }
  await writeFile(paths.filename, JSON.stringify(data))
  const healthy = servers(["glm"])
  const spare = { up: false, asked: 0 }
  const transport = async (url, init) => {
    if (new URL(url).host !== "spare.test:9000") return healthy(url, init)
    spare.asked++
    if (!spare.up) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
    return new URL(url).pathname === "/v1/models" ? Response.json({ data: [{ id: "spare-model" }] }) : new Response("{}", { status: 404 })
  }
  const record = connectionRecord(connectionAgents(data), { servers: connectionServers(data) })
  const states = []
  const publish = (current) => { states.push(structuredClone(current)) }
  const stop = new AbortController()
  t.after(() => stop.abort())
  await connectAgents({ registry: data, record, publish, filename: paths.filename, executable: paths.executable, env: {}, transport, signal: stop.signal, intervalMs: 1 })
  assert.deepEqual([record.servers["spare.test:9000"].state, record.servers["spare.test:9000"].reason], ["unreachable", "Cannot reach http://spare.test:9000/v1/models: ECONNREFUSED"], "a server nothing uses is checked too")
  const watching = watchConnections({ registry: data, record, publish, filename: paths.filename, workspace: paths.directory, env: {}, transport, signal: stop.signal, watchMs: 10, firstMs: 60, maxMs: 240, healthyMs: 60000, intervalMs: 1 })
  // The agent manager moves the reviewer to the spare server's model, in this project.
  await setAgentModel(paths.filename, paths.directory, "code-review", "spare/model")
  await until(() => record.agents["code-review"]?.model === "spare/model" && record.agents["code-review"].state === "unreachable", "the moved reviewer is checked")
  assert.ok(states.some((state) => state.agents["code-review"]?.model === "spare/model" && state.agents["code-review"].state === "connecting"), "it was connecting first")
  assert.match(record.agents["code-review"].reason, /ECONNREFUSED/)
  assert.equal(record.agents.nurel.state, "ready", "main is untouched")
  const view = connectionView(record, { main: "nurel" })
  const status = { main: { id: "nurel", main: true, status: "idle", enabled: true, reference: "lan/glm", model: "GLM" },
    specialists: [{ id: "code-review", kind: "agent", role: "reviewer", enabled: true, status: "enabled", reference: "ollama/review", model: "Qwen review", pending: "change", change: "model",
      next: { reference: "spare/model", destination: "spare.test:9000", model: "Spare" } }] }
  const card = missionAgents({ status, connections: view }).find((item) => item.id === "code-review")
  assert.deepEqual([card.statusText, card.stateColor], ["unreachable", "error"], "its card shows the model the user chose, before any restart")
  // The server comes back: a background recheck finds it, with nothing else asking.
  const before = spare.asked
  spare.up = true
  await until(() => record.agents["code-review"].state === "ready", "the server is back")
  assert.equal(record.servers["spare.test:9000"].state, "ready")
  assert.ok(spare.asked - before <= 4, `asked only by its schedule (${spare.asked - before} requests)`)
  assert.equal(JSON.parse(JSON.stringify(states.at(-1))).agents["code-review"].state, "ready", "what the TUI reads says so")
  // Turned off, the agent leaves the record at once.
  await writeFile(paths.filename, JSON.stringify({ ...JSON.parse(await readFile(paths.filename, "utf8")), specialists: { ...data.specialists, "code-review": { ...data.specialists["code-review"], enabled: false } } }))
  await until(() => !record.agents["code-review"], "a disabled agent leaves")
  stop.abort()
  await watching
})

test("a gateway's models have the state its connect document gives them: main on an offline alias is answered by @main, never shown ready or unusable, and a role names the model answering for it", async (t) => {
  const paths = await fixture(t)
  const doc = { current: changed({ pennyroyal: { state: "offline" } }) }
  const gateway = await fakeGateway(t, { doc: () => doc.current })
  const data = await gatewayRegistry()
  data.providers.nurel.baseURL = `${gateway.url}/v1`
  data.main = "nurel/pennyroyal"
  data.specialists["code-review"].model = "nurel/deepseek"
  await writeFile(paths.filename, JSON.stringify(data))
  const record = connectionRecord(connectionAgents(data), { servers: connectionServers(data) })
  const env = { NUREL_CONNECT_KEY: KEY }
  const stop = new AbortController()
  t.after(() => stop.abort())
  await connectAgents({ registry: data, record, publish: () => {}, filename: paths.filename, executable: paths.executable, env, transport: fetch, signal: stop.signal, intervalMs: 1 })
  assert.equal(record.agents.nurel.state, "fallback", "the launch used to call any gateway model ready, so main showed idle")
  assert.match(record.agents.nurel.reason, /pennyroyal is offline on the gateway; its agents are answered by their role/)
  assert.equal(record.agents.nurel.roles.main, "qwen36", "@main answers main meanwhile")
  assert.equal(record.main, undefined, "main works through @main, so the home screen does not say it cannot be used")
  assert.deepEqual([record.agents["coder-1"].state, record.agents["coder-1"].serves, record.agents["coder-1"].name], ["ready", "qwen36", "@coder · qwen36"])
  assert.deepEqual([record.agents["code-review"].state, record.agents["code-review"].reason], ["fallback", record.agents["code-review"].reason])
  assert.match(record.agents["code-review"].reason, /not loaded on the gateway now \(standby\)/)
  const host = new URL(gateway.url).host
  assert.deepEqual([record.servers[host].state, record.servers[host].counts], ["ready", { ready: 6, standby: 6, unavailable: 2 }])
  // The gateway loads pennyroyal again; model sync's change to the registry is followed at once.
  const watching = watchConnections({ registry: data, record, publish: () => {}, filename: paths.filename, env, transport: fetch, signal: stop.signal, watchMs: 10, firstMs: 60000, maxMs: 60000, healthyMs: 60000 })
  doc.current = changed()
  const saved = JSON.parse(await readFile(paths.filename, "utf8"))
  saved.providers.nurel.models.pennyroyal.gateway.state = "ready"
  await writeFile(paths.filename, JSON.stringify(saved))
  await until(() => record.agents.nurel.state === "ready", "main's gateway model is loaded again")
  assert.equal(record.main, undefined, "and the home screen stops saying it cannot be used")
  stop.abort()
  await watching
})

test("a gateway's provider whose address is unreachable while the same gateway answers for another provider at a new one is a warning naming both and the connect that moves the team", async (t) => {
  const paths = await fixture(t)
  const gateway = await fakeGateway(t)
  const old = await vacantURL()
  // The split an earlier connect at the new address left: main on nurel-1 there, the team on nurel at the old one.
  const data = await gatewayRegistry()
  data.providers.nurel.baseURL = `${old}/v1`
  data.providers["nurel-1"] = { ...structuredClone(data.providers.nurel), baseURL: `${gateway.url}/v1` }
  data.main = "nurel-1/main"
  await writeFile(paths.filename, JSON.stringify(data))
  const record = connectionRecord(connectionAgents(data), { servers: connectionServers(data) })
  await connectAgents({ registry: data, record, publish: () => {}, filename: paths.filename, executable: paths.executable, env: { NUREL_CONNECT_KEY: KEY }, transport: fetch, signal: new AbortController().signal, intervalMs: 1 })
  const [from, to] = [new URL(old).host, new URL(gateway.url).host]
  assert.deepEqual([record.servers[from].state, record.servers[to].state, record.agents["coder-1"].state, record.agents.nurel.state], ["unreachable", "ready", "unreachable", "ready"])
  assert.ok(record.warnings.map(noteLine).includes(`nurel (${from}) is unreachable, but the same gateway nurel (system) answers at ${to} for nurel-1: /connect ${gateway.url} moves the team there.`), JSON.stringify(record.warnings))
  assert.deepEqual(JSON.parse(await readFile(paths.filename, "utf8")).providers.nurel.baseURL, `${old}/v1`, "only said: the registry is unchanged until the user connects")
  // A gateway that answers nowhere else has nothing to move to.
  delete data.providers["nurel-1"]
  data.main = "nurel/main"
  await writeFile(paths.filename, JSON.stringify(data))
  const alone = connectionRecord(connectionAgents(data), { servers: connectionServers(data) })
  await connectAgents({ registry: data, record: alone, publish: () => {}, filename: paths.filename, executable: paths.executable, env: { NUREL_CONNECT_KEY: KEY }, transport: fetch, signal: new AbortController().signal, intervalMs: 1 })
  assert.ok(!alone.warnings.some((note) => /the same gateway/.test(noteLine(note))), JSON.stringify(alone.warnings))
})

test("the record follows what main, the agents and the council use, and nothing they no longer use", () => {
  const data = registry()
  data.council = { members: { skeptic: { enabled: true, model: "ollama/review", description: "Skeptic" }, idle: { enabled: false, model: "lan/glm", description: "Off" } }, settings: {} }
  assert.deepEqual([...followedModels(data).keys()], ["lan/glm", "ollama/review"])
  const record = connectionRecord(connectionAgents(data), { now: 0, servers: connectionServers(data) })
  const first = followRegistry(record, data, new Map([...followedModels(data)].map(([reference, item]) => [reference, item.identity])), 1)
  assert.deepEqual([...first.hosts], [], "nothing new: the launch's checks cover it")
  const moved = structuredClone(data)
  moved.providers.lan.models.glm.id = "glm-next"
  Object.assign(moved.specialists["code-review"], { enabled: false })
  moved.council.members.skeptic.enabled = false
  const next = followRegistry(record, moved, first.identities, 2)
  assert.deepEqual([...next.hosts], ["gpu40.test:8080"], "main's model moved on its server: checked again")
  assert.deepEqual(Object.keys(record.agents), ["nurel"])
  assert.deepEqual(Object.keys(record.models), ["lan/glm"])
  assert.deepEqual([record.models["lan/glm"].state, next.changed], ["connecting", true])
  assert.equal(followRegistry(record, moved, next.identities, 3).changed, false, "an unchanged registry publishes nothing")
})
