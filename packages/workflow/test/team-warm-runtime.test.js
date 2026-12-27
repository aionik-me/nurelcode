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
import { teamStats } from "../src/team-stats.js"
import { pruneWarmWorktrees } from "../src/team-warm.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
const text = (content) => typeof content === "string" ? content : JSON.stringify(content)
const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${Date.now()}_${Math.random().toString(16).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
const environment = (directory, config) => ({ ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
  XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) })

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

const toolResults = (body) => body.messages.filter((message) => message.role === "tool").map((message) => text(message.content))
const toolCalls = (body) => body.messages.flatMap((message) => message.tool_calls ?? [])

// What each of the four tasks is asked to do; the coder answers from the task's own prompt.
const TASKS = [
  { prompt: "TASK 1: set the exported account in src/api/account.js to 2, commit it, run workflow_task_test and request a code-review.", account: 2,
    first: [], last: [call("workflow_task_test", {})] },
  { prompt: "TASK 2: set the exported account in src/api/account.js to 3, commit it and request a code-review.", account: 3,
    first: [call("read", { filePath: "coverage/lcov.info" }), call("read", { filePath: "node_modules/dep/package.json" })], last: [] },
  { prompt: "TASK 3: set the exported account in src/api/account.js to 4, commit it and request a code-review.", account: 4,
    first: [call("read", { filePath: "node_modules/dep/package.json" })], last: [] },
  { prompt: "TASK 4: set the exported account in src/api/account.js to 5, commit it and request a code-review.", account: 5,
    first: [call("read", { filePath: "node_modules/dep/package.json" })], last: [] },
]

