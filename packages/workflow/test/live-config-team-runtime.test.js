import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { LIVE_VARIABLE, readRunning, requestReload } from "../src/live-config.js"
import { privateEnvironment } from "../src/privacy.js"
import { updateRegistry } from "../src/registry.js"
import { setMainModel } from "../src/agent-admin.js"
import { teamStore } from "../src/team-store.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

// One llama.cpp-style server with three slots: the coordinator on 0, the reviewer on 1, the coder on 2,
// each following a script. The held role's second request waits until release() is called.
async function teamServer(t, held) {
  const requests = []
  const turns = { coder: 0, reviewer: 0 }
  const gate = Promise.withResolvers()
  const reached = Promise.withResolvers()
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const scripts = {
    coder: [call("read", { filePath: "src/api/account.js" }), call("write", { filePath: "src/api/account.js", content: "export const account = 2\n" }),
      call("workflow_task_commit", { message: "feat: set the account to 2" }), call("workflow_review_request", { reviewer: "code-review" })],
    reviewer: [call("read", { filePath: "src/api/account.js" }), call("workflow_review_diff", {}), call("workflow_review_diff", { path: "src/api/account.js" }),
      call("workflow_review_verdict", { approved: true, findings: "The account is now 2 as required; no defects." })],
  }
  const coordinator = (body) => {
    const recent = body.messages.slice(body.messages.findLastIndex((message) => message.role === "user"))
    if (recent.some((message) => message.role === "tool")) return { content: "The coder is assigned; I am ending my turn." }
    if (!JSON.stringify(recent[0]).includes("Have glm-coder")) return { content: "Noted." }
    return call("workflow_task_start", { agent: "glm-coder", title: "Set the account", prompt: "Set the exported account in src/api/account.js to 2, commit it and request a code-review.", paths: ["src/api/**"] })
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const role = ["coordinator", "reviewer", "coder"][body.id_slot]
    requests.push(role)
    if (role === held && turns[role] === 1) {
      reached.resolve()
      await gate.promise
    }
    const delta = role === "coordinator" ? coordinator(body) : scripts[role][turns[role]++] ?? { content: `${role} finished.` }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { gate.resolve(); return new Promise((resolve) => server.close(resolve)) })
  return { requests, reached: reached.promise, release: gate.resolve, url: `http://127.0.0.1:${server.address().port}/v1` }
}

