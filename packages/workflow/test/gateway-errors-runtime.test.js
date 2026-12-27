import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { buildConfig } from "../src/config.js"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { runOutcome } from "../src/engine/index.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const marker of [undefined, "False", "0", "true", "false"]) test(`installed runtime: dispatch diagnostic ${marker ?? "missing"}`, {
  skip: !executable, timeout: 45000,
}, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 40000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async (context) => {
    const gateway = await nurelGateway()
    const observed = {}
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(context.directory, folder), { recursive: true })
      await seedRuntimePlugins(context.directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(context.directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(context.directory, "home"), OPENCODE_TEST_HOME: path.join(context.directory, "home"),
        XDG_CONFIG_HOME: path.join(context.directory, "config"), XDG_DATA_HOME: path.join(context.directory, "data"), XDG_STATE_HOME: path.join(context.directory, "state"),
        XDG_CACHE_HOME: path.join(context.directory, "cache"), NURELCODE_KEY_STORE: "file", OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null",
        NUREL_ERROR_KEY: gateway.key,
      }
      const provider = { kind: "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: "NUREL_ERROR_KEY" }
      const registry = addEndpoint(await newRegistry(), { name: "gw", provider, doc: (await readConnect(provider, env)).doc, main: "@main" }).registry
      Object.values(registry.specialists).forEach((specialist) => { specialist.enabled = false })
      const filename = path.join(context.directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      config.agent.title = { disable: true }
      if (process.env.NURELCODE_TEST_REQUEST_PLUGIN) config.plugin.push([pathToFileURL(process.env.NURELCODE_TEST_REQUEST_PLUGIN).href, {}])
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      gateway.reply((_entry, response) => response.writeHead(503, { "content-type": "application/json", "retry-after": marker === "false" ? "31" : "0",
        ...(marker === undefined ? {} : { "x-nurel-dispatched": marker }),
      // Not a refusal for want of room (queue_timeout and its like), which waits and goes again for as long as
      // its caller does: a gateway not ready yet is final once it asks for a longer wait than NurelCode waits out.
      }).end(JSON.stringify({ error: { code: "not_ready", type: "server_error", message: "Private gateway failure" } })))
      observed.result = await context.run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Reply through the private gateway."],
        { cwd: project, env }, { name: "gateway-errors", timeout: 30000, anyExit: true })
      observed.events = observed.result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse)
      assert.equal(runOutcome({ code: observed.result.code, events: observed.events }).crashed, false)
      const error = observed.events.find((event) => event.type === "error")?.error
      assert.equal(error?.data?.statusCode, 400, JSON.stringify(error))
      assert.equal(error.data.isRetryable, false)
      assert.equal(gateway.chats().length, 1, "diagnostic parsing cannot authorize an inference retry")
      assert.doesNotMatch(observed.result.stdout + observed.result.stderr, /nk-test/)
      const message = JSON.stringify(error)
      if (marker === "false") assert.match(message, /no model received/)
      if (marker === "true") assert.match(message, /reached a model/)
      if (!["true", "false"].includes(marker)) {
        assert.match(message, /cannot confirm whether a model received/)
        assert.doesNotMatch(message, /request reached a model|no model received/)
      }
      t.diagnostic(`Private gateway diagnostic evidence: ${context.directory}`)
    } finally {
      await writeFile(path.join(context.directory, "error-evidence.json"), JSON.stringify({ marker: marker ?? null, observed,
        requests: gateway.state.requests.map((entry) => ({ method: entry.method, path: entry.path, agent: entry.headers["x-nurel-agent"] })),
      }, null, 2) + "\n")
      await gateway.close()
    }
  })
})
