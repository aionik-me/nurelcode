import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../../src/config.js"
import { privateEnvironment } from "../../src/privacy.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./runtime-process.js"

// A private runtime server on NurelCode's real launch configuration, with a scripted fake model: each
// step's message carries the one tool call the model makes for it (CALL<json>, also inside a task
// tool's prompt, so a subagent makes the call it names), then the model says "done". A user watching
// the terminal UI is played by `answer`, which sees each permission ask as the runtime raised it and
// replies once, always or reject. Resolves each step's tool result and the asks it raised, and the
// hook and request timings. registry: the registry the launch builds from (the fake server is filled
// in as provider "fake"); launch: buildConfig's launch options; setup(project): files to make first.
export async function permissionSession(t, { name, registry, launch = {}, setup, steps, exercise, respond, keep = false, plugins = true, ready = [], configure, timeout = 170000 }) {
  const executable = process.env.NURELCODE_TEST_OPENCODE
  const requests = []
  const stream = (response, delta) => response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify({
    id: name, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  const model = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }))
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!body.tools?.length) return stream(response, { content: "Title" })
    requests.push({ at: performance.now(), tools: body.tools.map((tool) => tool.function?.name) })
    const last = body.messages.at(-1)
    const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content)
    const marked = last.role === "user" && /CALL([A-Za-z0-9+/=]+)END/.exec(text)
    if (!marked && respond) return respond(response)
    if (!marked) return stream(response, { content: "done" })
    const call = JSON.parse(Buffer.from(marked[1], "base64").toString("utf8"))
    return stream(response, { role: "assistant", tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.tool, arguments: JSON.stringify(call.args) } }] })
  })
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve))
  t.after(() => model.close())
  return withRuntimeFixture({ name, timeout, signal: t.signal, runtime: executable, keep }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    execFileSync("git", ["init", "-q"], { cwd: project })
    await writeFile(path.join(project, "notes.md"), "# Notes\n")
    await setup?.(project, directory)
    const built = structuredClone(registry)
    built.providers.fake.baseURL = `http://127.0.0.1:${model.address().port}/v1`
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(built))
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", SHELL: "/bin/sh", ENV: "/dev/null" }
    const config = buildConfig(built, filename, project, env, new Set(), launch, ready)
    // Without NurelCode's plugins: the runtime's own cost of a call, to compare with.
    if (!plugins) delete config.plugin
    configure?.(config)
    const server = { url: "", stop: new AbortController(), serving: Promise.resolve({}) }
    // A runtime server on a port of its own; a restart stops the one before and starts another on the same folders.
    const start = async () => {
      server.stop.abort()
      const ended = await server.serving
      if (ended.error) throw ended.error
      const port = await freePort()
      server.url = `http://127.0.0.1:${port}`
      server.stop = new AbortController()
      server.serving = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } },
        { name: `${name} server`, stop: server.stop.signal, timeout: timeout - 10000 }).then((result) => ({ result }), (error) => ({ error }))
      const deadline = performance.now() + 60000
      while (!(await fetch(`${server.url}/session?directory=${encodeURIComponent(project)}`, { signal: AbortSignal.timeout(500) }).then((response) => response.ok, () => false))) {
        if (performance.now() > deadline) throw new Error("the private server never became ready")
        await setTimeout(50)
      }
    }
    const results = []
    try {
      await start()
      if (exercise) return await exercise({ workspace: project, url: server.url, password: "fixture" })
      const sessions = new Map()
      const json = (route, init) => fetch(`${server.url}${route}${route.includes("?") ? "&" : "?"}directory=${encodeURIComponent(project)}`,
        { ...init, headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(60000) }).then((response) => response.json())
      for (const [index, step] of steps.entries()) {
        if (step.restart) await start()
        const key = step.session ?? "main"
        if (!sessions.has(key)) sessions.set(key, (await json("/session", { method: "POST", body: "{}" })).id)
        const sessionID = sessions.get(key)
        const id = `call_${index}`
        const asks = []
        const answering = { done: false }
        // The user at the terminal: every ask the runtime raises while this step runs, answered.
        const watcher = (async () => {
          while (!answering.done) {
            for (const ask of await json("/permission").catch(() => [])) {
              if (asks.some((seen) => seen.id === ask.id)) continue
              const reply = step.answer?.(ask) ?? "reject"
              asks.push({ id: ask.id, permission: ask.permission, patterns: ask.patterns, always: ask.always, session: ask.sessionID === sessionID ? "own" : "child", reply })
              await json(`/permission/${ask.id}/reply`, { method: "POST", body: JSON.stringify({ reply }) })
            }
            await setTimeout(40)
          }
        })()
        const call = { id, tool: step.tool, args: step.args }
        const started = performance.now()
        await json(`/session/${sessionID}/message`, { method: "POST", body: JSON.stringify({ agent: step.agent ?? "nurel", parts: [{ type: "text", text: `Step ${index}: ${marker(call)}` }] }) })
        const elapsed = performance.now() - started
        answering.done = true
        await watcher
        const all = await Promise.all([sessionID, ...(await json(`/session/${sessionID}/children`).catch(() => [])).map((child) => child.id)]
          .map((session) => json(`/session/${session}/message`)))
        const parts = all.flat().flatMap((message) => message.parts ?? []).filter((part) => part.type === "tool")
        const own = parts.find((part) => part.callID === id && part.sessionID === sessionID)
        const nested = step.tool === "task" ? parts.find((part) => part.sessionID !== sessionID && part.callID === step.child) : undefined
        const outcome = (part) => part ? { status: part.state.status, output: String(part.state.output ?? part.state.error ?? "").slice(0, 600) } : { status: "none" }
        results.push({ step: step.label ?? index, asks, elapsed, ...outcome(own), ...(nested ? { child: outcome(nested) } : {}) })
      }
    } finally {
      server.stop.abort()
      const ended = await server.serving
      if (ended.error) throw ended.error
    }
    return { results, requests, project, directory }
  })
}

// The text that makes the fake model call `call` ({ id, tool, args }): a step's message, or a task's prompt.
export const marker = (call) => `CALL${Buffer.from(JSON.stringify(call)).toString("base64")}END`

// A registry with main on the fake server and the given specialists on its model.
export function fakeRegistry(specialists = {}) {
  return { version: 1, main: "fake/fake-model", compaction: { auto: true, prune: false }, specialists,
    providers: { fake: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", timeoutMs: 30000, models: { "fake-model": { id: "fake-model", name: "fake-model", tools: true, context: 65536 } } } } }
}
