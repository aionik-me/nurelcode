import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { readTiming } from "../src/timing-log.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

// A llama.cpp-style server: the coordinator on slot 0 starts one task and waits for the coder on
// slot 2, which runs a relative command, then cds into the main checkout, then follows the refusal.
async function teamServer(t, project) {
  const coder = []
  const prompt = {}
  let finished
  const coderFinished = new Promise((resolve) => { finished = resolve })
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${coder.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const results = (body) => body.messages.filter((message) => message.role === "tool").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
  const coderTurn = (body) => {
    if (!coder.length) Object.assign(prompt, { system: body.messages[0].content, user: body.messages.find((message) => message.role === "user").content })
    coder.push(results(body))
    if (coder.length === 1) return call("bash", { command: "pwd -P", description: "Show the working directory" })
    if (coder.length === 2) return call("bash", { command: `cd ${project}/src/api && pwd -P`, description: "Show the main checkout directory" })
    const copy = results(body).at(-1).match(/Your copy is `([^`]+)`/)?.[1]
    if (coder.length === 3 && copy) return call("bash", { command: "pwd -P", workdir: copy, description: "Show the worktree copy" })
    finished()
    return { content: "Coder finished." }
  }
  let coordinatorTurns = 0
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body.id_slot === 0 && coordinatorTurns++ > 0) await Promise.race([coderFinished, delay(60000, undefined, { ref: false })])
    const delta = body.id_slot === 2 ? coderTurn(body)
      : coordinatorTurns === 1 ? call("workflow_task_start", { agent: "glm-coder", title: "Show directories", prompt: "Show where commands run.", paths: ["src/api/**"] })
      : { content: "Coordinator finished." }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { coder, prompt, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: a coder's relative command runs in its worktree and a main-checkout cd is refused with its copy", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: "team-coder-paths", timeout: 120000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Coder paths fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    const server = await teamServer(t, project)
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder show where its commands run"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)),
    } }, { name: "team-coder-paths", timeout: 100000 })
    const [task] = await (await teamStore(project)).tasks()
    assert.equal(server.coder.length >= 4, true, JSON.stringify(server.coder))
    assert.match(server.prompt.system, /Run builds, tests and typecheck inside this worktree; the main checkout is off-limits\./)
    assert.equal(server.prompt.system.includes(task.worktree), false, "the coder's system stays free of per-task paths")
    assert.equal(server.prompt.system.includes("src/api/**"), false, "task-specific edit paths do not churn the cached system prompt")
    assert.match(JSON.stringify(server.prompt.user), new RegExp(`Working directory: ${task.worktree}`), "its first user message names the worktree")
    assert.ok(JSON.stringify(server.prompt.user).includes("This task may edit only files that match src/api/**"), "its first user message carries the task-specific edit scope")
    // The machine's shell startup files may add stderr lines; pwd prints the last one.
    const printed = (results) => results.at(-1).trim().split("\n").at(-1)
    assert.equal(printed(server.coder[1]), task.worktree, "a bash call without workdir runs in the coder's worktree")
    assert.match(server.coder[2].at(-1), new RegExp(`\`${project}/src/api\` is in the main checkout, which coders never touch\\. Your copy is \`${task.worktree}/src/api\`: run the same command there`))
    assert.equal(printed(server.coder[3]), path.join(task.worktree, "src/api"), "the coder reran it in its copy")
    const requests = (await readTiming(project)).filter((entry) => entry.kind === "model" && entry.session === task.sessionID)
    assert.ok(requests.length >= 4, "the daily log includes the coder's actual model requests")
    assert.ok(requests.every((entry) => entry.agent === "glm-coder"), "the daily log names the assigned coder")
  }))
