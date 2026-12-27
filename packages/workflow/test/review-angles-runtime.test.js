import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { setUserGoal } from "../src/goal.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const MODEL = JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [] }] })

// One llama.cpp-style server with three slots (coordinator 0, reviewer 1, coder 2), each role on a
// script: the coder writes a glTF model, commits it and asks for a review; the reviewer approves;
// main integrates the ready task. Every request each role sent is kept.
async function teamServer(t) {
  const requests = []
  const turns = { coordinator: 0 }
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const results = (body) => body.messages.filter((message) => message.role === "tool").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
  const coder = (body) => [call("write", { filePath: "assets/biplane.gltf", content: MODEL }), call("workflow_task_commit", { message: "feat: biplane model" }),
    call("workflow_review_request", { reviewer: "code-review" })][results(body).length] ?? { content: "coder finished." }
  const reviewer = (body) => results(body).length ? { content: "reviewer finished." }
    : call("workflow_review_verdict", { approved: true, findings: "The biplane glTF is there; no defects found." })
  const coordinator = (body) => {
    const turn = turns.coordinator++
    const done = results(body)
    if (!done.length) return call("workflow_task_start", { agent: "glm-coder", title: "Biplane model", prompt: "Add the biplane as assets/biplane.gltf, commit it and request a code-review.", paths: ["assets/**"] })
    const started = JSON.parse(done[0])
    const last = done.at(-1)
    if (/"state":"(merged|failed|rejected|timed-out|cancelled)"/.test(last) || turn > 400) return { content: `Task ${started.id} finished.` }
    if (/"state":"ready"/.test(last) && !done.some((result) => /"queued":/.test(result))) return call("workflow_task_integrate", { task_id: started.id })
    return call("workflow_task_status", { task_id: started.id })
  }
  const listener = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const role = ["coordinator", "reviewer", "coder"][body.id_slot]
    if (role === "coordinator" && turns.coordinator > 1) await setTimeout(200)
    const delta = { coordinator, reviewer, coder }[role](body)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => listener.close(resolve)))
  return { requests, url: `http://127.0.0.1:${listener.address().port}/v1` }
}

// Every text a request carries in its user and tool messages.
const texts = (body, role) => body.messages.filter((message) => message.role === role)
  .map((message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")).join("\n")
const count = (text, phrase) => text.split(phrase).length - 1

test("installed runtime: a 3D task's review input lists the review angles exactly once, its coder hears them once with its commit, and main once as it integrates", { skip: !executable, timeout: 240000 }, async (t) => {
  await withRuntimeFixture({ name: "review-angles", timeout: 220000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/.nurel", "project/assets"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Review angles fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "assets/README.md"), "# Assets\n")
    await git(["add", "assets"])
    await git(["commit", "-qm", "fixture base"])
    // Coordinator review-angle prompts run under an active explicit owner goal.
    await setUserGoal(project, "Add the biplane model")
    const model = await teamServer(t)
    const registry = teamRegistry()
    registry.providers.lan.baseURL = model.url
    registry.team = { ...registry.team, test: "test -f assets/biplane.gltf" }
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have glm-coder add the biplane model and get it reviewed"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"),
      XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project)),
    } }, { name: "review-angles", timeout: 200000 })
    const logs = await Promise.all((await readdir(path.join(directory, "data/opencode/log")).catch(() => [])).map((name) => readFile(path.join(directory, "data/opencode/log", name), "utf8")))
    assert.doesNotMatch(logs.join("\n"), /failed to load plugin|plugin config hook failed/)
    assert.match(stdout, /finished\./)
    const [task] = await (await teamStore(project)).tasks()
    assert.equal(task.state, "merged", JSON.stringify(task.lastError ?? task.state))

    const reviewer = model.requests.filter((body) => body.id_slot === 1)
    assert.ok(reviewer.length >= 1, "the reviewer ran")
    const input = texts(reviewer[0], "user")
    assert.equal(count(input, "Review angles for this change (3D work)"), 1, input)
    assert.equal(count(input, "- Silhouette: reads right from the front, side, top and three-quarter views"), 1)
    assert.match(input, /- In-engine: placement, scale against the scene, lighting and motion in a workflow_review_view scene-only shot of the candidate, with the HUD hidden and the subject framed/)
    assert.equal(count(input, "Review angles"), 1, "nothing else in the review input repeats them")

    const coder = model.requests.filter((body) => body.id_slot === 2)
    const heard = texts(coder.at(-1), "tool")
    assert.equal(count(heard, "[Review angles] Before submitting, check these angles"), 1, "the commit result carries the coder's note once")
    assert.equal(count(texts(coder.at(-1), "user"), "Review angles"), 0, "never as a user message")

    const main = model.requests.filter((body) => body.id_slot === 0)
    const told = texts(main.at(-1), "tool")
    assert.equal(count(told, "[Review angles] 3D work merging: \"Biplane model\""), 1, "the integrate result carries main's note once")
    assert.equal(count(told, "Review angles"), 1, "main heard one note")
    assert.equal(count(texts(main.at(-1), "user"), "Review angles"), 0, "never as a user message")
  })
})
