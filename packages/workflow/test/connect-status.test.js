import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { connectionRecord, markServer, markAgent, markModel, finishConnection, connectionCounts, connectionLabel, connectionView } from "../src/connect-status.js"
import { cachedContexts, saveContexts } from "../src/context.js"
import { missionAgents } from "../src/ui/mission-model.js"
import { removeLast } from "./fixtures/remove-last.js"

const agents = [
  { id: "nurel", model: "lan/glm", server: "gpu40:8080" },
  { id: "code-review", model: "lan/review", server: "gpu40:8080" },
  { id: "muse-review", model: "gpu45/glimmer", server: "gpu45:11434" },
  { id: "image-to-text", model: "ollama/vision", server: "127.0.0.1:11434" },
]

test("a connection record starts with every server and agent connecting and counts them as they finish", () => {
  const record = connectionRecord(agents, { pid: 7, now: 1000 })
  assert.deepEqual(Object.keys(record.servers), ["gpu40:8080", "gpu45:11434", "127.0.0.1:11434"])
  assert.deepEqual(connectionCounts(record), { ready: 0, total: 4, done: false })
  // Agents still connecting to a loading server are loading, from when the server began.
  markServer(record, "gpu40:8080", "loading", { since: 2000 }, 2500)
  assert.equal(connectionLabel(record.servers["gpu40:8080"], 14000), "loading (12s)")
  const view = connectionView(record, { now: 14000, main: "nurel" })
  assert.equal(view.headline, "Connecting to your agents… 0/4 ready")
  assert.deepEqual(view.agents.nurel, { state: "loading", status: "loading", dim: true, notice: "server is loading its model (12s)" })
  assert.equal(view.prompt, "main's server is loading (12s); your message will send when it's ready")
  assert.equal(view.brief, "main's server loading 12s · sends when ready")
  assert.deepEqual(view.agents["muse-review"], { state: "connecting", status: "connecting", dim: true })
  markServer(record, "gpu40:8080", "ready", {}, 20000)
  markAgent(record, "nurel", "ready", {}, 20000)
  markAgent(record, "code-review", "ready", {}, 20000)
  markAgent(record, "image-to-text", "unreachable", { reason: "Cannot reach http://127.0.0.1:11434/api/tags: ECONNREFUSED" }, 20000)
  markAgent(record, "muse-review", "changed", { from: "glimmer", to: "ornith" }, 21000)
  // A changed agent is usable: the session's requests follow its model.
  assert.deepEqual(connectionCounts(record), { ready: 3, total: 4, done: false })
  assert.equal(connectionLabel(record.agents["image-to-text"]), "unreachable (Cannot reach http://127.0.0.1:11434/api/tags: ECONNREFUSED)")
  assert.equal(connectionLabel(record.agents["muse-review"]), "model changed")
  assert.equal(connectionLabel(record.agents.nurel), "ready")
  finishConnection(record, { warnings: [{ group: "models", text: "gpu45 now serves ornith (was glimmer)" }] }, 22000)
  assert.deepEqual(connectionCounts(record), { ready: 3, total: 4, done: true })
  // Survives the file it is written to.
  const done = connectionView(JSON.parse(JSON.stringify(record)), { now: 23000, main: "nurel" })
  assert.equal(done.active, false)
  assert.equal(done.headline, undefined)
  assert.equal(done.prompt, undefined, "main is ready: nothing to say beside the prompt")
  assert.deepEqual(Object.keys(done.agents).sort(), ["image-to-text", "muse-review"])
  assert.deepEqual(done.agents["image-to-text"], { state: "unreachable", status: "unreachable", problem: "Cannot reach http://127.0.0.1:11434/api/tags: ECONNREFUSED" })
  assert.equal(done.agents["muse-review"].notice, "now serves ornith (was glimmer)")
  assert.deepEqual(done.warnings, [{ group: "models", text: "gpu45 now serves ornith (was glimmer)" }])
  assert.deepEqual(connectionView(undefined), { active: false, agents: {}, models: {}, servers: {}, warnings: [] }, "no record (a launch that checked first) draws nothing")
})

