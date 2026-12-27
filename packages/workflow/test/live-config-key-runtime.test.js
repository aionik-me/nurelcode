import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { keyStore, loadKeys } from "../src/keys.js"
import { LIVE_VARIABLE, readRunning } from "../src/live-config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: a saved key changed during main's turn reloads once idle and reaches the next request on the same model", {
  skip: !executable, timeout: 90000,
}, (t) => withRuntimeFixture({ name: "live-key-rotation", timeout: 90000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
  for (const folder of ["home", "config", "data", "state", "cache", "live", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "Key fixture"], ["config", "user.email", "key@invalid.example"]]) await execute("git", args, { cwd: project })
  await writeFile(path.join(project, "README.md"), "Private key-rotation fixture.\n")
  for (const args of [["add", "README.md"], ["commit", "-qm", "fixture base"]]) await execute("git", args, { cwd: project })
  const gate = Promise.withResolvers()
  const requests = []
  const provider = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const number = requests.length + 1
    requests.push({ number, model: body.model, credential: request.headers.authorization === "Bearer fixture-before" ? "initial" : request.headers.authorization === "Bearer fixture-after" ? "rotated" : "unknown" })
    if (number === 1) await gate.promise
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: `fixture-${number}`, choices: [{ index: 0, delta: { content: `Fixture answer ${number}.` }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve))
  t.after(() => { gate.resolve(); provider.closeAllConnections(); return new Promise((resolve) => provider.close(resolve)) })
  const live = path.join(directory, "live")
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    NURELCODE_KEY_STORE: "file", NURELCODE_BROWSER: path.join(directory, "browser-disabled"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", [LIVE_VARIABLE]: live }
  const keys = keyStore({ env })
  await keys.set("FIXTURE_LIVE_KEY", "fixture-before")
  assert.deepEqual(await loadKeys(["FIXTURE_LIVE_KEY"], env, keys), ["FIXTURE_LIVE_KEY"])
  const registry = { version: 1, main: "fixture/main", specialists: {}, providers: { fixture: {
    kind: "openai-compatible", baseURL: `http://127.0.0.1:${provider.address().port}/v1`, apiKeyEnv: "FIXTURE_LIVE_KEY",
    models: { main: { id: "fixture-main", tools: true, context: 32768, outputMode: "server" } },
  } } }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(buildConfig(registry, filename, project, env, new Set(), { terminal: true }))
  const port = await freePort()
  const stop = new AbortController()
  const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: "serve", timeout: 85000, stop: stop.signal })
  const api = async (method, route, body, timeout = 5000) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}?directory=${encodeURIComponent(project)}`, { method, signal: AbortSignal.timeout(timeout),
      headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}: ${text.slice(0, 400)}`)
    return text ? JSON.parse(text) : undefined
  }
  const outcome = await Promise.resolve().then(async () => {
    await until(() => api("GET", "/session").then(() => true, () => false), "the private runtime", 30000)
    const launched = await until(() => readRunning(live), "the first running marker")
    // A supplied title keeps the runtime's background title request out of this two-turn fixture.
    const session = await api("POST", "/session", { title: "Private key rotation fixture" })
    const held = api("POST", `/session/${session.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Hold this private fixture turn." }] }, 30000)
    void held.catch(() => {})
    await until(() => requests.length === 1, "the held provider request")
    assert.equal(requests[0].credential, "initial")
    assert.equal((await api("GET", "/session/status"))[session.id]?.type, "busy", "the fixture holds main's actual turn")
    await keys.set("FIXTURE_LIVE_KEY", "fixture-after")
    await setTimeout(1200)
    assert.equal((await readRunning(live)).at, launched.at, "key rotation must not dispose an Instance whose main turn is running")
    assert.equal((await api("GET", "/session/status"))[session.id]?.type, "busy", "main is still running when the key changes")
    assert.equal(requests.length, 1, "the held turn must not be replayed during key rotation")
    gate.resolve()
    const answered = await held
    assert.equal(answered.info.finish, "stop")
    assert.equal(answered.info.error, undefined)
    // No explicit reload request: the saved-key marker itself must trigger the reload.
    const reloaded = await until(async () => {
      await api("GET", "/agent")
      const current = await readRunning(live)
      return current?.at !== launched.at ? current : undefined
    }, "the automatic saved-key reload")
    assert.equal(reloaded.problem, undefined)
    const next = await api("POST", `/session/${session.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Answer this next private fixture turn." }] }, 15000)
    assert.equal(next.info.error, undefined)
    assert.deepEqual(requests.map((request) => [request.model, request.credential]), [["fixture-main", "initial"], ["fixture-main", "rotated"]])
    await writeFile(path.join(directory, "key-rotation-proof.json"), JSON.stringify({ session: session.id, providerRequests: requests, heldTurnFinished: answered.info.finish,
      automaticReload: true, explicitReloadRequested: false, runningMarkerChanged: reloaded.at !== launched.at, browserLaunches: 0, realInferenceCalls: 0 }, null, 2), { mode: 0o600 })
  }).then(() => undefined, (error) => error)
  gate.resolve()
  stop.abort()
  const ended = await exited
  await writeFile(path.join(directory, "key-rotation-requests.json"), JSON.stringify({ providerRequests: requests }, null, 2), { mode: 0o600 })
  if (outcome) throw outcome
  assert.doesNotMatch(ended.stderr, /failed to load plugin|plugin config hook failed/)
}))

async function until(read, label, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await setTimeout(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
