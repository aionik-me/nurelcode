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
import { applyLesson, applyLessonEdit, lessonsFile } from "../src/lessons.js"
import { teamStore } from "../src/team-store.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE

// A llama.cpp-style server: main on slot 0 has a lesson accepted while its first turn runs, then
// starts one task; the coder on slot 2 answers once. Every prompt each of them sent is kept.
async function lessonServer(t, project) {
  const main = []
  const coder = []
  let finished
  const coderFinished = new Promise((resolve) => { finished = resolve })
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const delta = body.id_slot === 2 ? (coder.push(body), finished(), { content: "Coder finished." }) : await mainTurn(body)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  const mainTurn = async (body) => {
    main.push(body)
    if (main.length > 1) {
      await Promise.race([coderFinished, delay(60000, undefined, { ref: false })])
      return { content: "Coordinator finished." }
    }
    // Accepted mid-session: main's running session must not see it, the task started next must.
    await applyLesson(project, { text: "Late lesson: commit before asking for review.", roles: ["coder"] }, undefined, { ...process.env, XDG_STATE_HOME: path.join(path.dirname(project), "state") })
    return { tool_calls: [{ index: 0, id: "call_start", type: "function", function: { name: "workflow_task_start", arguments: JSON.stringify({ agent: "glm-coder", title: "Tidy accounts", prompt: "Tidy the accounts module.", paths: ["src/api/**"] }) } }] }
  }
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { main, coder, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: main's system prompt carries its session's frozen lessons and a coder's assignment its role's lessons from task start", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: "lessons-prompts", timeout: 120000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api", "project/.nurel"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Lessons fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    await writeFile(lessonsFile(project), "# Project lessons\n\n- [L1] (main) Main lesson: ask the user before any git init.\n- [L2] (coder) Coder lesson: run the focused test file first.\n- [L3] (reviewer) Reviewer lesson: check listeners for focus guards.\n")
    // Written here by hand, so accepted as the user would, in the runtime's own state folder.
    for (const id of ["L1", "L2", "L3"]) await applyLessonEdit(project, id, { accept: true }, undefined, { ...process.env, XDG_STATE_HOME: path.join(directory, "state") })
    const server = await lessonServer(t, project)
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder tidy the accounts module"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)),
    } }, { name: "lessons-prompts", timeout: 100000 })

    assert.ok(server.main.length >= 2, `main sent ${server.main.length} requests`)
    const system = server.main.map((body) => body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n"))
    for (const line of ["- [L1] (main) Main lesson: ask the user before any git init.", "- [L2] (coder) Coder lesson: run the focused test file first.", "- [L3] (reviewer) Reviewer lesson: check listeners for focus guards."])
      assert.ok(system[0].includes(line), `main's system prompt lists ${line}`)
    assert.equal(system[0].includes("Late lesson"), false)
    assert.ok(system.every((text) => text === system[0]), "a lesson accepted mid-session leaves main's system prompt byte-identical")

    const [task] = await (await teamStore(project)).tasks()
    assert.deepEqual(task.snapshot.lessons, {
      coder: "Project lessons for coders (frozen when this task started):\n- Coder lesson: run the focused test file first.\n- Late lesson: commit before asking for review.",
      reviewer: "Project lessons for reviewers (frozen when this task started):\n- Reviewer lesson: check listeners for focus guards.",
    })
    assert.ok(server.coder.length >= 1, "the coder ran")
    const coderSystem = server.coder[0].messages.filter((message) => message.role === "system").map((message) => message.content).join("\n")
    const assignment = JSON.stringify(server.coder[0].messages.filter((message) => message.role === "user"))
    assert.ok(assignment.includes("Project lessons for coders (frozen when this task started):\\n- Coder lesson: run the focused test file first.\\n- Late lesson: commit before asking for review."), "the coder's assignment carries its lessons")
    assert.equal(assignment.includes("Reviewer lesson") || assignment.includes("Main lesson"), false, "a coder gets only its role's lessons")
    assert.equal(coderSystem.includes("lesson"), false, "lessons stay out of the coder's cached system prompt")
  }))