for (const held of ["coder", "reviewer"]) test(`installed runtime: the runtime reloads while a ${held}'s turn runs, and the task finishes as it would have`, {
  skip: !executable, timeout: 240000,
}, (t) => withRuntimeFixture({ name: `live-team-${held}`, timeout: 240000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  for (const folder of ["home", "config", "data/opencode", "state", "cache", "live", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "Live fixture"], ["config", "user.email", "fixture@invalid.example"]]) await execute("git", args, { cwd: project })
  await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
  for (const args of [["add", "src"], ["commit", "-qm", "fixture base"]]) await execute("git", args, { cwd: project })
  const server = await teamServer(t, held)
  const registry = teamRegistry()
  registry.providers.lan.baseURL = server.url
  registry.team = { ...registry.team, test: "grep -q 'account = 2' src/api/account.js" }
  const filename = path.join(directory, "registry.json")
  await writeFile(filename, JSON.stringify(registry))
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
  const live = path.join(directory, "live")
  const port = await freePort()
  const stop = new AbortController()
  const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"),
    XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)), [LIVE_VARIABLE]: live } }, { name: "serve", timeout: 230000, stop: stop.signal })
  const outcome = await Promise.resolve().then(async () => {
    const base = `http://127.0.0.1:${port}`
    const query = `directory=${encodeURIComponent(project)}`
    const api = async (method, route, body) => {
      const response = await fetch(`${base}${route}?${query}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${route} ${response.status}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : undefined
    }
    // A server that accepts the connection but never answers must not outlast the bound.
    await until(() => fetch(`${base}/session?${query}`, { signal: AbortSignal.timeout(5000) }).then((response) => response.ok, () => false), "the server", 60000)
    const launched = await until(() => readRunning(live), "the first running.json")
    const main = await api("POST", "/session", {})
    await api("POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Have glm-coder set the account to 2 and get it reviewed" }] })
    await server.reached
    const store = await teamStore(project)
    const [task] = await store.tasks({ activeOnly: true })
    // A chat agent saved meanwhile, as the agent manager saves one; the terminal UI then asks.
    await updateRegistry(filename, (current) => ({ ...current, specialists: { ...current.specialists,
      thinker: { kind: "agent", role: "primary", enabled: true, model: "lan/glm", description: "Talks while the coder works", steps: 8 } } }), { workspace: project })
    await requestReload(live)
    const reloaded = await until(async () => {
      await api("GET", "/agent")
      const record = await readRunning(live)
      return record.at !== launched.at && record.roster.specialists.some((item) => item.id === "thinker") ? record : undefined
    }, `a reload while the ${held} works`)
    assert.ok(reloaded, "the runtime reloaded with the turn still held")
    assert.equal((await store.task(task.id)).lastError, null)
    server.release()
    const finished = await until(async () => {
      const current = await store.task(task.id)
      return ["ready", "merged", "failed", "cancelled", "timed-out", "rejected"].includes(current.state) || current.phase === "interrupted" ? current : undefined
    }, "the task to finish", 150000)
    // Ready: its review approved it and its gate passed.
    assert.deepEqual([finished.state, finished.lastError], ["ready", null], JSON.stringify(finished))
    // Every turn ran once: nothing was interrupted, resumed or replayed across the reload.
    assert.deepEqual(Object.fromEntries(["coordinator", "coder", "reviewer"].map((role) => [role, server.requests.filter((item) => item === role).length])), { coordinator: 2, coder: 5, reviewer: 5 })
  }).then(() => undefined, (error) => error)
  stop.abort()
  const ended = await exited
  if (outcome) throw outcome
  assert.doesNotMatch(ended.stderr, /failed to load plugin|plugin config hook failed|Team runtime unavailable/)
}))

// The user's report: main was switched to a model the team did not run before, the runtime reloaded
// onto it, and each turn of main was still refused ("switch main back to <the old main>"): the team
// kept the scheduler it made for the launch's lanes. A turn sent on a model the session kept from
// before runs on main's model too, instead of being refused.
test("installed runtime: in a coding team, main switched to a new model runs its next turn there once the runtime reloads, and a turn on a model the session kept runs on main", {
  skip: !executable, timeout: 240000,
}, (t) => withRuntimeFixture({ name: "live-team-main", timeout: 240000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  for (const folder of ["home", "config", "data/opencode", "state", "cache", "live", "project/src"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "Live fixture"], ["config", "user.email", "fixture@invalid.example"]]) await execute("git", args, { cwd: project })
  await writeFile(path.join(project, "src/index.js"), "export const value = 1\n")
  for (const args of [["add", "src"], ["commit", "-qm", "fixture base"]]) await execute("git", args, { cwd: project })
  const team = await teamServer(t)
  // The model main moves to: on a server of its own, which the launch's configuration never named.
  const asked = []
  const other = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    asked.push(JSON.parse(Buffer.concat(chunks).toString()).model)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "other", choices: [{ index: 0, delta: { content: "On the new main." }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => other.close(resolve)))
  const registry = teamRegistry()
  registry.providers.lan.baseURL = team.url
  registry.providers.other = { kind: "openai-compatible", baseURL: `http://127.0.0.1:${other.address().port}/v1`, models: { qwen: { id: "qwen-27b", name: "Qwen", tools: true, context: 65536, contextMode: "manual" } } }
  const filename = path.join(directory, "registry.json")
  await writeFile(filename, JSON.stringify(registry))
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
  const live = path.join(directory, "live")
  const port = await freePort()
  const stop = new AbortController()
  const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"),
    XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)), [LIVE_VARIABLE]: live } }, { name: "serve", timeout: 230000, stop: stop.signal })
  const outcome = await Promise.resolve().then(async () => {
    const base = `http://127.0.0.1:${port}`
    const query = `directory=${encodeURIComponent(project)}`
    const api = async (method, route, body) => {
      const response = await fetch(`${base}${route}?${query}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${route} ${response.status}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : undefined
    }
    await until(() => fetch(`${base}/session?${query}`, { signal: AbortSignal.timeout(5000) }).then((response) => response.ok, () => false), "the server", 60000)
    const launched = await until(() => readRunning(live), "the first running.json")
    const turn = async (sessionID, model, text) => {
      const answer = await api("POST", `/session/${sessionID}/message`, { agent: "nurel", model, parts: [{ type: "text", text }] })
      return [`${answer.info.providerID}/${answer.info.modelID}`, answer.info.error?.data?.message ?? answer.info.error?.name ?? null]
    }
    const chat = await api("POST", "/session", {})
    assert.deepEqual(await turn(chat.id, { providerID: "lan", modelID: "glm" }, "Hello"), ["lan/glm", null])
    // As the agent manager saves it; the terminal UI then asks for the reload once nothing runs.
    await setMainModel(filename, project, "other/qwen", "lan/glm")
    await requestReload(live)
    await until(async () => {
      await api("GET", "/agent")
      const record = await readRunning(live)
      return record.at !== launched.at && record.roster.coordinator.reference === "other/qwen" ? record : undefined
    }, "the reload onto the new main")
    assert.deepEqual(await turn(chat.id, { providerID: "other", modelID: "qwen" }, "Now on the new main"), ["other/qwen", null])
    assert.deepEqual(await turn(chat.id, { providerID: "lan", modelID: "glm" }, "As the session kept it"), ["other/qwen", null])
    const fresh = await api("POST", "/session", {})
    assert.deepEqual(await turn(fresh.id, { providerID: "lan", modelID: "glm" }, "A new session on the kept model"), ["other/qwen", null])
    assert.deepEqual(asked, ["qwen-27b", "qwen-27b", "qwen-27b"])
  }).then(() => undefined, (error) => error)
  stop.abort()
  const ended = await exited
  if (outcome) throw outcome
  assert.doesNotMatch(ended.stderr, /failed to load plugin|plugin config hook failed|Team runtime unavailable/)
}))

async function until(check, label, timeout = 30000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await check().catch(() => undefined)
    if (value) return value
    await setTimeout(200)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
