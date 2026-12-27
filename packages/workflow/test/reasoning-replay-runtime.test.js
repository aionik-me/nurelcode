import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { gatewayThinkingPolicy, thinkingWatch } from "../src/generation.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { withRuntimeFixture, seedRuntimePlugins } from "./fixtures/runtime-process.js"
import { nurelGateway } from "./fixtures/nurel-lease-gateway.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const reasoningWithTool of [false, true]) test(`installed runtime replays complete reasoning words and Unicode ${reasoningWithTool ? "alongside" : "before"} the tool delta`, { skip: !executable, timeout: 45000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 45000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const file = path.join(project, "streamed-結果.txt")
    const content = '日本語🙂 "split" \\\r\n'.repeat(2500)
    const requests = []
    const transfers = []
    // Keep the original complete-word regression, including its before/alongside variants.
    const reasoningChunks = ["Distances use world", " units; velocity is 10 rad", "/s. Squared distance is m", "². Keep 日本語 and ", "the complete final words."]
    const reply = async (entry, response) => {
      const body = entry.body
      requests.push(body)
      const state = { request: { thinking: entry.headers["x-nurel-thinking"] ?? null, tokens: entry.headers["x-nurel-tokens"] ?? null }, response: {}, chunks: [], closed: false }
      transfers.push(state)
      response.on("close", () => { state.closed = true })
      for (const [key, value] of Object.entries({ "content-type": "text/event-stream", ...(reasoningWithTool ? { "x-nurel-model": "swift-small", "x-nurel-dispatched": "true", "x-nurel-lease-state": "ok" } : {}) })) response.setHeader(key, value)
      response.writeHead(200)
      state.response = { thinking: response.getHeader("x-nurel-thinking") ?? null, tokens: response.getHeader("x-nurel-tokens") ?? null }
      const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }], ...(finish_reason ? { usage: { prompt_tokens: 100, completion_tokens: 20 } } : {}) })}\r\n\r\n`
      if (body.messages.some((message) => message.role === "tool")) return response.end(frame({ content: "Queued instruction addressed; fixture finished." }, "stop") + "data: [DONE]\r\n\r\n")
      const delta = { tool_calls: [{ index: 0, id: "cache_write_0", type: "function", function: { name: "write", arguments: JSON.stringify({ filePath: file, content }) } }] }
      if (reasoningWithTool) delta.reasoning_content = reasoningChunks.at(-1)
      const prefix = (reasoningWithTool ? reasoningChunks.slice(0, -1) : reasoningChunks).map((text) => frame({ reasoning_content: text })).join("")
      const event = frame(delta)
      const bytes = Buffer.from(prefix + event + frame({}, "tool_calls") + "data: [DONE]\r\n\r\n")
      const start = Buffer.byteLength(prefix)
      const unicode = bytes.indexOf(Buffer.from("日本語"), start)
      const escaped = bytes.indexOf(Buffer.from("\\\\r"), start)
      assert.ok(Buffer.byteLength(event) > 60000 && unicode > start && escaped > start)
      // Actual HTTP writes split UTF-8, a JSON escape and CRLF; the one large event arrives over time.
      const cuts = [...new Set([1, bytes.indexOf(Buffer.from("\r\n")) + 1, start + 7, unicode + 1, unicode + 2, escaped + 1,
        ...Array.from({ length: 8 }, (_, index) => start + Math.floor(Buffer.byteLength(event) * (index + 1) / 9)), bytes.length - 3, bytes.length])].sort((a, b) => a - b)
      response.socket.setNoDelay(true)
      response.flushHeaders()
      for (const [index, end] of cuts.entries()) {
        await setTimeout(100, undefined, { signal: t.signal })
        if (response.destroyed) return
        state.chunks.push({ offset: index ? cuts[index - 1] : 0, end, at: performance.now() })
        response.write(bytes.subarray(index ? cuts[index - 1] : 0, end))
      }
      state.eventBytes = Buffer.byteLength(event)
      state.delivered = true
      response.end()
    }
    const gateway = reasoningWithTool ? await nurelGateway() : undefined
    const server = gateway ? undefined : createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/v1/models") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }))
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      return reply({ headers: request.headers, body: JSON.parse(Buffer.concat(chunks)) }, response)
    })
    if (server) await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(async () => {
      if (gateway) return gateway.close()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    })
    if (gateway) {
      gateway.state.models = gateway.state.models.map((model) => ({ ...model, caps: { ...model.caps, context: { continuity: { mode: "server-compression", version: 1 } } } }))
      gateway.state.thinking["swift-small"] = { v: 2, modes: ["off", "observe", "guard", "extend"], default_mode: "observe" }
      gateway.reply(reply)
      gateway.reply(reply)
    }
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.specialists = {}
    registry.providers.lan.baseURL = `${gateway?.url ?? `http://127.0.0.1:${server.address().port}`}/v1`
    if (gateway) Object.assign(registry.providers.lan, { kind: "nurel", apiKeyEnv: "NUREL_SLOW_KEY", contextSource: undefined })
    Object.assign(registry.providers.lan.models.glm, { id: gateway ? "swift-small" : "deepseek-v4.1-flash", slot: undefined, context: 524288, contextMode: "manual",
      reasoning: true, interleaved: { field: "reasoning_content" }, generation: { reasoningRetention: "all", thinkingTokens: "server" },
      ...(gateway ? { gateway: { state: "ready", streams: 1, continuity: { mode: "server-compression", version: 1 }, thinking: { version: 2, modes: ["off", "observe", "guard", "extend"], defaultMode: "observe" } } } : {}) })
    assert.deepEqual(thinkingWatch(registry.providers.lan, registry.providers.lan.models.glm), {})
    assert.equal(gatewayThinkingPolicy(registry.providers.lan, registry.providers.lan.models.glm), undefined)
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      ...(gateway ? { NUREL_SLOW_KEY: gateway.key } : {}), OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
    const config = buildConfig(registry, filename, project, env)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Write the fixture and report."], { cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } }, { name: "reasoning-replay", timeout: 25000 })
    const events = result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse)
    assert.deepEqual(events.filter((event) => event.type === "error"), [], result.stderr)
    assert.equal(requests.length, 2, "one exact tool call and its completed normal follow-up; no retry")
    const assistant = requests[1].messages.find((message) => message.role === "assistant" && message.tool_calls?.some((call) => call.id === "cache_write_0"))
    assert.ok(assistant)
    assert.equal(assistant.reasoning_content, reasoningChunks.join(""), "the actual provider replay retains the complete generated words and Unicode bytes")
    assert.deepEqual(assistant.tool_calls.map((call) => [call.function.name, JSON.parse(call.function.arguments)]), [["write", { filePath: file, content }]])
    assert.ok(requests[1].messages.some((message) => message.role === "tool" && message.tool_call_id === "cache_write_0"))
    assert.equal(await readFile(file, "utf8"), content, "the runtime executed the full reconstructed write")
    assert.ok(events.some((event) => event.type === "text" && event.part.text === "Queued instruction addressed; fixture finished."))
    assert.ok(transfers[0].delivered && transfers[0].chunks.at(-1).at - transfers[0].chunks[0].at > 1000)
    assert.ok(transfers.every((entry) => entry.closed && !/mode=/.test(entry.request.thinking ?? "") && entry.response.thinking === null && entry.response.tokens === null))
    if (!gateway) assert.ok(transfers.every((entry) => entry.request.thinking === null && entry.request.tokens === null))
    const observation = { profile: gateway ? "gateway-no-echo" : "ordinary", effectiveWatch: thinkingWatch(registry.providers.lan, registry.providers.lan.models.glm), transfers, requests,
      gatewayPaths: gateway?.state.requests.map((entry) => ({ method: entry.method, path: entry.path })), contentBytes: Buffer.byteLength(content) }
    await writeFile(path.join(directory, "slow-replay.json"), JSON.stringify(observation))
    t.diagnostic(JSON.stringify({ gate: "G4", profile: observation.profile, contentBytes: observation.contentBytes, eventBytes: transfers[0].eventBytes, writes: transfers[0].chunks.length, requests: requests.length, fixture: directory }))
  }))
