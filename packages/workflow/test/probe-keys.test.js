import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { saveRegistry, validateRegistry } from "../src/registry.js"
import { syncModels } from "../src/model-sync.js"
import { doctor } from "../src/endpoints.js"
import { agentHealth } from "../src/agent-proposals.js"
import { laneSettled } from "../src/team-reminders.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// A local inference server that takes one key (or none), and records the Authorization of every
// request it gets.
async function server(t, key) {
  const seen = []
  const http = createServer((request, response) => {
    seen.push({ path: request.url, authorization: request.headers.authorization ?? null })
    const reply = (value) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value))
    if (key && request.headers.authorization !== `Bearer ${key}`) return response.writeHead(401).end()
    if (request.url === "/v1/models") return reply({ data: [{ id: "qwen36", owned_by: "radiance" }] })
    if (request.url === "/server_info") return reply({ capabilities: { reasoning: true }, request_defaults: { thinking_token_budget: 16384 } })
    if (request.url === "/slots") return reply([{ id: 0, is_processing: false }])
    response.writeHead(404).end()
  })
  http.listen(0, "127.0.0.1")
  await once(http, "listening")
  t.after(() => new Promise((resolve) => http.close(resolve)))
  return { url: `http://127.0.0.1:${http.address().port}/v1`, seen }
}

test("every probe of a server sends its own provider's key, and a provider without one sends none", async (t) => {
  // As the live registry has them: three ports sharing one key variable, a server with another
  // key, and a local server with no key.
  const servers = { review: await server(t, "key-45"), coder: await server(t, "key-45"), pool: await server(t, "key-45"), main: await server(t, "key-40"), local: await server(t) }
  const env = { NUREL_GPU45_API_KEY: "key-45", NUREL_MAIN40_API_KEY: "key-40" }
  const keyOf = { review: "NUREL_GPU45_API_KEY", coder: "NUREL_GPU45_API_KEY", pool: "NUREL_GPU45_API_KEY", main: "NUREL_MAIN40_API_KEY" }
  const registry = structuredClone(example)
  for (const [id, item] of Object.entries(servers))
    registry.providers[id] = { kind: "openai-compatible", baseURL: item.url, ...(keyOf[id] ? { apiKeyEnv: keyOf[id] } : {}),
      models: { worker: { id: "qwen36", tools: true, reasoning: true, context: 262144, contextMode: "manual", outputMode: "server" } } }
  registry.main = "main/worker"
  for (const id of ["review", "coder", "pool", "local"]) registry.specialists[`${id}-agent`] = { kind: "agent", enabled: true, model: `${id}/worker`, description: id }
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-probe-keys-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, validateRegistry(registry))
  await syncModels({ filename, env })
  await doctor(validateRegistry(registry), false, env)
  await agentHealth(validateRegistry(registry), env)
  for (const [id, item] of Object.entries(servers)) {
    assert.ok(item.seen.length >= 3, `${id} was probed`)
    const expected = { review: "Bearer key-45", coder: "Bearer key-45", pool: "Bearer key-45", main: "Bearer key-40", local: null }[id]
    assert.deepEqual([...new Set(item.seen.map((request) => request.authorization))], [expected], `${id} only ever got its own provider's key`)
  }
  // Lane recovery reads a keyed server's /slots only with that server's key.
  const client = { session: { status: async () => ({ data: {} }), message: async () => ({ error: { name: "NotFoundError" }, response: { status: 404 } }) } }
  const lease = { directory, sessionID: "ses_a", nativeAssistantID: "msg_b", nativeUserID: "msg_a" }
  const lane = { baseURL: servers.coder.url, slot: 0 }
  const keys = { [servers.coder.url.replace(/\/v1$/, "")]: "NUREL_GPU45_API_KEY" }
  const before = servers.coder.seen.length
  assert.equal((await laneSettled(client, { keys, env: {} })({ lane, lease })).serverIdle, false, "a missing key proves nothing")
  assert.equal(servers.coder.seen.length, before, "and the server is not asked: it could only refuse")
  assert.equal((await laneSettled(client, { keys, env })({ lane, lease })).serverIdle, true)
  assert.deepEqual(servers.coder.seen.slice(before), [{ path: "/slots", authorization: "Bearer key-45" }])
})

test("a test cannot reach a server on the LAN: the guard every test run loads refuses it and says so", async () => {
  // Private, link-local, shared (CGNAT), unique local, IPv4-mapped and mDNS addresses; none is a real server.
  const lan = ["10.255.255.1", "192.168.255.254", "172.31.255.254", "169.254.255.254", "100.64.0.1", "100.127.255.254", "fd12:3456::1", "fc00::1",
    "::ffff:192.168.255.254", "::ffff:c0a8:fffe", "nurel-guard-test.local"]
  const script = `const net = require("node:net"); (async () => { for (const host of ${JSON.stringify([...lan, "127.0.0.1"])})
    await new Promise((resolve) => net.connect({ host, port: 1 }).on("error", (error) => { console.log(host, error.code); resolve() }).on("connect", function () { console.log(host, "connected"); this.destroy(); resolve() })) })()`
  const child = spawn(process.execPath, ["--import", new URL("./fixtures/lan-guard.js", import.meta.url).href, "-e", script], { stdio: ["ignore", "pipe", "pipe"] })
  const output = []
  const errors = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => errors.push(chunk))
  await once(child, "close")
  assert.deepEqual(Buffer.concat(output).toString().trim().split("\n"), [...lan, "127.0.0.1"].map((host) => `${host} ECONNREFUSED`))
  const refused = [...Buffer.concat(errors).toString().matchAll(/Tests must not reach the LAN: refused (.+):1\./g)].map((match) => match[1])
  assert.deepEqual(refused, lan, "every LAN address is refused by the guard, and the loopback only by its closed port")
})
