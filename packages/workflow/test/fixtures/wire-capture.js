import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import net from "node:net"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { buildConfig } from "../../src/config.js"
import { privateEnvironment } from "../../src/privacy.js"
import { saveRegistry } from "../../src/registry.js"
import { systemSections } from "../../src/prefix-trace.js"
import { transcript } from "../../src/engine/index.js"
import { runtimeReady, seedRuntimePlugins } from "./runtime-process.js"

const execute = promisify(execFile)

// The pinned runtime's own system prompt for an agent without one (its generic provider prompt, which
// names the runtime). A golden shows it as RUNTIME_PROMPT.marker, which a capture puts in its place.
export const RUNTIME_PROMPT = { sha256: "066a60e1f3fba947dc181e07129dddea18a9bf3f8602b3534289953dc6334eb3", chars: 8529,
  marker: "[the runtime's own default system prompt, 8529 characters]" }

/**
 * A model server on loopback for a runtime test. It keeps every chat request as it arrived on the
 * wire, with the agent agent-header-plugin.js names, and answers each with one streamed chunk:
 * reply(request, earlier) resolves { delta, usage? }. A model list names `models`; its slots read idle.
 */
export async function wireServer(t, reply, models = []) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/v1/models")
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model" })) }))
    // Like llama.cpp's: every slot idle once its requests ended, which a lane whose reply was cut off waits for.
    if (request.method === "GET" && request.url === "/slots")
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2, 3].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const captured = { agent: request.headers["x-nurel-fixture-agent"] ?? null, body: JSON.parse(Buffer.concat(chunks).toString()) }
    const earlier = [...requests]
    requests.push(captured)
    const answer = await reply(captured, earlier)
    const delta = answer.delta
    const usage = answer.usage ?? { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "wire", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { requests, host: `127.0.0.1:${server.address().port}`, url: `http://127.0.0.1:${server.address().port}/v1` }
}

/** One scripted tool call, as a reply's delta. */
export function call(name, args, id = `call_${name}`) {
  return { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }
}

/**
 * What one captured request gives its model, as a golden file holds it (`normalize` replaces a
 * run's folders, ids and server): its system messages, split into the runtime's sections (the
 * agent's prompt first, the runtime's own default prompt as its marker), and its tools by name with
 * their parameters. Text NurelCode writes (the agent's prompt, its tools' descriptions) is kept as a
 * digest, which the golden's own text must match; text the runtime adds (its other system sections,
 * its own tools) is kept whole. chars: the system and tools' characters as sent, normalized, the prefix's size.
 */
export function wireView(body, normalize) {
  const system = body.messages.filter((message) => message.role === "system").map((message) => message.content)
    .map((text) => normalize(sha(text.slice(0, RUNTIME_PROMPT.chars)) === RUNTIME_PROMPT.sha256 ? `${RUNTIME_PROMPT.marker}${text.slice(RUNTIME_PROMPT.chars)}` : text))
  const tools = Object.fromEntries((body.tools ?? []).map((tool) => tool.function).sort((a, b) => a.name.localeCompare(b.name)).map((tool) => [tool.name, {
    ...tool.name.startsWith("workflow_") ? { sha256: sha(normalize(tool.description ?? "")) } : { description: normalize(tool.description ?? "") },
    parameters: Object.keys(tool.parameters?.properties ?? {}).sort() }]))
  return {
    // The blank line the runtime leaves where NurelCode moved its environment block out is no section's text.
    system: system.flatMap(systemSections).map((section) => ({ ...section, text: section.text.replace(/\n+$/, "") }))
      .map((section) => section.label === "agent prompt" ? { section: section.label, sha256: sha(section.text) } : { section: section.label, text: section.text }),
    tools,
    // Counted as normalized: a run's folders are as long as the machine's temporary folder makes them.
    chars: body.messages.filter((message) => message.role === "system").reduce((sum, message) => sum + normalize(message.content).length, 0)
      + (body.tools ?? []).reduce((sum, tool) => sum + normalize(tool.function.description ?? "").length + JSON.stringify(tool.function.parameters ?? {}).length, 0),
  }
}

export function sha(text) {
  return createHash("sha256").update(text).digest("hex")
}

// A project with the runtime's private folders beside it; committed: a repository with a first commit.
export async function workspace(directory, { committed }) {
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  await writeFile(path.join(project, ".gitignore"), ".opencode/\n")
  if (committed) for (const args of [["init", "-q", "-b", "main"], ["add", ".gitignore"], ["-c", "user.name=Wire fixture", "-c", "user.email=fixture@invalid.example", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]])
    await execute("git", args, { cwd: project })
  return project
}

