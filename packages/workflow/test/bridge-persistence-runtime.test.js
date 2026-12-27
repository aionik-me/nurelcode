import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { test } from "node:test"

const executable = process.env.NURELCODE_TEST_OPENCODE
const source = new URL("../", import.meta.url)
const { buildConfig } = await import(new URL("src/config.js", source))
const { privateEnvironment } = await import(new URL("src/privacy.js", source))
const { withRuntimeFixture, seedRuntimePlugins } = await import(new URL("src/runtime-sandbox.js", source))
const { freePort, runtimeReady } = await import(new URL("test/fixtures/runtime-process.js", source))
const { initBridge, post, readState } = await import(new URL("src/bridge.js", source))
const { teamStore } = await import(new URL("src/team-store.js", source))
const { attachSession, detachSession } = await import(new URL("src/team-attach.js", source))
const { pluginModules } = await import(new URL("src/engine/index.js", source))
const until = async (check, timeout = 15000) => {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await check()
    if (value) return value
    await setTimeout(60)
  }
  throw new Error("Private Bridge admission observation exceeded its bound")
}
test("Bridge confirms persistence before its cursor, resumes a held admission once, and deduplicates an unobserved persisted delivery", { skip: !executable, timeout: 100000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 95000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
  const modules = await pluginModules(process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
  assert.ok(modules)
  const manifest = JSON.parse(await readFile(path.join(modules, "@opencode-ai/sdk/package.json"), "utf8"))
  const { createOpencodeClient } = await import(pathToFileURL(path.join(modules, "@opencode-ai/sdk", manifest.exports["./client"].import)).href)
  for (const folder of ["home", "config", "data/opencode", "cache", "state", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  const store = await teamStore(project)
  const settings = await initBridge(project, { exchange: path.join(directory, "exchange"), peers: ["claude"] })
  const registry = JSON.parse(await readFile(new URL("registry.example.json", source), "utf8"))
  registry.specialists = {}
  registry.compaction = { auto: false, prune: false }
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "bridge-admission-fixture", context: 524288, contextMode: "manual", generation: { thinkingTokens: "server" } })
  const filename = path.join(directory, "registry.json")
  await writeFile(filename, JSON.stringify(registry))
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
  const phase = path.join(directory, "phase.txt")
  const requests = path.join(directory, "requests.jsonl")
  const admissions = path.join(directory, "admissions.jsonl")
  const blocked = path.join(directory, "blocked.json")
  await writeFile(phase, "normal")
  const config = buildConfig(registry, filename, project)
  config.agent.title = { disable: true }
  config.agent.summary = { disable: true }
  const bridge = config.plugin.find(([url]) => url.endsWith("/bridge-plugin.js"))
  assert.ok(bridge)
  bridge[1].intervalMs = 100
  config.plugin.unshift([new URL("./fixtures/bridge-persistence-provider.js", import.meta.url).href, { source: source.href, phase, requests, admissions, blocked }])
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const client = createOpencodeClient({ baseUrl })
  const current = { stop: undefined, running: undefined }
  const waits = []
  const start = async (label) => {
    current.stop = new AbortController()
    current.running = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: label, timeout: 70000, stop: current.stop.signal })
      .then((value) => ({ value }), (error) => ({ error: error.message }))
    assert.equal(await runtimeReady(`${baseUrl}/global/health`, current.running, { timeout: 10000, attempt: 500 }), null)
  }
  const stop = async () => {
    if (!current.running) return
    current.stop.abort()
    const joined = await current.running
    waits.push(joined)
    current.running = undefined
    await writeFile(path.join(directory, "native-server-waits.json"), JSON.stringify(waits))
    assert.ok(joined.value, JSON.stringify(joined))
  }
  const attachment = { session: undefined }
  const heartbeat = setInterval(() => { if (attachment.session) void attachSession(store, attachment.session).catch(() => {}) }, 1000)
  const messages = async (sessionID = attachment.session) => {
    const response = await client.session.messages({ path: { id: sessionID }, query: { directory: project }, signal: AbortSignal.timeout(5000) })
    assert.ifError(response.error)
    return response.data
  }
  const visible = (items, number) => items.find((message) => message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text.includes(`<bridge-message id="${number}"`)))
  const complete = (number) => until(async () => {
    const items = await messages()
    const user = visible(items, number)
    return user && items.find((message) => message.info.role === "assistant" && message.info.parentID === user.info.id && message.info.time.completed && message.info.finish === "stop") ? items : false
  })
  const sendPeer = (subject, body) => post({ ...settings, as: "claude", peers: ["nurel"] }, { to: "nurel", kind: "note", subject, body })
  try {
    await start("private-bridge-admission-before")
    const created = await client.session.create({ query: { directory: project }, body: { title: "Private Bridge admission" }, signal: AbortSignal.timeout(10000) })
    assert.ifError(created.error)
    attachment.session = created.data.id
    await attachSession(store, attachment.session)
    const seed = await client.session.prompt({ path: { id: attachment.session }, query: { directory: project }, body: { agent: "nurel", parts: [{ type: "text", text: "Initialize the private Bridge fixture" }] }, signal: AbortSignal.timeout(15000) })
    assert.ifError(seed.error)
    const first = await sendPeer("Healthy before restart", "BRIDGE-HEALTHY-BEFORE")
    const before = await complete(first)
    await until(async () => (await readState(project, settings)).delivered === first)
    assert.ok(!(await readState(project, settings)).open.includes(first), "an actual fast reply is not re-added when its cursor commits")
    await writeFile(phase, "hold")
    const interrupted = await sendPeer("Interrupted request", "BRIDGE-INTERRUPTED-BODY: preserve this exact private request")
    const gate = await until(() => readFile(blocked, "utf8").then(JSON.parse, () => false))
    assert.equal(gate.sessionID, attachment.session)
    await setTimeout(2200)
    const heldState = await readState(project, settings)
    const heldMessages = await messages()
    assert.equal(heldState.delivered, first, "async acceptance must not advance the durable cursor")
    assert.equal(visible(heldMessages, interrupted), undefined, "the Native admission gate precedes persistence")
    assert.deepEqual(heldState.deliverySessions, [attachment.session])
    await stop()
    await writeFile(phase, "normal")
    await start("private-bridge-admission-after")
    const resumed = await complete(interrupted)
    await until(async () => (await readState(project, settings)).delivered === interrupted)
    assert.equal(resumed.filter((message) => visible([message], interrupted)).length, 1)
    const peerPart = visible(resumed, interrupted).parts.find((part) => part.metadata?.nurelBridge)
    assert.equal(peerPart.metadata.nurelPeer, true)
    assert.equal(peerPart.synthetic, undefined)
    assert.equal(peerPart.ignored, undefined)
    await writeFile(phase, "hold-model")
    const modelHeld = await sendPeer("Persistence precedes model completion", "BRIDGE-MODEL-STILL-WORKING")
    await until(async () => (await readState(project, settings)).delivered === modelHeld)
    const working = await messages()
    const workingUser = visible(working, modelHeld)
    assert.ok(workingUser)
    assert.equal(working.some((message) => message.info.role === "assistant" && message.info.parentID === workingUser.info.id && message.info.time.completed), false)
    await writeFile(phase, "normal")
    await complete(modelHeld)
    await writeFile(phase, "hide-receipt")
    const unobserved = await sendPeer("Persisted before confirmation", "BRIDGE-PERSISTED-UNOBSERVED")
    const persisted = await until(async () => { const items = await messages(); return visible(items, unobserved) ? items : false })
    await setTimeout(600)
    assert.equal((await readState(project, settings)).delivered, modelHeld, "the private receipt gate keeps Bridge from observing this actual persisted part")
    const original = attachment.session
    attachment.session = undefined
    await detachSession(store)
    await stop()
    await writeFile(phase, "normal")
    await start("private-bridge-unobserved-after")
    const next = await client.session.create({ query: { directory: project }, body: { title: "Different shown coordinator" }, signal: AbortSignal.timeout(5000) })
    assert.ifError(next.error)
    attachment.session = next.data.id
    await attachSession(store, attachment.session)
    await until(async () => (await readState(project, settings)).delivered === unobserved)
    const recovered = await messages(original)
    assert.equal(recovered.filter((message) => visible([message], unobserved)).length, 1, "saved peer keys deduplicate in the previous destination after a shown-session change")
    assert.equal(visible(await messages(), unobserved), undefined, "a persisted request is not duplicated into the new session")
    assert.equal(visible(recovered, unobserved).info.id, visible(persisted, unobserved).info.id)
    const final = await sendPeer("Healthy after recovery", "BRIDGE-HEALTHY-AFTER")
    const completed = await complete(final)
    assert.ok(visible(completed, final).parts.some((part) => part.type === "text" && part.text.startsWith("[Bridge] You coordinate work for claude")),
      "deduplicating the previous session's request does not suppress the new shown session's first Bridge contract")
    await until(async () => (await readState(project, settings)).delivered === final)
    assert.deepEqual((await readState(project, settings)).deliverySessions, [])
    await writeFile(path.join(directory, "bridge-persistence-result.json"), JSON.stringify({ sessionID: original, nextSessionID: attachment.session, first, interrupted, modelHeld, unobserved, final,
      heldState, gate, heldMessages, resumed, working, persisted, recovered, finalHistory: await messages(), finalState: await readState(project, settings), waits }))
    t.diagnostic(`Private actual Bridge persistence evidence: ${directory}`)
  } finally {
    clearInterval(heartbeat)
    await detachSession(store)
    await stop()
  }
}))
