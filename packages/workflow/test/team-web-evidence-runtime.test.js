import { test } from "node:test"
import assert from "node:assert/strict"
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { testingTrust, trustTesting } from "../src/test-tiers.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
const text = (content) => typeof content === "string" ? content : JSON.stringify(content)
const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${Date.now()}_${Math.random().toString(16).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
const environment = (directory, config) => ({ ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
  XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })
const toolResults = (body) => body.messages.filter((message) => message.role === "tool").map((message) => text(message.content))
const toolCalls = (body) => body.messages.flatMap((message) => message.tool_calls ?? [])

// One llama.cpp-style server: the coordinator on slot 0, the reviewer on 1, the coder on 2. Each role
// answers from the conversation it is sent, so retries and summaries cannot shift a script.
async function scriptedServer(t, roles) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const delta = body.tools ? await roles[body.id_slot ?? 0](body) : { content: "Fixture title" }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1` }
}

// The user's three.js game: the web app lives in web/, its test bootstraps web/node_modules (npm ci off
// the lockfile) and builds web/dist, both ignored by the project's .gitignore, and the project's
// .nurel/testing.json sets a setup stage that runs before the tests.
test("installed runtime: a web task whose test bootstraps web/node_modules and web/dist gets a counted result, after the project's testing.json setup", { skip: !executable, timeout: 300000 }, (t) =>
  withRuntimeFixture({ name: "team-web-evidence", timeout: 295000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/web/src", "project/.nurel"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Web fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "web/src/game.js"), "export const speed = 1\n")
    await writeFile(path.join(project, "web/package.json"), "{\"name\":\"game\",\"private\":true}\n")
    await writeFile(path.join(project, ".gitignore"), "node_modules/\ndist/\n")
    await git(["add", "."])
    await git(["commit", "-qm", "fixture base"])
    await writeFile(path.join(project, ".nurel/testing.json"), JSON.stringify({
      setup: "mkdir -p web/node_modules && echo setup > web/node_modules/.setup-ran",
      full: "cd web && test -f node_modules/.setup-ran && mkdir -p node_modules/.bin dist && echo vitest > node_modules/.bin/vitest && echo built > dist/game.js && grep -q 'speed = 2' src/game.js",
      affected: null,
    }))
    // The user saw its commands (nurelcode testing trust): a run without a prompt refuses unseen ones.
    const seen = { HOME: path.join(directory, "home"), XDG_STATE_HOME: path.join(directory, "state") }
    await trustTesting(project, (await testingTrust(project, seen)).hash, seen)
    const coordinator = async (body) => {
      const results = toolResults(body)
      const started = /"id":"(task-[a-f0-9]{32})"/.exec(results.join("\n"))?.[1]
      if (!started) return call("workflow_task_start", { agent: "glm-coder", tier: "T1", paths: ["web/**"], title: "Raise the game speed", prompt: "Set the exported speed in web/src/game.js to 2, commit it, run workflow_task_test and request a code-review." })
      const last = results.at(-1)
      if (/"state":"(failed|rejected|timed-out|cancelled)"/.test(last)) return { content: "The task ended without merging." }
      if (/"state":"merged"/.test(last)) return { content: "The task merged." }
      const integrated = toolCalls(body).some((item) => item.function.name === "workflow_task_integrate")
      if (/"state":"ready"/.test(last) && !integrated) return call("workflow_task_integrate", { task_id: started })
      await setTimeout(200)
      return call("workflow_task_status", { task_id: started })
    }
    const coder = (body) => [call("read", { filePath: "web/src/game.js" }), call("write", { filePath: "web/src/game.js", content: "export const speed = 2\n" }),
      call("workflow_task_commit", { message: "feat: raise the game speed" }), call("workflow_task_test", {}), call("workflow_review_request", { reviewer: "code-review" })][toolCalls(body).length]
      ?? { content: "Coder finished." }
    const reviewer = (body) => {
      const calls = toolCalls(body).map((item) => item.function.name)
      if (calls.includes("workflow_review_verdict")) return { content: "Review finished." }
      return calls.includes("workflow_review_diff") ? call("workflow_review_verdict", { approved: true, findings: "The speed is raised as required; no defects." }) : call("workflow_review_diff", {})
    }
    const server = await scriptedServer(t, [coordinator, reviewer, coder])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder raise the game speed"],
      { cwd: project, env: environment(directory, buildConfig(registry, filename, project)) }, { name: "team-web-evidence", timeout: 260000 })
    assert.match(stdout, /The task merged\./)
    const store = await teamStore(project)
    const [queued] = await store.records("integration-queue").list()
    const task = await store.task((await store.records("integration-queue").read(queued)).taskID)
    assert.equal(task.state, "merged", task.lastError)
    // The project's setup is the task's setup, and dependency folders count at any depth.
    assert.equal(task.snapshot.team.setup, "mkdir -p web/node_modules && echo setup > web/node_modules/.setup-ran")
    assert.ok(task.snapshot.team.artifacts.includes("**/node_modules"), JSON.stringify(task.snapshot.team.artifacts))
    // What the coder read back from workflow_task_test: a counted pass, not "Not counted".
    const tested = server.requests.filter((body) => body.id_slot === 2).flatMap(toolResults).find((result) => /"status":"(passed|invalidated|failed)"/.test(result))
    assert.match(tested, /"status":"passed"/, tested)
    assert.doesNotMatch(tested, /Not counted/)
    const runs = store.records(`task-tests/${task.id}`)
    const records = await Promise.all((await runs.list({ namesOnly: true })).map((name) => runs.read(name)))
    assert.deepEqual(records.map((record) => [record.status, record.verifiedAfter, record.setupResult?.passed]), [["passed", true, true]])
    // The merge gate took that pass for the same commit instead of running the suite again.
    const gate = await store.records(`review-checks/${task.reviewID}`).read("test.json")
    assert.deepEqual([gate.status, gate.reused?.runID], ["passed", records[0].id])
    assert.equal(await readFile(path.join(project, "web/src/game.js"), "utf8"), "export const speed = 2\n")
    assert.equal(await exists(path.join(project, "web/dist")), false, "nothing the tests built reached the main checkout")
  }))
