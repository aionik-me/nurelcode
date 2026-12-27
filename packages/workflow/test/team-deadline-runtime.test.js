import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import timers from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { validateRegistry } from "../src/registry.js"
import { teamStore } from "../src/team-store.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const text = (message) => typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "")
const WINDOW_MS = 20000

// A llama.cpp-style server. The coder on slot 2 answers every two seconds: for its first twelve
// seconds it rewrites src/api/ship.js (progress), then it only reads it back (no progress), until
// NurelCode stops it; resumed, it submits. Main on slot 0 starts the task, then polls
// workflow_task_status, resumes the task once it shows stopped, and ends once it is submitted.
async function teamServer(t) {
  const seen = { coder: [], warned: false, stopped: false, resumed: false, limits: null, submitted: false }
  let first
  const call = (name, args, id) => ({ tool_calls: [{ index: 0, id: `call_${name}_${id}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const coderTurn = async (body) => {
    first ??= Date.now()
    const elapsed = Date.now() - first
    seen.coder.push({ elapsed, resumed: seen.resumed, last: text(body.messages.at(-1)) })
    if (body.messages.some((message) => text(message).includes("[NurelCode] Your time window for this task ends in about"))) seen.warned = true
    await timers.setTimeout(2000)
    if (seen.resumed) {
      if (body.messages.some((message) => message.role === "assistant" && JSON.stringify(message.tool_calls ?? []).includes("workflow_task_done"))) return { content: "Submitted the ship." }
      return call("workflow_task_done", {}, seen.coder.length)
    }
    return elapsed < 12000 ? call("write", { filePath: "src/api/ship.js", content: `export const ship = ${seen.coder.length}\n` }, seen.coder.length)
      : call("read", { filePath: "src/api/ship.js" }, seen.coder.length)
  }
  let coordinatorTurns = 0
  const coordinatorTurn = async (body) => {
    coordinatorTurns++
    if (coordinatorTurns === 1) return call("workflow_task_start", { agent: "glm-coder", title: "Model the runway", prompt: "Write src/api/ship.js, then commit and submit it.", paths: ["src/api/**"] }, 0)
    const results = body.messages.filter((message) => message.role === "tool").map(text)
    const taskID = results.join("\n").match(/task-[a-f0-9]{32}/)?.[0]
    const last = results.at(-1) ?? ""
    if (last.includes('"state":"waiting-review"')) { seen.submitted = true; return { content: "Coordinator finished." } }
    if (last.includes('"phase":"stopped"') && !seen.resumed) {
      seen.stopped = true
      seen.limits = last
      seen.resumed = true
      return call("workflow_task_resume", { task_id: taskID }, coordinatorTurns)
    }
    await timers.setTimeout(1500)
    if (coordinatorTurns > 120) return { content: "Coordinator gave up waiting." }
    return call("workflow_task_status", { task_id: taskID }, coordinatorTurns)
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const delta = body.id_slot === 2 ? await coderTurn(body) : await coordinatorTurn(body)
    if (response.destroyed) return
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { seen, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: a coder past its time window goes on while it progresses, and without progress is stopped with its work committed and resumes", { skip: !executable, timeout: 300000 }, (t) =>
  withRuntimeFixture({ name: "team-deadline", timeout: 300000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Deadline fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/index.js"), "export const index = 1\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    const server = await teamServer(t)
    const base = teamRegistry()
    base.providers.lan.baseURL = server.url
    // nurelcode agent update glm-coder --timeout-ms 20000: a 20 s time window; manual merge so nothing reviews it.
    base.specialists["glm-coder"].timeoutMs = WINDOW_MS
    const registry = validateRegistry({ ...base, team: { ...base.team, merge: "manual" } })
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder model the runway"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)),
    } }, { name: "team-deadline", timeout: 280000 })
    const store = await teamStore(project)
    const [task] = await store.tasks()
    const { seen } = server
    const detail = JSON.stringify({ ...seen, coder: seen.coder.map((item) => [item.elapsed, item.last.slice(0, 80)]) })
    // Progressing past its first window: still working after it, on the same turn, before any resume.
    assert.ok(seen.coder.some((item) => !item.resumed && item.elapsed > WINDOW_MS + 2000), detail)
    assert.ok(seen.warned, "a request near the window's end asked the coder to commit")
    assert.ok(seen.stopped, `main saw the task stopped, not ended: ${detail}`)
    assert.match(seen.limits, /20 s windows/, "its status explains the window")
    const budget = await store.records("budgets").read(`${task.id}.json`)
    assert.ok(budget.used >= 1, "the progressing window was continued")
    // Nothing stranded: NurelCode committed the uncommitted file on the task branch.
    const log = (await git(["log", "--format=%s", "--name-only", task.branch])).stdout
    assert.match(log, /WIP: glm-coder's uncommitted work, saved by NurelCode when task task-\w+ stopped at its time window\n\nsrc\/api\/ship\.js/)
    const mailbox = store.records(`mail/coordinator-${task.coordinator.sessionID}`)
    const notices = (await Promise.all((await mailbox.list({ namesOnly: true })).filter((name) => /^\d{12}\.json$/.test(name)).map((name) => mailbox.read(name))))
      .filter((message) => message.body.includes("Task deadline reached"))
    assert.equal(notices.length, 1, detail)
    assert.match(notices[0].body, /without progress in that window: no new commit, file change or new tool call .*NurelCode committed its uncommitted work as WIP [a-f0-9]{12} \(1 file: src\/api\/ship\.js\)\. It is stopped, not ended; .* Next: workflow_task_resume continues it in a fresh window/)
    // Resumed, it submitted from its saved work.
    assert.ok(seen.submitted, detail)
    assert.equal(task.state, "waiting-review")
    assert.ok(task.candidate?.files.includes("src/api/ship.js"))
  }))