test("main's prompt notice and an unusable main model come from the record", () => {
  const record = connectionRecord(agents.slice(0, 1), { now: 0 })
  assert.equal(connectionView(record, { now: 0, main: "nurel" }).prompt, "connecting to main's server…")
  markAgent(record, "nurel", "unreachable", { reason: "Model ID glm not advertised. Available: other" }, 1)
  const main = { model: "lan/glm", reason: "Model ID glm not advertised. Available: other", choices: [{ reference: "ollama/review", name: "qwen", destination: "127.0.0.1:11434" }] }
  finishConnection(record, { warnings: [], main }, 2)
  const view = connectionView(record, { now: 3, main: "nurel" })
  assert.equal(view.prompt, "main's model is unavailable; /models picks another model")
  assert.equal(view.brief, "main's model unavailable · /models")
  assert.deepEqual(view.main, main)
  assert.equal(connectionView(record, { now: 3, main: "thinker" }).prompt, undefined, "a main agent the record does not follow says nothing")
})

test("cards and sidebar rows show an idle agent's connection, dim while it connects, and real work over it", () => {
  const roster = (status) => ({ main: { id: "nurel", status: "idle", model: "GLM", enabled: true },
    specialists: [{ id: "code-review", kind: "agent", role: "reviewer", enabled: true, status }, { id: "image-to-text", kind: "vision", enabled: true, status: "enabled" }] })
  const record = connectionRecord(agents.filter((agent) => agent.id !== "muse-review"), { now: 0 })
  markServer(record, "gpu40:8080", "loading", { since: 0 }, 0)
  markAgent(record, "image-to-text", "unreachable", { reason: "Cannot reach 127.0.0.1:11434" }, 1)
  const connections = connectionView(record, { now: 5000, main: "nurel" })
  const cards = Object.fromEntries(missionAgents({ status: roster("enabled"), connections }).map((card) => [card.id, card]))
  assert.deepEqual([cards.nurel.statusText, cards.nurel.stateColor, cards.nurel.connecting, cards.nurel.notice], ["loading", "textMuted", true, "server is loading its model (5s)"])
  assert.deepEqual([cards["image-to-text"].statusText, cards["image-to-text"].stateColor, cards["image-to-text"].connecting, cards["image-to-text"].problem], ["unreachable", "error", false, "Cannot reach 127.0.0.1:11434"])
  // A reviewer already running shows its work, not its server's check.
  const busy = missionAgents({ status: roster("running"), connections }).find((card) => card.id === "code-review")
  assert.equal(busy.statusText, "reviewing", "what it does now, not its session's running")
  assert.equal(busy.connecting, false)
  const ready = missionAgents({ status: roster("enabled") }).find((card) => card.id === "nurel")
  assert.deepEqual([ready.connecting, ready.notice], [false, ""])
})

