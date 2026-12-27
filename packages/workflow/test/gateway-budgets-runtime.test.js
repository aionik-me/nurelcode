import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import timers from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { buildConfig } from "../src/config.js"
import { addEndpoint, newRegistry } from "../src/endpoint-setup.js"
import { readConnect } from "../src/nurel-connect.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const scenario of [
  { name: "provider", provider: "plain", alias: "wide" },
  { name: "gateway", provider: "other", alias: "coder" },
  { name: "role", provider: "gw", alias: "main" },
  { name: "agent", provider: "gw", alias: "coder", agent: "analyst" },
  { name: "lease-less role", provider: "gw", alias: "main", leaseLess: true },
]) test(`installed runtime: ${process.env.NURELCODE_TEST_REQUEST_PLUGIN ? "Request" : "URL"} budget follows a ${scenario.name} switch`, {
  skip: !executable, timeout: 65000,
}, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 60000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async (context) => {
    const gateways = { gw: await nurelGateway(), other: await nurelGateway(), plain: await nurelGateway() }
    const observed = { replies: [] }
    const stop = new AbortController()
    try {
      for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(context.directory, folder), { recursive: true })
      await seedRuntimePlugins(context.directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
      const project = path.join(context.directory, "project")
      const env = { ...privateEnvironment(), HOME: path.join(context.directory, "home"), OPENCODE_TEST_HOME: path.join(context.directory, "home"),
        XDG_CONFIG_HOME: path.join(context.directory, "config"), XDG_DATA_HOME: path.join(context.directory, "data"), XDG_STATE_HOME: path.join(context.directory, "state"),
        XDG_CACHE_HOME: path.join(context.directory, "cache"), NURELCODE_KEY_STORE: "file", OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null",
        ...Object.fromEntries(Object.entries(gateways).map(([id, gateway]) => [`NUREL_SCOPE_${id.toUpperCase()}_KEY`, gateway.key])),
      }
      Object.values(gateways).forEach((gateway) => gateway.state.models.forEach((model) => { model.context = { window: 131072, max_output: 32768 } }))
      const registry = await Object.entries(gateways).reduce(async (pending, [id, gateway]) => {
        const provider = { kind: id === "plain" ? "openai-compatible" : "nurel", baseURL: `${gateway.url}/v1`, apiKeyEnv: `NUREL_SCOPE_${id.toUpperCase()}_KEY`, timeoutMs: 20000 }
        return addEndpoint(await pending, { name: id, provider,
          ...(id === "plain" ? { models: [{ id: "wide", context: 131072, tools: true }] } : { doc: (await readConnect(provider, env)).doc }),
          ...(id === "gw" ? { main: "@coder" } : {}),
        }).registry
      }, newRegistry())
      Object.values(registry.providers).forEach((provider) => Object.values(provider.models).forEach((model) => {
        model.offered = true
        model.generation = { maxOutputTokens: 16384 }
      }))
      registry.compaction = { auto: false }
      const filename = path.join(context.directory, "registry.json")
      await saveRegistry(filename, registry)
      const config = buildConfig(registry, filename, project, env)
      config.agent.title = { disable: true }
      config.agent.analyst = { ...config.agent.nurel, description: "Private budget control agent" }
      if (process.env.NURELCODE_TEST_REQUEST_PLUGIN) config.plugin.push([pathToFileURL(process.env.NURELCODE_TEST_REQUEST_PLUGIN).href, {}])
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      const take = (entry, response, refuse) => {
        gateways.gw.leaseReply(take)
        if (scenario.leaseLess && entry.body.model === "@main") return refuse(429, "lease_limit")
        response.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(gateways.gw.place(entry.body,
          entry.body.model === "@coder" && entry.body.agent.endsWith("/nurel") ? { context: { window: 32768, max_output: 1024 } } : {})))
      }
      gateways.gw.leaseReply(take)
      Object.values(gateways).forEach((gateway) => {
        const answer = (entry, response) => {
          gateway.reply(answer)
          gateway.answer(entry, response, { usage: { prompt_tokens: Math.ceil(JSON.stringify(entry.body).length / 3), completion_tokens: 1 } })
        }
        gateway.reply(answer)
      })
      const port = await freePort()
      const running = context.run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env },
        { name: "budget-server", timeout: 50000, stop: stop.signal }).then((value) => ({ value }), (error) => ({ error }))
      const ended = running.then((outcome) => outcome.error ?? new Error("the server exited before the budget check finished"))
      const url = `http://127.0.0.1:${port}`
      const directory = `directory=${encodeURIComponent(project)}`
      try {
        await until(async () => fetch(`${url}/session?${directory}`, { signal: AbortSignal.timeout(500) })
          .then(async (response) => { await response.body?.cancel(); return response.ok }, () => false), ended)
        const session = await (await fetch(`${url}/session?${directory}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Private budget switch" }), signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]) })).json()
        const send = async (providerID, modelID, text, agent = "nurel") => {
          const reply = await (await fetch(`${url}/session/${session.id}/message?${directory}`, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ agent, model: { providerID, modelID }, parts: [{ type: "text", text }] }), signal: AbortSignal.any([t.signal, AbortSignal.timeout(25000)]) })).json()
          observed.replies.push(reply)
          return reply
        }
        assert.equal((await send("gw", "coder", "Seed the small private lease.")).info?.error, undefined)
        assert.equal(gateways.gw.chats().length, 1)
        assert.equal(gateways.gw.chats()[0].body.max_tokens, 1024)
        const reply = await send(scenario.provider, scenario.alias, scenario.leaseLess ? "Reply again on the other role." : "x".repeat(80000), scenario.agent)
        assert.equal(reply.info?.error, undefined, JSON.stringify(reply.info?.error))
        const all = Object.values(gateways).flatMap((gateway) => gateway.chats())
        assert.equal(all.length, 2, "a switch that fits the destination needs no extra inference or compaction")
        const switched = gateways[scenario.provider].chats().at(-1)
        assert.equal(switched.body.max_tokens, 16384)
        assert.equal(switched.body.model, scenario.provider === "plain" ? "wide" : scenario.alias === "main" ? "@main" : "@coder")
        if (scenario.provider !== "plain") assert.equal(switched.headers["x-nurel-agent"], `${session.id}/${scenario.agent ?? "nurel"}`)
        if (scenario.leaseLess) assert.equal(switched.headers["x-nurel-lease"], undefined)
        t.diagnostic(`Private budget evidence: ${context.directory}`)
      } finally {
        stop.abort()
        const outcome = await running
        if (outcome.error) throw outcome.error
      }
    } finally {
      stop.abort()
      await writeFile(path.join(context.directory, "budget-evidence.json"), JSON.stringify({ scenario, replies: observed.replies,
        requests: Object.fromEntries(Object.entries(gateways).map(([id, gateway]) => [id, gateway.state.requests.map((entry) => ({ method: entry.method, path: entry.path,
          agent: entry.headers["x-nurel-agent"], lease: entry.headers["x-nurel-lease"], body: entry.body }))])),
      }, null, 2) + "\n").finally(() => Promise.all(Object.values(gateways).map((gateway) => gateway.close())))
    }
  })
})

async function until(check, ended) {
  const deadline = Date.now() + 10000
  while (true) {
    const result = await Promise.race([Promise.resolve().then(check), ended])
    if (result instanceof Error) throw result
    if (result) return result
    assert.ok(Date.now() < deadline, "the owned runtime did not reach the expected budget state")
    await timers.setTimeout(25)
  }
}
