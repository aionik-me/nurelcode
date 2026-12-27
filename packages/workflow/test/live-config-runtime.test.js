import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { selectModel } from "../src/agents.js"
import { liveFiles, LIVE_VARIABLE, readRunning, requestReload } from "../src/live-config.js"
import { privateEnvironment } from "../src/privacy.js"
import { loadRegistry, saveRegistry, updateRegistry } from "../src/registry.js"
import { setMainModel } from "../src/agent-admin.js"
import { transcript } from "../src/engine/index.js"
import { freePort, runtimeReady, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// Main and a reviewer on lan/a; lan/b and lan/c offered, so the running configuration has them.
// lan/b's window is small enough that a long turn on it overflows.
function liveRegistry() {
  return { version: 1, main: "lan/a", compaction: { auto: true, prune: false }, providers: { lan: { kind: "openai-compatible", baseURL: "http://live-config.invalid/v1", models: {
    a: { id: "model-a", name: "Model A", tools: true, context: 65536, contextMode: "manual", output: 2048 },
    b: { id: "model-b", name: "Model B", tools: true, context: 16384, contextMode: "manual", output: 2048, offered: true },
    c: { id: "model-c", name: "Model C", tools: true, context: 65536, contextMode: "manual", output: 2048, offered: true },
    d: { id: "model-d", name: "Model D", tools: true, context: 65536, contextMode: "manual", output: 2048 },
  } } }, specialists: {
    "code-review": { kind: "agent", enabled: true, model: "lan/a", description: "Review changes", prompt: "Review.", steps: 8 },
  } }
}

test("installed runtime: in the terminal UI main's next turn runs on the model chosen since, its summary on that model's window, whatever model the chat kept, and a reviewer keeps its own", {
  skip: !executable, timeout: 180000,
}, (t) => withRuntimeFixture({ name: "live-main-model", timeout: 180000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  const setup = await sandbox(directory, liveRegistry(), { fill: { prompt_tokens: 15000, completion_tokens: 20 }, live: true })
  const server = await serve(run, setup)
  const outcome = await Promise.resolve().then(async () => {
    const turn = async (sessionID, agent, model, text) => {
      const before = (await setup.requests()).length
      await server.api("POST", `/session/${sessionID}/message`, { agent, ...(model ? { model: { providerID: "lan", modelID: model } } : {}), parts: [{ type: "text", text }] })
      return (await setup.requests()).slice(before).map((item) => item.model)
    }
    const chat = await server.api("POST", "/session", {})
    assert.deepEqual(await turn(chat.id, "nurel", "a", "First turn"), ["model-a"])
    // As the agent manager and /models choose it; the terminal UI then sends the model it shows for
    // main, main's model at launch.
    await setMainModel(setup.filename, setup.project, "lan/b", "lan/a")
    assert.deepEqual(await turn(chat.id, "nurel", "a", "Second turn"), ["model-b"], "main's next turn runs on its new model")
    const asked = (await server.api("GET", `/session/${chat.id}/message`)).filter((message) => message.info.role === "user" && message.parts.some((part) => part.text === "Second turn"))
    assert.deepEqual(asked.map((message) => `${message.info.model.providerID}/${message.info.model.modelID}`), ["lan/b"], "the session records the model the turn ran on")
    // A model the chat kept that is no choice of NurelCode's (an offered one, as a resumed session's last
    // model is) runs main's, and the session records that one.
    assert.deepEqual(await turn(chat.id, "nurel", "c", "Kept model"), ["model-b"])
    assert.equal((await loadRegistry(setup.filename, setup.project)).main, "lan/b")
    // A turn without a model (a team wake, a bridge delivery) is main's own: it moves too.
    const other = await server.api("POST", "/session", {})
    assert.deepEqual(await turn(other.id, "nurel", undefined, "Woken"), ["model-b"])
    // A turn that fills lan/b's smaller window is summarized on lan/b against lan/b's limits; on lan/a's
    // window it would fit. The summary now fits instead of being refused, then Native continues
    // the original turn on that same model. Tool presence cannot distinguish these boundaries:
    // a summary may go as the runtime's plain request, without the session's tools, and its continuation still offers them.
    const full = await server.api("POST", "/session", {})
    const before = (await setup.requests({ includeSummaries: true })).length
    assert.deepEqual(await turn(full.id, "nurel", "a", "Fill the window"), ["model-b", "model-b"])
    assert.deepEqual((await setup.requests({ includeSummaries: true })).slice(before).map((item) => [item.model, item.agent, item.summary]),
      [["model-b", "nurel", false], ["model-b", transcript.summaryAgent, true], ["model-b", "nurel", false]],
      "one normal request, one summary and its one Native continuation all use the chosen model")
    const compacted = await server.api("GET", `/session/${full.id}/message`)
    const summary = compacted.find((message) => message.info.role === "assistant" && message.info.summary === true)
    assert.deepEqual([summary?.info.agent, summary?.info.providerID, summary?.info.modelID, summary?.info.finish, summary?.info.error], [transcript.summaryAgent, "lan", "b", "stop", undefined])
    assert.ok(compacted.find((message) => message.info.id === summary.info.parentID)?.parts.some((part) => part.type === "compaction" && part.auto === true))
    const continued = compacted.slice(compacted.indexOf(summary) + 1).find((message) => message.info.role === "user"
      && message.parts.some((part) => part.type === "text" && part.synthetic === true && part.text === transcript.continueText))
    assert.deepEqual([continued?.info.model.providerID, continued?.info.model.modelID], ["lan", "b"])
    const final = compacted.find((message) => message.info.role === "assistant" && message.info.parentID === continued.info.id)
    assert.deepEqual([final?.info.providerID, final?.info.modelID, final?.info.finish, final?.info.error], ["lan", "b", "stop", undefined])
    assert.deepEqual(await turn(full.id, "nurel", "b", "Go on"), ["model-b"])
    // Main chosen again: the chat that ran on the old main follows it.
    await setMainModel(setup.filename, setup.project, "lan/c", "lan/b")
    assert.deepEqual(await turn(full.id, "nurel", "b", "On the old main"), ["model-c"])
    // A model this configuration lacks waits for the reload: until then main runs on the runtime's own.
    await updateRegistry(setup.filename, (current) => selectModel(current, "lan/d"), { workspace: setup.project })
    assert.deepEqual(await turn(other.id, "nurel", "a", "Not configured"), ["model-a"])
    // A reviewer runs on its own model.
    const review = await server.api("POST", "/session", {})
    assert.deepEqual(await turn(review.id, "code-review", "a", "Review this"), ["model-a"])
  }).then(() => undefined, (error) => error)
  server.stop.abort()
  const ended = await server.exited
  if (outcome) throw outcome
  assert.doesNotMatch(ended.stderr, /failed to load plugin|plugin config hook failed/)
}))

test("installed runtime: once nothing runs, the runtime reloads onto the agents as saved, leaving a running turn to finish", {
  skip: !executable, timeout: 180000,
}, (t) => withRuntimeFixture({ name: "live-reload", timeout: 180000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  const setup = await sandbox(directory, liveRegistry(), { live: true })
  const server = await serve(run, setup)
  const outcome = await Promise.resolve().then(async () => {
    const launched = await until(() => readRunning(setup.live), "the first running.json")
    assert.equal(launched.roster.coordinator.reference, "lan/a")
    assert.deepEqual(launched.switchable.toSorted(), ["lan/a", "lan/b", "lan/c"])
    const chat = await server.api("POST", "/session", {})
    const held = server.api("POST", `/session/${chat.id}/message`, { agent: "nurel", model: { providerID: "lan", modelID: "a" }, parts: [{ type: "text", text: "Hold this turn" }] })
    await until(async () => (await setup.requests()).length > 0, "the held turn's request")
    // A chat agent on a model the launch did not configure, and the reviewer made a chat agent too.
    await updateRegistry(setup.filename, (current) => ({ ...current, specialists: { ...current.specialists,
      "code-review": { ...current.specialists["code-review"], role: "primary" },
      helper: { kind: "agent", role: "primary", enabled: true, model: "lan/d", description: "Talks about the fixture", steps: 8 } } }), { workspace: setup.project })
    await requestReload(setup.live)
    await setTimeout(2000)
    assert.equal((await readRunning(setup.live)).at, launched.at, "a running turn holds the reload")
    assert.ok(await readFile(liveFiles(setup.live).reload, "utf8"), "the request waits")
    const released = performance.now()
    await writeFile(setup.release, "")
    const answered = await held
    assert.equal(answered.info.finish, "stop", "the turn finished on its own")
    assert.equal(answered.info.error, undefined)
    // The runtime starts the disposed Instance again on its next request; the terminal UI makes one at once.
    const reloaded = await until(async () => {
      await server.api("GET", "/agent")
      const record = await readRunning(setup.live)
      return record.at !== launched.at && record.roster.specialists.some((item) => item.id === "helper") ? record : undefined
    }, "the reloaded running.json")
    t.diagnostic(`reloaded ${Math.round(performance.now() - released)} ms after the turn was released`)
    assert.deepEqual(reloaded.roster.specialists.map((item) => [item.id, item.role, item.reference]), [["code-review", "primary", "lan/a"], ["helper", "primary", "lan/d"]])
    assert.ok(reloaded.switchable.includes("lan/d"))
    const agents = Object.fromEntries((await server.api("GET", "/agent")).map((agent) => [agent.name, agent]))
    assert.deepEqual([agents.helper?.mode, agents.helper?.model?.modelID, agents["code-review"]?.mode], ["primary", "d", "primary"])
    const before = (await setup.requests()).length
    await server.api("POST", `/session/${chat.id}/message`, { agent: "helper", parts: [{ type: "text", text: "Hello helper" }] })
    assert.deepEqual((await setup.requests()).slice(before).map((item) => item.model), ["model-d"], "the same session talks to the new chat agent on its model")
    // Nothing saved since: a request changes nothing.
    await requestReload(setup.live)
    const again = await until(async () => {
      await server.api("GET", "/agent")
      const record = await readRunning(setup.live)
      return record.at !== reloaded.at ? record : undefined
    }, "the answer to an unchanged request")
    assert.deepEqual(again.roster, reloaded.roster)
  }).then(() => undefined, (error) => error)
  server.stop.abort()
  const ended = await server.exited
  if (outcome) throw outcome
  assert.doesNotMatch(ended.stderr, /failed to load plugin|plugin config hook failed/)
}))

async function sandbox(directory, registry, { fill, live } = {}) {
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project", "live"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const project = path.join(directory, "project")
  const trace = path.join(directory, "requests.jsonl")
  const release = path.join(directory, "release")
  // As the launcher configures a launch of NurelCode's terminal UI, whose turns this server receives.
  const config = buildConfig(registry, filename, project, process.env, new Set(), { terminal: true })
  config.plugin.unshift([new URL("./fixtures/live-config-provider.js", import.meta.url).href, { trace, release, fill }])
  return { filename, project, release, live: path.join(directory, "live"),
    requests: async (options = {}) => (await readFile(trace, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
      .filter((item) => item.event === "request" && typeof item.agent === "string" && !transcript.isAuxiliaryAgent(item.agent)
        && (options.includeSummaries || item.agent !== transcript.summaryAgent)),
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ...(live ? { [LIVE_VARIABLE]: path.join(directory, "live") } : {}) } }
}

async function serve(run, setup, attempt = 1) {
  const port = await freePort()
  const stop = new AbortController()
  const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: setup.project, env: setup.env }, { name: `serve-${attempt}`, timeout: 170000, stop: stop.signal })
  const base = `http://127.0.0.1:${port}`
  const query = `directory=${encodeURIComponent(setup.project)}`
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}${query}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route} ${response.status}: ${text.slice(0, 400)}`)
    return text ? JSON.parse(text) : undefined
  }
  const failure = await runtimeReady(`${base}/session?${query}`, exited)
  if (!failure) return { api, stop, exited }
  stop.abort()
  await exited.catch(() => undefined)
  if (attempt < 3 && /EADDRINUSE|in use/i.test(failure.message)) return serve(run, setup, attempt + 1)
  throw failure
}

async function until(check, label, timeout = 30000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await check().catch(() => undefined)
    if (value) return value
    await setTimeout(100)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