test("main shows how the model it runs on connects, never plain idle while that cannot serve", () => {
  // The screenshot's team: main and an agent on pennyroyal at gpu40, which stopped answering, and a
  // coder on a gateway role answered by qwen36.
  const record = connectionRecord([{ id: "nurel", model: "lan/pennyroyal", server: "gpu40:8001" }, { id: "beautifulux", model: "lan/pennyroyal", server: "gpu40:8001" },
    { id: "coder-1", model: "nurel/coder", server: "gpu40:8088" }], { now: 0, servers: [{ host: "gpu45:8082", checked: true }, { host: "openrouter.ai", checked: false }] })
  assert.deepEqual(Object.fromEntries(Object.entries(record.servers).map(([host, entry]) => [host, entry.state])),
    { "gpu40:8001": "connecting", "gpu40:8088": "connecting", "gpu45:8082": "connecting", "openrouter.ai": "unchecked" }, "every configured server, a cloud one never asked")
  markModel(record, "lan/pennyroyal", "unreachable", { reason: "http://gpu40:8001/v1/models: HTTP 502", name: "pennyroyal" }, 1000)
  markModel(record, "nurel/coder", "ready", { name: "@coder · qwen36", serves: "qwen36", gateway: true }, 1000)
  markServer(record, "gpu40:8001", "unreachable", { reason: "http://gpu40:8001/v1/models: HTTP 502" }, 1000)
  markServer(record, "gpu45:8082", "unreachable", { reason: "connect ECONNREFUSED" }, 1000)
  assert.deepEqual([record.agents.nurel.state, record.agents.beautifulux.state], ["unreachable", "unreachable"], "agents on one model share its state")
  const status = (main) => ({ main: { id: "nurel", main: true, status: "idle", enabled: true, model: "pennyroyal", reference: "lan/pennyroyal", destination: "gpu40:8001", ...main },
    specialists: [{ id: "coder-1", kind: "agent", role: "coder", enabled: true, status: "enabled", label: "idle", model: "@coder · qwen27b", reference: "nurel/coder", destination: "gpu40:8088" }] })
  const cards = (main, view = connectionView(record, { now: 2000, main: "nurel", mainModel: main?.reference ?? "lan/pennyroyal", mainServer: main?.destination ?? "gpu40:8001" })) =>
    Object.fromEntries(missionAgents({ status: status(main), connections: view }).map((card) => [card.id, card]))
  const usual = cards()
  assert.deepEqual([usual.nurel.statusText, usual.nurel.stateColor, usual.nurel.problem], ["unreachable", "error", "http://gpu40:8001/v1/models: HTTP 502"])
  assert.equal(usual.nurel.stateLabel, "unreachable", "the comms graph names it too, in place of idle")
  assert.deepEqual([usual["coder-1"].statusText, usual["coder-1"].model], ["idle", "@coder · qwen36"], "ready: the coder's own status, on the model answering for its role now")
  // /models switched main's chat to a model nothing else uses, on a server that stopped answering.
  const switched = cards({ reference: "spare/model", destination: "gpu45:8082", model: "spare" })
  assert.deepEqual([switched.nurel.statusText, switched.nurel.problem], ["unreachable", "connect ECONNREFUSED"], "its server's state stands for a model the record does not follow")
  assert.equal(connectionView(record, { now: 2000, main: "nurel", mainModel: "spare/model", mainServer: "gpu45:8082" }).brief, "main's model unavailable · /models")
  // Back: the next check says so, and main is idle again.
  markModel(record, "lan/pennyroyal", "ready", { name: "pennyroyal" }, 3000)
  assert.deepEqual([cards().nurel.statusText, cards().nurel.problem], ["idle", ""])
  // Saved on another model while the runtime still runs the old one: the saved model's check shows, as the user chose it last.
  markModel(record, "lan/pennyroyal", "ready", {}, 4000)
  record.models["lan/qwen"] = { server: "gpu40:8001", state: "connecting", since: 4000 }
  const pending = Object.fromEntries(missionAgents({ status: status({ pending: "change", change: "model", next: { reference: "lan/qwen", destination: "gpu40:8001", model: "qwen" } }),
    connections: connectionView(record, { now: 5000 }) }).map((card) => [card.id, card]))
  assert.deepEqual([pending.nurel.statusText, pending.nurel.connecting, pending.nurel.model], ["connecting", true, "pennyroyal"])
})

