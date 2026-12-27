import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { loadRegistry, saveRegistry } from "../src/registry.js"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const runtimeTest = (name, options, check) => test(name, options, (t) => withRuntimeFixture({ name, timeout: options.timeout, signal: t.signal, runtime: executable }, (fixture) => check(t, fixture)))

// A real local llama.cpp-style server: it answers every chat request and records it. Given the
// models it serves, it lists them and answers a request for any other with vLLM's 404.
async function server(t, served) {
  const requests = []
  const listener = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (served && request.method === "GET" && request.url === "/v1/models") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: served.map((id) => ({ id })) }))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    if (served && !served.includes(body.model)) return response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `The model \`${body.model}\` does not exist.` } }))
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content: "Ready." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => listener.close(resolve)))
  return { requests, url: `http://127.0.0.1:${listener.address().port}/v1` }
}

// The launched configuration alone, with no fixture plugin, for a team with a coder.
async function launch(t, directory, runChild, prepare = async () => {}, served) {
  for (const folder of ["config", "data/opencode", "state", "cache", "home"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const repo = await repository(t)
  const lan = await server(t, served)
  const registry = teamRegistry()
  registry.providers.lan.baseURL = lan.url
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  await prepare(repo)
  const config = buildConfig(registry, filename, repo.directory)
  const result = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Are you ready?"], {
    cwd: repo.directory, stdio: ["ignore", "pipe", "pipe"],
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "team-assembly", timeout: 30000 }).then((output) => ({ output }), (error) => ({ error }))
  const logs = await Promise.all((await readdir(path.join(directory, "data/opencode/log")).catch(() => [])).map((name) => readFile(path.join(directory, "data/opencode/log", name), "utf8")))
  return { repo, registry, lan, result, logs: logs.join("\n") }
}

runtimeTest("installed runtime: the launched team configuration schedules the coordinator's request on its own lane", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const { repo, registry, lan, result, logs } = await launch(t, directory, runChild)
  assert.equal(result.error, undefined, result.error?.message)
  assert.doesNotMatch(logs, /failed to load plugin|plugin config hook failed/)
  assert.match(result.output.stdout, /Ready\./)
  assert.deepEqual(lan.requests.map((request) => request.id_slot), [0])
  const store = await teamStore(repo.directory)
  const session = JSON.parse(result.output.stdout.trim().split("\n")[0]).sessionID
  assert.equal((await store.actor({ sessionID: session, directory: repo.directory })).role, "coordinator")
  const scheduler = await createTeamScheduler({ workspace: repo.directory, configuredLanes: [{ main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }] })
  const lane = await scheduler.inspect(`127.0.0.1:${new URL(lan.url).port}#0`)
  assert.deepEqual([lane.completed.length, lane.leases.length], [1, 0], "the request held and released the coordinator lane")
})

// The server swapped its model after the launch: the first request is refused, NurelCode rereads
// the server's list, follows it in the registry and retries once, inside the scheduled request.
runtimeTest("installed runtime: a session follows a server that swapped its model, updating the registry and retrying once", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const { lan, result, logs } = await launch(t, directory, runChild, undefined, ["/weights/glm-next.gguf"])
  assert.equal(result.error, undefined, result.error?.message)
  assert.doesNotMatch(logs, /failed to load plugin|plugin config hook failed/)
  assert.match(result.output.stdout, /Ready\./)
  assert.deepEqual(lan.requests.map((request) => request.model), ["/weights/glm.gguf", "/weights/glm-next.gguf"])
  const saved = await loadRegistry(path.join(directory, "registry.json"))
  assert.deepEqual(Object.values(saved.providers.lan.models).map((model) => model.id), Object.values(saved.providers.lan.models).map(() => "/weights/glm-next.gguf"))
})

// File modes do not bind root, so unreadable team records cannot be made there.
runtimeTest("installed runtime: with its team records unreadable, main still answers a turn and is told that team features are off", { skip: !executable || process.getuid?.() === 0, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const records = { path: undefined }
  t.after(() => records.path && chmod(records.path, 0o700).catch(() => {}))
  const { lan, result } = await launch(t, directory, runChild, async (repo) => {
    records.path = (await teamStore(repo.directory)).directory
    await chmod(records.path, 0)
  })
  await chmod(records.path, 0o700)
  assert.equal(result.error, undefined, result.error?.message)
  assert.match(result.output.stdout, /Ready\./)
  assert.equal(lan.requests.length, 1, "main's request reached its provider")
  assert.match(JSON.stringify(lan.requests[0].messages), /Team features are off: NurelCode may not read or write its team records in [^"]*\(EACCES\)\. Main works alone; giving yourself access again/)
  assert.doesNotMatch(`${result.output.stdout}\n${result.output.stderr}`, /Team runtime unavailable|could not start its team runtime/)
})
