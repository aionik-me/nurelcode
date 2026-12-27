import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { attachSession } from "../src/team-attach.js"
import { readTeamLog } from "../src/team-log.js"
import { readTeamPause } from "../src/team-pause.js"
import { teamStore } from "../src/team-store.js"
import { mailFromUser } from "../src/team-user-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const cli = new URL("../src/cli.js", import.meta.url).pathname

// One llama.cpp-style server with three slots: the coordinator on 0, the reviewer on 1, the coder on
// 2. The coder's second request waits until release(), so the team pauses while it works. The coder
// follows what it reads: the pause instruction in a tool result makes it commit and stop, and the
// resume note in its mail makes it submit for review. Every request is kept with its time.
async function teamServer(t) {
  const requests = []
  const turns = { coder: 0, reviewer: 0 }
  const gate = Promise.withResolvers()
  const reached = Promise.withResolvers()
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const reviewer = [call("read", { filePath: "src/api/account.js" }), call("workflow_review_diff", {}),
    call("workflow_review_verdict", { approved: true, findings: "The account is now 2 as required; no defects." })]
  const coordinator = (body) => {
    const recent = body.messages.slice(body.messages.findLastIndex((message) => message.role === "user"))
    if (recent.some((message) => message.role === "tool")) return { content: "The coder is assigned; I am ending my turn." }
    if (!JSON.stringify(recent[0]).includes("Have glm-coder")) return { content: "Noted." }
    return call("workflow_task_start", { agent: "glm-coder", title: "Set the account", prompt: "Set the exported account in src/api/account.js to 2, commit it and request a code-review.", paths: ["src/api/**"] })
  }
  const coder = (body) => {
    const turn = body.messages.slice(body.messages.findLastIndex((message) => message.role === "user"))
    const results = turn.filter((message) => message.role === "tool").length
    const last = JSON.stringify(body.messages.at(-1))
    if (JSON.stringify(turn[0]).includes("[Team mail wake through ")) {
      if (!results) return call("workflow_inbox", {})
      if (last.includes("The team resumed") && results === 1) return call("workflow_review_request", { reviewer: "code-review" })
      return { content: "Submitted for review." }
    }
    if (last.includes("The team is pausing (maintenance)")) return call("workflow_task_commit", { message: "wip: set the account to 2; left: request the review" })
    if (results === 0) return call("read", { filePath: "src/api/account.js" })
    if (results === 1) return call("write", { filePath: "src/api/account.js", content: "export const account = 2\n" })
    return { content: "Committed; waiting for the team to resume." }
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const role = ["coordinator", "reviewer", "coder"][body.id_slot]
    requests.push({ role, at: Date.now(), body })
    if (role === "coder" && turns.coder++ === 1) {
      reached.resolve()
      await gate.promise
    }
    const delta = role === "coordinator" ? coordinator(body) : role === "coder" ? coder(body) : reviewer[turns.reviewer++] ?? { content: "reviewer finished." }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { gate.resolve(); return new Promise((resolve) => server.close(resolve)) })
  return { requests, reached: reached.promise, release: gate.resolve, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: a coder paused mid-task commits its WIP, nothing calls the models while the team is paused, and after the resume it finishes", {
  skip: !executable, timeout: 300000,
}, (t) => withRuntimeFixture({ name: "team-pause", timeout: 300000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.name", "Pause fixture"], ["config", "user.email", "fixture@invalid.example"]]) await execute("git", args, { cwd: project })
  await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
  for (const args of [["add", "src"], ["commit", "-qm", "fixture base"]]) await execute("git", args, { cwd: project })
  const server = await teamServer(t)
  const registry = teamRegistry()
  registry.providers.lan.baseURL = server.url
  registry.team = { ...registry.team, test: "grep -q 'account = 2' src/api/account.js" }
  const filename = path.join(directory, "registry.json")
  await writeFile(filename, JSON.stringify(registry))
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache") }
  const nurelcode = (...args) => execute(process.execPath, [cli, "--registry", filename, "--workspace", project, ...args], { env }).then((result) => result.stdout)
  const port = await freePort()
  const stop = new AbortController()
  const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env: { ...env,
    OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)) } }, { name: "serve", timeout: 290000, stop: stop.signal })
  const outcome = await Promise.resolve().then(async () => {
    const base = `http://127.0.0.1:${port}`
    const query = `directory=${encodeURIComponent(project)}`
    const api = async (method, route, body) => {
      const response = await fetch(`${base}${route}?${query}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${route} ${response.status}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : undefined
    }
    await until(() => fetch(`${base}/session?${query}`, { signal: AbortSignal.timeout(5000) }).then((response) => response.ok, () => false), "the server", 60000)
    const main = await api("POST", "/session", {})
    await api("POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Have glm-coder set the account to 2 and get it reviewed" }] })
    await server.reached
    const store = await teamStore(project)
    // A terminal UI shows main throughout, so the root would remind, wake and retry as it does for
    // a coordinator that handed its work to the team; the pause must hold all of it.
    const attached = () => attachSession(store, main.id)
    await attached()
    const [task] = await store.tasks({ activeOnly: true })
    // The user pauses the team while the coder is mid-task, as from another terminal.
    const pausing = await nurelcode("team", "pause", "--reason", "maintenance")
    assert.match(pausing, /^Team pausing… \(1 coder wrapping up\)\nReason: maintenance\nIn flight:\n {2}glm-coder · Set the account/)
    server.release()
    const paused = await until(async () => {
      await attached()
      const record = await readTeamPause(store)
      return record?.state === "paused" ? record : undefined
    }, "the team to be paused", 90000)
    assert.equal(paused.tasks[task.id].outcome, "committed", JSON.stringify(paused.tasks[task.id]))
    assert.ok(server.requests.some((request) => request.role === "coder" && JSON.stringify(request.body.messages).includes("[Urgent from NurelCode] The team is pausing (maintenance)")),
      "the coder heard the wrap-up instruction with its next tool result")
    const { stdout: log } = await execute("git", ["log", "--format=%s", "-1", task.branch], { cwd: project })
    assert.equal(log.trim(), "wip: set the account to 2; left: request the review", "the WIP is committed on the task branch")
    assert.match(await nurelcode("team", "pause"), /The team was already pausing or paused\.\nTeam paused · resumable · nurelcode team resume\n/)
    // While paused: the user's urgent mail to the coder queues its wake, and the root sweeps (every
    // 10 s) with main attached and the coder's turn unsubmitted; still nothing calls a model.
    await mailFromUser(store, { sessionID: main.id, directory: project }, { to: task.id, text: "Are you still there?" })
    const quiet = Date.now()
    while (Date.now() - quiet < 15000) {
      await attached()
      await setTimeout(1000)
    }
    const during = server.requests.filter((request) => request.at > paused.pausedAt)
    assert.deepEqual(during.map((request) => request.role), [], "no model request while the team is paused")
    assert.equal((await readTeamPause(store)).state, "paused")
    assert.match(await nurelcode("team", "resume"), /^Team resuming/)
    const finished = await until(async () => {
      await attached()
      const current = await store.task(task.id)
      return ["ready", "merged", "failed", "cancelled", "timed-out", "rejected"].includes(current.state) || current.phase === "interrupted" && current.lastError ? current : undefined
    }, "the task to finish", 150000)
    assert.ok(["ready", "merged"].includes(finished.state) && finished.lastError === null, JSON.stringify(finished))
    assert.equal(await readTeamPause(store), undefined, "the resume was carried out")
    assert.ok(server.requests.some((request) => request.role === "coder" && JSON.stringify(request.body.messages).includes("The team resumed after the pause (maintenance)")),
      "the coder read that the team resumed")
    const notes = (await readTeamLog(store.directory)).filter((entry) => entry.type === "note").map((entry) => entry.detail)
    assert.ok(notes.some((detail) => /^The team resumed after \d+ min \(maintenance\)$/.test(detail ?? "")), notes.join("\n"))
    assert.ok(notes.some((detail) => /^The team pause did not count against this task's time/.test(detail ?? "")), "the coder's first pass got the paused time back")
  }).then(() => undefined, (error) => error)
  stop.abort()
  const ended = await exited
  if (outcome) throw outcome
  assert.doesNotMatch(ended.stderr, /failed to load plugin|plugin config hook failed|Team runtime unavailable/)
}))

async function until(check, label, timeout = 30000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await check().catch(() => undefined)
    if (value) return value
    await setTimeout(200)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