test("a gateway's states read as connection states: waiting on standby or while loading, unavailable offline", () => {
  const record = connectionRecord([{ id: "nurel", model: "nurel/main", server: "gw:8088" }, { id: "slow", model: "nurel/deepseek", server: "gw:8088" }, { id: "gone", model: "nurel/glm", server: "gw:8088" }], { now: 0 })
  markModel(record, "nurel/main", "loading", { gateway: true, since: 0 }, 0)
  markModel(record, "nurel/deepseek", "standby", { gateway: true, reason: "deepseek is not loaded on the gateway now (standby)" }, 0)
  markModel(record, "nurel/glm", "unavailable", { gateway: true, reason: "glm is offline on the gateway; requests fail until it is back" }, 0)
  const view = connectionView(record, { now: 7000, main: "nurel", mainModel: "nurel/main" })
  assert.deepEqual(view.models["nurel/main"], { state: "loading", status: "loading", dim: true, notice: "the gateway is loading it (7s); requests wait until it is ready" })
  assert.deepEqual(view.agents.slow, { state: "standby", status: "standby", notice: "deepseek is not loaded on the gateway now (standby)" })
  assert.deepEqual(view.agents.gone, { state: "unavailable", status: "unavailable", problem: "glm is offline on the gateway; requests fail until it is back" })
  assert.equal(connectionLabel(record.agents.gone), "unavailable (glm is offline on the gateway; requests fail until it is back)")
  assert.equal(view.brief, "main's server loading 7s · sends when ready")
  markModel(record, "nurel/main", "standby", { gateway: true }, 8000)
  assert.equal(connectionView(record, { main: "nurel", mainModel: "nurel/main" }).brief, "main's model on standby · waits")
  assert.deepEqual(connectionCounts(record), { ready: 0, total: 3, done: false })
})

test("context limits read from servers are reused by the next launch only while what the read depended on is unchanged", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-context-cache-"))
  removeLast(t, directory)
  const file = path.join(directory, "context-cache.json")
  const registry = () => ({ providers: {
    lan: { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: "http://gpu40:8080/v1", models: {
      glm: { id: "glm", context: 32768, outputMode: "server" }, pinned: { id: "glm", slot: 1, context: 524288, contextMode: "manual" } } },
    cloud: { kind: "openrouter", baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", models: { big: { id: "x/big", context: 200000 } } },
  } })
  assert.deepEqual([...await cachedContexts(file, registry())], [], "no cache yet")
  const read = registry()
  Object.assign(read.providers.lan.models.glm, { context: 393216, serverOutput: 8192 })
  read.providers.lan.models.pinned.context = 262144
  await saveContexts(file, read, [
    { model: "lan/glm", context: 393216, source: "llama.cpp /slots (per slot)" },
    { model: "lan/pinned", context: 262144, source: "llama.cpp /slots (below the configured context)" },
    { model: "cloud/big", context: 200000, source: "configured" },
    { model: "lan/other", context: 32768, source: "configured fallback", error: "busy" },
  ])
  const saved = JSON.parse(await readFile(file, "utf8"))
  assert.deepEqual(Object.keys(saved.models), ["lan/glm", "lan/pinned"], "configured values and failed reads are not cached")
  const next = registry()
  assert.deepEqual([...await cachedContexts(file, next)], ["lan/glm", "lan/pinned"])
  assert.deepEqual([next.providers.lan.models.glm.context, next.providers.lan.models.glm.serverOutput, next.providers.lan.models.pinned.context], [393216, 8192, 262144])
  // A lower manual ceiling wins over the cached allocation.
  const lowered = registry()
  lowered.providers.lan.models.pinned.context = 131072
  await cachedContexts(file, lowered)
  assert.equal(lowered.providers.lan.models.pinned.context, 131072)
  // Another upstream model, slot or server makes an entry stale.
  const moved = registry()
  moved.providers.lan.models.glm.id = "glm-next"
  moved.providers.lan.models.pinned.slot = 0
  assert.deepEqual([...await cachedContexts(file, moved)], [])
  assert.equal(moved.providers.lan.models.glm.context, 32768)
  await writeFile(file, "{ not json")
  assert.deepEqual([...await cachedContexts(file, registry())], [], "a damaged cache is ignored")
})