test("installed runtime: a coder's next task reuses its warm worktree (setup skipped, or rerun after a manifest change), a fresh one is seeded from the main checkout, and no task sees an earlier one's outputs", { skip: !executable, timeout: 420000 }, (t) =>
  withRuntimeFixture({ name: "team-warm-worktree", timeout: 415000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Warm fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await writeFile(path.join(project, "package.json"), "{\"name\":\"warm-fixture\",\"dependencies\":{\"dep\":\"1.0.0\"}}\n")
    await writeFile(path.join(project, ".gitignore"), "node_modules/\ncoverage/\n")
    await git(["add", "."])
    await git(["commit", "-qm", "fixture base"])
    const parked = path.join(project, ".nurel/team/warm/glm-coder.json")
    // Between merges the test plays the developer: it waits for cleanup to park the checkout (main
    // hears of a merge as its cleanup starts; a task started sooner just starts fresh), then before
    // task 3 changes a manifest, and before task 4 prunes the warm worktree and installs in the
    // main checkout, as a developer would.
    const between = async (next) => {
      for (let waited = 0; waited < 100 && !await exists(parked); waited++) await setTimeout(200)
      if (next === 2) {
        await writeFile(path.join(project, "package.json"), "{\"name\":\"warm-fixture\",\"dependencies\":{\"dep\":\"2.0.0\"}}\n")
        await git(["commit", "-qam", "upgrade dep"])
      }
      if (next === 3) {
        await pruneWarmWorktrees(await teamStore(project))
        await mkdir(path.join(project, "node_modules/dep"), { recursive: true })
        await writeFile(path.join(project, "node_modules/dep/package.json"), await readFile(path.join(project, "package.json")))
        await writeFile(path.join(project, "node_modules/.package-lock.json"), await readFile(path.join(project, "package.json")))
      }
    }
    const coordinator = async (body) => {
      const results = toolResults(body)
      const started = [...new Set(results.map((result) => /"id":"(task-[a-f0-9]{32})"/.exec(result)?.[1]).filter(Boolean))]
      const begin = (index) => call("workflow_task_start", { agent: "glm-coder", tier: "T1", paths: ["src/api/**"], title: `Set the account to ${TASKS[index].account}`, prompt: TASKS[index].prompt })
      if (!results.length) return begin(0)
      const last = results.at(-1)
      if (/"state":"(failed|rejected|timed-out|cancelled)"/.test(last)) return { content: "A task ended without merging." }
      if (/"state":"merged"/.test(last) && started.length === TASKS.length) return { content: "All tasks finished." }
      if (/"state":"merged"/.test(last)) {
        await between(started.length)
        return begin(started.length)
      }
      // A ready task is merged on request (auto-merge waits for main to be idle).
      const integrated = toolCalls(body).filter((item) => item.function.name === "workflow_task_integrate").map((item) => JSON.parse(item.function.arguments).task_id)
      if (/"state":"ready"/.test(last) && !integrated.includes(started.at(-1))) return call("workflow_task_integrate", { task_id: started.at(-1) })
      await setTimeout(200)
      return call("workflow_task_status", { task_id: started.at(-1) })
    }
    const coder = (body) => {
      const opening = JSON.stringify(body.messages.find((message) => message.role === "user"))
      const task = TASKS.find((item) => opening.includes(item.prompt.slice(0, 7)))
      const script = [...task.first, call("read", { filePath: "src/api/account.js" }), call("write", { filePath: "src/api/account.js", content: `export const account = ${task.account}\n` }),
        call("workflow_task_commit", { message: `feat: set the account to ${task.account}` }), ...task.last, call("workflow_review_request", { reviewer: "code-review" })]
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
    const runs = path.join(directory, "setup-runs")
    registry.team = { ...registry.team, worktreeSetup: `printf '%s\\n' "$PWD" >> ${runs}; mkdir -p node_modules/dep && cp package.json node_modules/dep/package.json && cp package.json node_modules/.package-lock.json`,
      test: "mkdir -p coverage && printf 'TN:\\n' > coverage/lcov.info && grep -q 'account = ' src/api/account.js", worktreeArtifacts: ["node_modules", "coverage"] }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder make four account changes, one after the other"],
      { cwd: project, env: environment(directory, config) }, { name: "team-warm", timeout: 380000 })
    assert.match(stdout, /All tasks finished\./)
    const store = await teamStore(project)
    const tasks = (await Promise.all((await store.records("integration-queue").list()).map(async (name) => store.task((await store.records("integration-queue").read(name)).taskID))))
      .sort((left, right) => left.createdAt - right.createdAt)
    assert.deepEqual(tasks.map((task) => task.state), ["merged", "merged", "merged", "merged"], JSON.stringify(tasks.map((task) => task.lastError)))
    assert.equal(await readFile(path.join(project, "src/api/account.js"), "utf8"), "export const account = 5\n")
    const records = await Promise.all(tasks.map((task) => store.records("worktree-cache").read(`${task.id}.json`)))
    assert.deepEqual(records.map((record) => [record.origin, record.kept, record.setup?.skipped ?? false]),
      [["fresh", [], false], ["warm", ["node_modules"], true], ["warm", ["node_modules"], false], ["seeded", ["node_modules"], true]])
    assert.deepEqual([records[1].fromTask, records[2].fromTask], [tasks[0].id, tasks[1].id])
    const setups = await Promise.all(tasks.map((task) => store.records("setup").read(`${task.id}.json`)))
    assert.deepEqual(setups.map((setup) => setup?.status ?? null), ["passed", null, "passed", null], "setup ran fresh, was skipped warm, reran after the manifest change, was skipped seeded")
    const ran = (await readFile(runs, "utf8")).split("\n").filter(Boolean)
    assert.deepEqual(tasks.map((task) => ran.includes(task.worktree)), [true, false, true, false])
    // What each coder found in its checkout.
    const found = (index) => server.requests.filter((body) => body.id_slot === 2 && JSON.stringify(body.messages).includes(TASKS[index].prompt.slice(0, 7))).flatMap(toolResults)
    assert.ok(found(1).some((result) => /not found|does not exist|No such file|ENOENT/i.test(result) && result.includes("lcov.info")), "task 2 never saw task 1's test output")
    assert.ok(found(1).some((result) => result.includes("1.0.0")), "task 2 found the kept dependency folder")
    assert.ok(found(2).some((result) => result.includes("2.0.0")), "task 3's rerun setup followed the changed manifest")
    assert.ok(found(3).some((result) => result.includes("2.0.0")), "task 4 started from the main checkout's install")
    const slot = await store.records("warm").read("glm-coder.json")
    assert.deepEqual([slot.status, slot.taskID], ["parked", tasks[3].id])
    assert.equal(await exists(path.join(project, ".nurel/warm/glm-coder/coverage")), false)
    const stats = await teamStats(store, { days: 1 })
    assert.deepEqual([stats.totals.worktrees, stats.totals.setupSkips], [{ warm: 2, seeded: 1, fresh: 1 }, 2])
  }))
