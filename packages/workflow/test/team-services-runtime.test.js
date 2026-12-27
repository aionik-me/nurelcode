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
import { listServices } from "../src/services.js"
import { readTeamLog } from "../src/team-log.js"
import { teamStore } from "../src/team-store.js"
import { freePort, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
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
// What a server sent to the background answers, or null once nothing listens on its port.
const answer = (port) => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }).then((response) => response.text(), () => null)

// A port nothing listens on now, for a server an agent starts.
// The command an agent runs to send a tiny server to the background, as coders do with a dev
// server: it answers with its working folder and ends itself after ten minutes at the latest.
const serve = (port) => `nohup '${process.execPath}' -e "require('http').createServer((q, s) => s.end(process.cwd())).listen(${port}, '127.0.0.1'); setTimeout(() => process.exit(0), 600000)" > /dev/null 2>&1 &`

// One llama.cpp-style server: the coordinator on slot 0, the reviewer on 1, the coder on 2. Each
// role answers from the conversation it is sent, so retries and summaries cannot shift a script.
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

test("installed runtime: a dev server a coder sent to the background stops when its task merges, before its checkout is parked; the next task reuses the warm worktree; main's server in the main checkout keeps running", { skip: !executable || !["darwin", "linux"].includes(process.platform), timeout: 300000 }, (t) =>
  withRuntimeFixture({ name: "team-services-cleanup", timeout: 295000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Services fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await git(["add", "."])
    await git(["commit", "-qm", "fixture base"])
    const ports = { main: await freePort(), coder: await freePort() }
    // Main's and the coder's servers outlive the runtime when the test fails: they are stopped here.
    t.after(async () => {
      const left = (await listServices().catch(() => [])).filter((service) => [ports.main, ports.coder].includes(service.port) && service.process.cwd.startsWith(directory))
      left.forEach((service) => process.kill(service.pid, "SIGKILL"))
    })
    const parked = path.join(project, ".nurel/team/warm/glm-coder.json")
    // What the coder's server answered while its task ran, and once its checkout was parked.
    const seen = { running: null, parked: undefined }
    const coordinator = async (body) => {
      const results = toolResults(body)
      const started = [...new Set(results.map((result) => /"id":"(task-[a-f0-9]{32})"/.exec(result)?.[1]).filter(Boolean))]
      const begin = (account) => call("workflow_task_start", { agent: "glm-coder", tier: "T1", paths: ["src/api/**"], title: `Set the account to ${account}`, prompt: `TASK ${account}: set the exported account in src/api/account.js to ${account}, commit it and request a code-review.` })
      if (!results.length) return call("bash", { command: serve(ports.main), description: "Start main's server" })
      if (results.length === 1) return begin(2)
      const last = results.at(-1)
      if (/"state":"(failed|rejected|timed-out|cancelled)"/.test(last)) return { content: "A task ended without merging." }
      if (/"state":"merged"/.test(last) && started.length === 2) return { content: "All tasks finished." }
      if (/"state":"merged"/.test(last)) {
        // Main hears of a merge as its cleanup starts; the checkout is parked once cleanup ends.
        for (let waited = 0; waited < 100 && !await exists(parked); waited++) await setTimeout(200)
        seen.parked = await answer(ports.coder)
        return begin(3)
      }
      // A ready task is merged on request (auto-merge waits for main to be idle).
      const integrated = toolCalls(body).filter((item) => item.function.name === "workflow_task_integrate").map((item) => JSON.parse(item.function.arguments).task_id)
      if (/"state":"ready"/.test(last) && !integrated.includes(started.at(-1))) {
        seen.running ??= await answer(ports.coder)
        return call("workflow_task_integrate", { task_id: started.at(-1) })
      }
      await setTimeout(200)
      return call("workflow_task_status", { task_id: started.at(-1) })
    }
    const coder = (body) => {
      const opening = JSON.stringify(body.messages.find((message) => message.role === "user"))
      const account = opening.includes("TASK 2:") ? 2 : 3
      const script = [...account === 2 ? [call("bash", { command: serve(ports.coder), description: "Start the dev server" })] : [],
        call("write", { filePath: "src/api/account.js", content: `export const account = ${account}\n` }),
        call("workflow_task_commit", { message: `feat: set the account to ${account}` }), call("workflow_review_request", { reviewer: "code-review" })]
      return script[toolCalls(body).length] ?? { content: "Coder finished." }
    }
    const reviewer = (body) => {
      const calls = toolCalls(body).map((item) => item.function.name)
      if (calls.includes("workflow_review_verdict")) return { content: "Review finished." }
      return calls.includes("workflow_review_diff") ? call("workflow_review_verdict", { approved: true, findings: "The account is set as required; no defects." }) : call("workflow_review_diff", {})
    }
    const server = await scriptedServer(t, [coordinator, reviewer, coder])
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    registry.team = { ...registry.team, test: "grep -q 'account = ' src/api/account.js" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder make two account changes, one after the other"],
      { cwd: project, env: environment(directory, config) }, { name: "team-services", timeout: 260000 })
    assert.match(stdout, /All tasks finished\./)
    const store = await teamStore(project)
    const tasks = (await Promise.all((await store.records("integration-queue").list()).map(async (name) => store.task((await store.records("integration-queue").read(name)).taskID))))
      .sort((left, right) => left.createdAt - right.createdAt)
    assert.deepEqual(tasks.map((task) => task.state), ["merged", "merged"], JSON.stringify(tasks.map((task) => task.lastError)))
    assert.equal(await readFile(path.join(project, "src/api/account.js"), "utf8"), "export const account = 3\n")
    assert.equal(seen.running, tasks[0].worktree, "the coder's server ran in its task's worktree while the task did")
    assert.equal(seen.parked, null, "it was stopped by the time the checkout was parked")
    const notes = (await readTeamLog(store.directory)).filter((row) => row.from === "root" && /^Stopped /.test(row.detail ?? ""))
    assert.deepEqual(notes.map((row) => [row.task, row.detail.replace(/\(.+\)/, "(…)")]), [[tasks[0].id, `Stopped glm-coder's server on :${ports.coder} (…) in its worktree when its task went into integration`]])
    const reused = await store.records("worktree-cache").read(`${tasks[1].id}.json`)
    assert.deepEqual([reused.origin, reused.fromTask], ["warm", tasks[0].id], "the next task reused the parked checkout")
    assert.equal(await answer(ports.main), project, "main's server in the main checkout keeps running")
  }))
