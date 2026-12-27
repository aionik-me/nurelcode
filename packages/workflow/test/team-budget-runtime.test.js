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

// A llama.cpp-style server: the coordinator on slot 0 starts one task and waits; the coder on slot 2
// works in steps of three. Each request that carries NurelCode's wrap-up is answered with text, as
// the wrap-up asks. Its first turn writes and reads a file; continued, it commits and submits.
async function teamServer(t) {
  const coder = []
  let finished
  const coderFinished = new Promise((resolve) => { finished = resolve })
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${coder.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const coderTurn = (body) => {
    const last = body.messages.at(-1)
    const continued = body.messages.some((message) => message.role === "user" && text(message).includes("Automatic team continuation 1 of 4"))
    coder.push({ last: text(last), continued, tools: (body.tools ?? []).map((item) => item.function?.name) })
    if (text(last).includes("[NurelCode] You reached")) {
      if (continued) finished()
      return { content: continued ? "Committed and submitted the ship." : "Wrote src/api/ship.js and read it back; next I commit and submit." }
    }
    const results = body.messages.filter((message) => message.role === "tool").length
    if (!continued) return results === 0 ? call("write", { filePath: "src/api/ship.js", content: "export const ship = 1\n" }) : call("read", { filePath: "src/api/ship.js" })
    const submitted = body.messages.some((message) => message.role === "assistant" && JSON.stringify(message.tool_calls ?? []).includes("workflow_task_commit"))
    return submitted ? call("workflow_task_done", {}) : call("workflow_task_commit", { message: "Add the ship" })
  }
  let coordinatorTurns = 0
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    // The coordinator's next turn waits for the coder's last reply to settle.
    if (body.id_slot === 0 && coordinatorTurns++ > 0) await Promise.race([coderFinished.then(() => timers.setTimeout(2000)), timers.setTimeout(120000, undefined, { ref: false })])
    const delta = body.id_slot === 2 ? coderTurn(body)
      : coordinatorTurns === 1 ? call("workflow_task_start", { agent: "glm-coder", title: "Model the ship", prompt: "Write src/api/ship.js, then commit and submit it.", paths: ["src/api/**"] })
        : { content: "Coordinator finished." }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { coder, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: a coder with steps 3 that reaches its step budget is continued automatically until it submits", { skip: !executable, timeout: 240000 }, (t) =>
  withRuntimeFixture({ name: "team-budget", timeout: 240000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Budget fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/index.js"), "export const index = 1\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    const server = await teamServer(t)
    const base = teamRegistry()
    base.providers.lan.baseURL = server.url
    // nurelcode agent update glm-coder --steps 3, and manual merge so nothing reviews the candidate.
    base.specialists["glm-coder"].steps = 3
    const registry = validateRegistry({ ...base, team: { ...base.team, merge: "manual" } })
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder model the ship"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)),
    } }, { name: "team-budget", timeout: 200000 })
    const store = await teamStore(project)
    const [task] = await store.tasks()
    const turns = server.coder
    assert.deepEqual(turns.map((item) => [item.continued, item.last.includes("[NurelCode] You reached your step budget for this turn.")]),
      [[false, false], [false, false], [false, true], [true, false], [true, false], [true, true]], JSON.stringify(turns))
    assert.ok(turns.every((item) => ["bash", "edit", "write", "read"].every((name) => item.tools.includes(name))), "the coder keeps its writing tools in every turn")
    assert.equal(task.state, "waiting-review", "the continued coder submitted its candidate")
    assert.ok(task.candidate?.files.includes("src/api/ship.js"))
    assert.equal(task.counters.modelRequests, 6)
    const budget = await store.records("budgets").read(`${task.id}.json`)
    assert.equal(budget.used, 1)
    assert.deepEqual(budget.decisions.map((item) => item.action), ["continue"])
    assert.match(budget.decisions[0].body, /^Automatic team continuation 1 of 4: you reached your step budget for this turn; continue from where you stopped, with all your tools available again\. Your last state: last tool calls: write src\/api\/ship\.js; read src\/api\/ship\.js; files changed and not committed: src\/api\/ship\.js/)
  }))
