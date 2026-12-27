import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import { newRegistry, addEndpoint } from "../src/endpoint-setup.js"
import { privateEnvironment } from "../src/privacy.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { KEY, sample } from "./fixtures/nurel-gateway.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// The installed runtime against a gateway on this machine: the coordinator's requests reach the
// gateway as @main with the person's key, a response with a newer X-Nurel-Rev has the connect
// document read again from inside the runtime, and a refused key reads as the command that fixes it.
for (const mode of ["answers", "refuses"]) test(`installed runtime: a nurel gateway ${mode === "answers" ? "serves @main and is followed" : "refusing the key says how to fix it"}`, { skip: !executable, timeout: 90000 }, async (t) => {
  const gateway = await nurelGateway({ key: mode === "refuses" ? "different-fixture-key" : KEY, rev: 37 })
  t.after(() => gateway.close())
  const reply = (entry, response) => {
    gateway.reply(reply)
    gateway.answer(entry, response, { text: entry.body.tools?.length ? "The gateway answered the coordinator." : "Gateway title" })
  }
  gateway.reply(reply)
  await withRuntimeFixture({ name: `nurel-gateway-${mode}`, timeout: 90000, signal: t.signal, runtime: executable,
    keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_CONNECT_KEY", timeoutMs: 60000, gateway: { id: "nurel-system", name: "nurel (system)" } }
    const registry = addEndpoint(await newRegistry(), { provider, doc: sample, main: "@main" }).registry
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NUREL_CONNECT_KEY: KEY }
    const config = buildConfig(registry, filename, path.join(directory, "project"), env)
    const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Say hello through the gateway"],
      { cwd: path.join(directory, "project"), env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: mode, timeout: 60000, anyExit: mode === "refuses" })
    const chats = gateway.chats()
    assert.ok(chats.length >= 1, JSON.stringify(gateway.state.requests))
    const coordinators = chats.filter((request) => request.body.tools?.length)
    const coordinator = coordinators[0]
    assert.deepEqual([coordinator.body.model, coordinator.headers.authorization], ["@main", `Bearer ${KEY}`])
    // @main's budget follows the chain entry serving it; a smaller fallback that refuses the prompt and
    // max_tokens together gets the request again without max_tokens (src/output-budget.js sendBudgeted).
    const main = Object.values(registry.providers).flatMap((item) => Object.values(item.models)).find((model) => model.id === "@main")
    assert.ok(coordinator.body.max_tokens <= Math.min(main.context, main.serverOutput), `the request's output cap stays within @main's (${coordinator.body.max_tokens})`)
    if (mode === "answers") {
      assert.match(result.stdout, /The gateway answered the coordinator\./)
      // The response's rev (37) is newer than any document this runtime read: it reads it again.
      const deadline = Date.now() + 5000
      while (!gateway.state.requests.some((request) => request.path === "/nurel/v1/connect") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
      assert.ok(gateway.state.requests.some((request) => request.path === "/nurel/v1/connect" && request.headers.authorization === `Bearer ${KEY}`), JSON.stringify(gateway.state.requests.map((request) => request.path)))
      assert.ok(!gateway.state.requests.some((request) => /slots|props|\/v1\/models/.test(request.path)), "nothing probes the engines behind the gateway")
      await writeFile(path.join(directory, "gateway-runtime-evidence.json"), JSON.stringify({ mode, coordinatorRequests: coordinators.length,
        connectRefreshes: gateway.state.requests.filter((request) => request.path === "/nurel/v1/connect").length }) + "\n")
      return
    }
    const errors = result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse).filter((event) => event.type === "error")
    assert.equal(coordinators.length, 1, "a refused credential must not retry the coordinator's generation")
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error.data.statusCode, 401)
    assert.equal(errors[0].error.data.isRetryable, false)
    assert.match(result.stdout + result.stderr, /refused the key in NUREL_CONNECT_KEY \(unauthorized: a valid user key is required\)\. Save your key with nurelcode key set NUREL_CONNECT_KEY, then restart NurelCode\./)
    assert.match(result.stdout + result.stderr, /"statusCode":401/)
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(KEY))
    await writeFile(path.join(directory, "gateway-runtime-evidence.json"), JSON.stringify({ mode, coordinatorRequests: coordinators.length,
      errors: errors.map((event) => ({ name: event.error.name, statusCode: event.error.data.statusCode, isRetryable: event.error.data.isRetryable })) }) + "\n")
  })
})
