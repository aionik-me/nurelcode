import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { freezeTask } from "../src/team-config.js"
import { teamStore } from "../src/team-store.js"
import { readStanding } from "../src/team-standing.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate } from "../src/team-worktree.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const EVIDENCE = "Added parser edge-case tests that fail without the fix"

// A llama.cpp-style server: the coordinator on slot 0 rewards glm-coder for an earlier approved
// task, then (once that task is ended, freeing the coder) starts a new task for it; the coder on
// slot 2 finishes at once, and its first user message is kept.
async function teamServer(t, { seeded, store }) {
  const coder = { user: undefined }
  const coordinator = { rewarded: undefined, started: undefined }
  let finished
  const coderFinished = new Promise((resolve) => { finished = resolve })
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const result = (body, name) => body.messages.find((message) => message.role === "tool" && message.tool_call_id === `call_${name}`)?.content
  const coordinatorTurn = async (body) => {
    coordinator.rewarded ??= result(body, "workflow_reward")
    coordinator.started ??= result(body, "workflow_task_start")
    if (!coordinator.rewarded) return call("workflow_reward", { agent: "glm-coder", task_id: seeded.id, kind: "reward", behaviour: "tests", reason: EVIDENCE })
    if (!coordinator.started) {
      // The rewarded task ends, so glm-coder is free for the next one.
      const current = await store.task(seeded.id)
      if (current.state !== "cancelled") await store.transition(seeded.id, { revision: current.revision, state: "cancelled", phase: "ended" })
      return call("workflow_task_start", { agent: "glm-coder", title: "Next feature", prompt: "Build the next feature." })
    }
    await Promise.race([coderFinished, delay(60000, undefined, { ref: false })])
    return { content: "Coordinator finished." }
  }
  const coderTurn = (body) => {
    coder.user ??= body.messages.find((message) => message.role === "user").content
    finished()
    return { content: "Coder finished." }
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const delta = body.id_slot === 2 ? coderTurn(body) : await coordinatorTurn(body)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { coder, coordinator, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: main's reward for a coder's approved work reaches that coder's next task brief", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: "team-standing", timeout: 120000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = async (args) => (await execute("git", args, { cwd: project })).stdout.trim()
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Standing fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "app.js"), "export const app = 1\n")
    await git(["add", "."])
    await git(["commit", "-qm", "fixture base"])
    const registry = teamRegistry()
    // glm-coder's earlier task, approved by code-review in an earlier main session.
    const store = await teamStore(project)
    const earlier = { sessionID: "ses_earlier", directory: project }
    await store.registerCoordinator(earlier)
    const created = await store.createTask({ coordinator: earlier, snapshot: freezeTask(registry, "glm-coder"), title: "Parser fix", prompt: "Fix the parser",
      baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
    await createTaskWorktree(project, created)
    const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: "ses_earlier_coder" })
    const running = await store.transition(created.id, { revision: bound.revision, state: "running" })
    await writeFile(path.join(running.worktree, "app.js"), "export const app = 2\n")
    await commitTask(project, await store.task(running.id), "fix: parser")
    const candidate = await prepareTaskCandidate(project, await store.task(running.id))
    const reviewID = `review-${randomUUID().replaceAll("-", "")}`
    await store.records("reviews").publish(`${reviewID}.json`, { version: 1, id: reviewID, taskID: running.id, coordinator: earlier, reviewer: { agent: "code-review" }, candidate })
    let seeded = await store.task(running.id)
    for (const state of ["waiting-review", "reviewing", "approved"]) seeded = await store.transition(running.id, { revision: seeded.revision, state, candidate, reviewID })

    const server = await teamServer(t, { seeded, store })
    registry.providers.lan.baseURL = server.url
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Reward glm-coder for its parser tests, then give it the next feature"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)),
    } }, { name: "team-standing", timeout: 100000 })
    assert.match(String(server.coordinator.rewarded), /"recorded"|"entry"/, `main's reward was recorded: ${server.coordinator.rewarded}`)
    assert.match(String(server.coordinator.started), /"agent":"glm-coder"/, `the next task went to glm-coder: ${server.coordinator.started}`)
    const [entry] = await readStanding(store)
    assert.deepEqual([entry.agent, entry.kind, entry.behaviour, entry.task, entry.reason], ["glm-coder", "reward", "tests", seeded.id, EVIDENCE])
    const next = (await store.tasks()).find((task) => task.id !== seeded.id)
    assert.match(next.snapshot.standing, /Your standing: 1 reward, 0 concerns\. Latest: rewarded for tests that prove the change on "Parser fix": Added parser edge-case tests/, "frozen with the task")
    const user = JSON.stringify(server.coder.user)
    assert.ok(user.includes("[Standing] Main spot-checks finished work and rewards tests that prove the change"), `the coder's assignment names what main rewards: ${user}`)
    assert.ok(user.includes(`rewarded for tests that prove the change on \\"Parser fix\\": ${EVIDENCE}`), "and the reward it earned, with main's evidence")
  }))
