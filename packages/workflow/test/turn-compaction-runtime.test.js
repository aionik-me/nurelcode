import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { compactionTrigger, turnCompactionPoint } from "../src/compaction.js"
import { buildConfig } from "../src/config.js"
import { COMPACTED_NUDGE } from "../src/cut-off.js"
import { transcript } from "../src/engine/index.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: a turn main ended past the point is compacted between turns by the runtime's own summary and continued once", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 110000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project", "tmp"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    const registry = { version: 1, main: "fixture/main", specialists: {}, compaction: { auto: true, prune: false },
      providers: { fixture: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { main: { id: "fixture-turn", tools: true, context: 65536, contextMode: "manual" } } } } }
    const model = registry.providers.fixture.models.main
    const trigger = compactionTrigger(registry, model, registry.providers.fixture, false)
    const point = turnCompactionPoint(trigger)
    // Past NurelCode's point, short of the runtime's own.
    const stopped = Math.floor((point + trigger) / 2)
    assert.ok(point < stopped && stopped < trigger)

    const chats = []
    const stream = (response, text, prompt) => response.writeHead(200, { "content-type": "text/event-stream" }).end(
      `data: ${JSON.stringify({ id: "turn-compaction", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: prompt, completion_tokens: 20, total_tokens: prompt + 20 } })}\n\ndata: [DONE]\n\n`)
    const fake = http.createServer(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      if (request.method === "GET") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fixture-turn", object: "model", owned_by: "fixture" }] }))
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      const last = JSON.stringify(body.messages.at(-1))
      // The summary's request ends on its instruction, or on the history it serializes, the stop included.
      const kind = last.includes(COMPACTED_NUDGE.slice(0, 60)) ? "continue" : last.includes("Work on the orrery.") && !last.includes("Stopping:") ? "turn" : "summary"
      chats.push(kind)
      if (kind === "summary") return stream(response, "## Objective\n- Build the orrery.\n\n## Next Steps\n- Build the orrery.", 2000)
      if (kind === "continue") return stream(response, "The orrery is built.", 3000)
      return stream(response, "Stopping: the context is nearly full.", stopped)
    })
    fake.listen(0, "127.0.0.1")
    await once(fake, "listening")
    t.after(() => fake.close())
    registry.providers.fixture.baseURL = `http://127.0.0.1:${fake.address().port}/v1`
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    assert.equal(config.plugin.find(([url]) => url.endsWith("/cut-off-plugin.js"))[1].models["fixture/main"].compactAt, point)

    const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "USER", "LOGNAME"].filter((name) => process.env[name]).map((name) => [name, process.env[name]]))
    for (const [name, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache", TMPDIR: "tmp" }))
      env[name] = path.join(directory, folder)
    Object.assign(env, { OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", NURELCODE_KEY_STORE: "file",
      SHELL: "/bin/sh", ENV: "/dev/null", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    const until = async (check, what, timeout = 40000) => {
      const deadline = performance.now() + timeout
      while (performance.now() < deadline) {
        const value = await check()
        if (value) return value
        await setTimeout(100)
      }
      throw new Error(`${what} did not happen within ${timeout / 1000} s`)
    }
    const api = async (method, route, body) => {
      const response = await fetch(`${base}${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(project)}`,
        { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000) })
      const text = await response.text()
      assert.ok(response.ok, `${method} ${route}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : null
    }
    const stop = new AbortController()
    const server = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env }, { name: "serve", timeout: 100000, stop: stop.signal })
      .then((value) => ({ value }), (error) => ({ error }))
    try {
      await until(() => fetch(`${base}/global/health`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false), "the server's start")
      const session = await api("POST", "/session", { title: "Turn compaction" })
      await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Work on the orrery." }] })
      const messages = () => api("GET", `/session/${session.id}/message`)
      await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "The orrery is built.")), "main's continued turn")
      // Long enough for another idle pass to have sent anything more.
      await setTimeout(3000)
      const ended = await messages()
      const shape = ended.map((message) => message.info.role === "assistant"
        ? transcript.isSummary(message.info) ? "summary" : `reply:${message.info.finish}`
        : transcript.isAutoCompaction(message) ? "compaction:auto"
          : message.parts.map((part) => part.synthetic ? part.text === COMPACTED_NUDGE ? "nurelcode-continue" : part.text === transcript.continueText ? "runtime-continue" : "synthetic" : "user").join("+"))
      assert.deepEqual(shape, ["user", "reply:stop", "compaction:auto", "summary", "nurelcode-continue", "reply:stop"])
      assert.deepEqual(chats, ["turn", "summary", "continue"], "one summary and one continue, nothing after")
      assert.equal(ended[1].info.tokens.total, stopped + 20, "the stop the point compacted")
    } finally {
      stop.abort()
      const ended = await server
      if (ended.error) throw ended.error
    }
  }))