// Serves the runtime with the registry's configuration as `harness` builds it, with the NurelCode
// plugins ready on this machine (plugins), each offered in every project, sends each message to its
// session (a new one unless it names one) as its agent, waits until done() says the conversation got
// where the test needs it, and stops the runtime. Resolves the sessions the messages went to.
export async function converse({ runtime, directory, run, project, registry, servers, harness = { buildConfig, privateEnvironment }, plugins = [], messages, done }) {
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const config = harness.buildConfig(registry, filename, project, { HOME: path.join(directory, "home") }, new Set(), {}, plugins, {})
  config.plugin.unshift([new URL("./agent-header-plugin.js", import.meta.url).href, {}])
  const served = await serve(run, runtime, { cwd: project, env: { ...harness.privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } })
  const api = async (method, route, body) => {
    const response = await fetch(`${served.base}${route}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route} ${response.status}: ${text.slice(0, 400)}`)
    return text ? JSON.parse(text) : undefined
  }
  const sessions = []
  const outcome = await Promise.resolve().then(async () => {
    for (const message of messages) {
      const session = message.session ?? (await api("POST", "/session", {})).id
      sessions.push(session)
      await api("POST", `/session/${session}/message`, { agent: message.agent, parts: [{ type: "text", text: message.text }] })
    }
    for (const deadline = Date.now() + 180000; !done();) {
      if (Date.now() > deadline) throw new Error(`The conversation stopped short: ${servers.flatMap((server) => server.requests.map((request) => request.agent)).join(", ")}`)
      await setTimeout(250)
    }
    // The step after the one awaited, so nothing the test reads is still being written.
    await setTimeout(1000)
  }).then(() => ({}), (error) => ({ error }))
  served.stop.abort()
  await served.exited.catch(() => undefined)
  // Every request as it reached the model, kept with a failing run's evidence (NUREL_KEEP_EVIDENCE=1 keeps it always).
  for (const server of servers) await writeFile(path.join(directory, `requests-${server.host.replace(/\W/g, "-")}.json`), JSON.stringify(server.requests, null, 1))
  if (outcome.error) throw outcome.error
  return { sessions }
}

// Main starts one coding task; its coder writes a file, which fills its context so the runtime
// compacts it, then commits and asks code-review, which approves at once, or as review(body) says.
export function teamReply({ review = approve } = {}) {
  return ({ agent, body }) => {
    const step = stepOf(body)
    if (agent === transcript.summaryAgent) return { delta: { content: "SUMMARY: the coder wrote src/capture.txt; next it commits it and asks code-review for a review." } }
    if (agent === "nurel") return { delta: step === 0 && lastUser(body).includes("Capture: start")
      ? call("workflow_task_start", { agent: "glm-coder", title: "Capture file", prompt: "Write src/capture.txt holding one line, commit it and ask code-review for a review." })
      : { content: "Noted." } }
    // A coder goes by what its conversation holds, which after compaction is the summary.
    if (agent === "nurel-writer") {
      const called = (name) => body.messages.some((message) => message.tool_calls?.some((item) => item.function?.name === name))
      if (called("workflow_review_request")) return { delta: { content: "Submitted for review." } }
      if (called("workflow_task_commit")) return { delta: call("workflow_review_request", { reviewer: "code-review" }) }
      if (called("write") || JSON.stringify(body.messages).includes("SUMMARY: the coder wrote"))
        return { delta: call("workflow_task_commit", { message: "feat: add the capture file\n\nDone: src/capture.txt holds its line. Next: review." }) }
      return { delta: call("write", { filePath: "src/capture.txt", content: "capture\n" }), usage: { prompt_tokens: 524000, completion_tokens: 10, total_tokens: 524010 } }
    }
    if (agent === "code-review") return { delta: review(body) }
    return { delta: { content: "Done." } }
  }
}

// A reviewer that publishes its approval first, then ends its turn.
export function approve(body) {
  return stepOf(body) === 0 ? call("workflow_review_verdict", { approved: true, findings: "No defects: src/capture.txt holds the requested line." }) : { content: "Approved." }
}

// The assistant steps since the request's last user message.
export function stepOf(body) {
  return body.messages.slice(body.messages.findLastIndex((message) => message.role === "user") + 1).filter((message) => message.role === "assistant").length
}

export function lastUser(body) {
  const content = body.messages.findLast((message) => message.role === "user")?.content
  return typeof content === "string" ? content : JSON.stringify(content ?? "")
}

// `opencode serve` on an uncommon free port; a port taken in between is tried again.
async function serve(run, runtime, options, attempt = 1) {
  const port = await freePort()
  const stop = new AbortController()
  const exited = run(runtime, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs", "--log-level", "DEBUG"], options, { name: `serve-${attempt}`, timeout: 240000, stop: stop.signal })
  const base = `http://127.0.0.1:${port}`
  const failure = await runtimeReady(`${base}/session`, exited)
  if (!failure) return { base, stop, exited }
  stop.abort()
  await exited.catch(() => undefined)
  if (attempt < 3 && /EADDRINUSE|in use/i.test(failure.message)) return serve(run, runtime, options, attempt + 1)
  throw failure
}

async function freePort() {
  const port = 48000 + Math.floor(Math.random() * 1000)
  const free = await new Promise((resolve) => {
    const probe = net.createServer().once("error", () => resolve(false))
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)))
  })
  return free ? port : freePort()
}
