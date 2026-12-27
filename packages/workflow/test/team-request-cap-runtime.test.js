import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdir, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: after an owner turn ends with stop, the next owner message opens a new settled request", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: t.name, timeout: 110000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project", "tmp"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory, process.env.NURELCODE_TEST_PLUGIN_MODULES?.split(path.delimiter))
    const project = path.join(directory, "project")
    for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@invalid.example"]]) await execute("git", args, { cwd: project })
    await writeFile(path.join(project, "README.md"), "fixture\n")
    for (const args of [["add", "."], ["commit", "-qm", "base"]]) await execute("git", args, { cwd: project })

    let turn = 0
    const fake = http.createServer(async (request, response) => {
      for await (const _ of request) {}
      if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
      if (request.method === "GET") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fixture-glm", object: "model", owned_by: "fixture" }] }))
      turn++
      response.writeHead(200, { "content-type": "text/event-stream" }).end(
        `data: ${JSON.stringify({ id: `fixture-cap-${turn}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: `Answer ${turn}.` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
    })
    fake.listen(0, "127.0.0.1")
    await once(fake, "listening")
    t.after(() => fake.close())

    const registry = teamRegistry()
    Object.assign(registry.providers.lan.models.glm, { id: "fixture-glm", context: 65536, contextMode: "manual", tools: true })
    registry.providers.lan.baseURL = `http://127.0.0.1:${fake.address().port}/v1`
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }

    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      TMPDIR: path.join(directory, "tmp"), OPENCODE_TEST_HOME: path.join(directory, "test-home"), OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      NURELCODE_KEY_STORE: "file", SHELL: "/bin/sh", ENV: "/dev/null", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    const until = async (check, what, timeout = 30000) => {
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
      await until(() => fetch(`${base}/global/health`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false), "server start")
      const session = await api("POST", "/session", { title: t.name })
      const messages = () => api("GET", `/session/${session.id}/message`)

      await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "First question." }] })
      await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "Answer 1.")), "first reply")
      await until(async () => {
        const status = await api("GET", "/session/status")
        return !status?.[session.id] || status[session.id].type === "idle"
      }, "session idle after first reply")

      await api("POST", `/session/${session.id}/prompt_async`, { agent: "nurel", parts: [{ type: "text", text: "Second question." }] })
      await until(async () => (await messages()).some((message) => message.parts.some((part) => part.type === "text" && part.text === "Answer 2.")), "second reply")

      const store = await teamStore(project)
      const file = `${createHash("sha256").update(session.id).digest("hex").slice(0, 32)}.json`
      const state = await store.records("requests").read(file)
      const ended = await messages()
      const users = ended.filter((message) => message.info.role === "user")
      assert.equal(users.length, 2)
      const firstBinding = state.messages[users[0].info.id]
      const secondBinding = state.messages[users[1].info.id]
      assert.ok(firstBinding && secondBinding, "both owner messages recorded")
      assert.notEqual(secondBinding.requestID, firstBinding.requestID, `second owner message after settled turn must open a new request; got ${JSON.stringify({ firstBinding, secondBinding })}`)
    } finally {
      stop.abort()
      const ended = await server
      if (ended.error) throw ended.error
    }
  }))
