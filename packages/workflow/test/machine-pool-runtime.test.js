import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { getPriority } from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { teamStore } from "../src/team-store.js"
import { freePort, runtimeReady, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { connectGateway } from "./fixtures/connect-media.js"
import { lowered } from "./fixtures/priority.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const inheritedNice = getPriority()
const step = (name) => `echo start-${name} >> pool.log; sleep 2; echo end-${name} >> pool.log; ps -o nice= -p $$`

// A llama.cpp-style server: the coordinator on slot 0 starts one task and waits for the coder on
// slot 2, which runs two heavy commands in one step, then finishes.
async function teamServer(t, video) {
  const coder = []
  const calls = []
  let finished
  const coderFinished = new Promise((resolve) => { finished = resolve })
  const call = (calls) => ({ tool_calls: calls.map(([name, args], index) => ({ index, id: `call_${name}_${index}_${coder.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) })
  const results = (body) => body.messages.filter((message) => message.role === "tool").map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
  const coderTurn = (body) => {
    coder.push(results(body))
    calls.push(...body.messages.flatMap((message) => message.tool_calls ?? []).map((item) => JSON.parse(item.function.arguments).command))
    if (coder.length === 1) return call([["bash", { command: step("A"), description: "First heavy step" }], ["bash", { command: step("B"), description: "Second heavy step" }]])
    finished()
    return { content: "Coder finished." }
  }
  const coordinator = []
  let coordinatorTurns = 0
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body.id_slot === 0) coordinator.push(results(body))
    if (body.id_slot === 0 && coordinatorTurns++ > 0) await Promise.race([coderFinished, setTimeout(90000, undefined, { ref: false })])
    const delta = body.id_slot === 2 ? coderTurn(body)
      : coordinatorTurns === 1 ? call([
        ...video ? [["workflow_video", { prompt: "stall until released", output: "media/test.mp4" }]] : [],
        ["workflow_task_start", { agent: "glm-coder", title: "Two heavy steps", prompt: "Run both steps.", paths: ["src/api/**"] }],
      ])
      : { content: "Coordinator finished." }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
  return { coder, coordinator, calls, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: with one machine slot a coder's two heavy commands run one at a time, the second shows it is waiting, both at lower priority", { skip: !executable, timeout: 240000 }, (t) => exercise(t))

test("installed runtime: Main dispatches a coder while its video renders and retains the task when generation fails", { skip: !executable, timeout: 240000 }, async (t) => {
  const video = await connectGateway({ roles: { video: ["clipper"] } })
  t.after(() => video.close())
  await exercise(t, video)
})

async function exercise(t, video) {
  return withRuntimeFixture({ name: "machine-pool", timeout: 240000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = (args) => execute("git", args, { cwd: project })
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Machine pool fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await git(["add", "src"])
    await git(["commit", "-qm", "fixture base"])
    const model = await teamServer(t, video)
    const registry = { ...teamRegistry(), machine: { heavySlots: 1, heavy: ["sleep*"] } }
    registry.providers.lan.baseURL = model.url
    if (video) registry.providers.connect = { kind: "nurel", baseURL: video.url, apiKeyEnv: "MEDIA_CONNECT_KEY", models: {} }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const port = await freePort()
    const stop = new AbortController()
    const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env: {
      ...privateEnvironment(), ...(video ? { MEDIA_CONNECT_KEY: video.key } : {}), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project, process.env, new Set(), {}, video ? ["video"] : [])),
    } }, { name: "serve", timeout: 200000, stop: stop.signal })
    const base = `http://127.0.0.1:${port}`
    const api = async (method, route, body) => {
      const response = await fetch(`${base}${route}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: t.signal })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${route} ${response.status}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : undefined
    }
    try {
      // The runtime's listener can take an early connection and never answer it: each probe is bounded.
      const failure = await runtimeReady(`${base}/session`, exited)
      if (failure) throw failure
      const main = await api("POST", "/session", {})
      const turn = api("POST", `/session/${main.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Have glm-coder run both steps" }] })
      turn.catch(() => undefined)
      // The coder's session, then its waiting bash call as the runtime stores it.
      const store = await teamStore(project)
      const seen = { titles: new Set(), waiters: 0 }
      const slots = path.join(directory, "config", "nurelcode", "machine", "heavy-slots", "slots.json")
      for (const deadline = Date.now() + 150000; model.coder.length < 2 && Date.now() < deadline; await setTimeout(100, undefined, { signal: t.signal })) {
        const [task] = await store.tasks()
        if (!task?.sessionID) continue
        const messages = await api("GET", `/session/${task.sessionID}/message?directory=${encodeURIComponent(task.worktree)}`).catch(() => [])
        for (const part of messages.flatMap((message) => message.parts)) if (part.type === "tool" && part.state?.title) seen.titles.add(part.state.title)
        const state = JSON.parse(await readFile(slots, "utf8").catch(() => "{}"))
        seen.waiters = Math.max(seen.waiters, (state.entries ?? []).filter((entry) => entry.state === "waiting").length)
      }
      if (video) {
        // The gateway cannot finish until the coder has returned both tool
        // results. Serial execution would wait here without starting a coder.
        for (const deadline = Date.now() + 10000; !video.jobs.get("video_1")?.reads && Date.now() < deadline; )
          await setTimeout(100, undefined, { signal: t.signal })
        const job = video.jobs.get("video_1")
        assert.equal(job?.status, "in_progress")
        assert.equal(model.coder[1]?.length, 2)
        assert.equal(model.coordinator.length, 1)
        job.prompt = "fail"
      }
      await turn
      if (video) {
        assert.equal(video.jobs.size, 1)
        assert.equal(video.jobs.get("video_1").status, "failed")
        assert.match(model.coordinator[1].join(" "), /the model could not make it/)
        assert.match(model.coordinator[1].join(" "), /task-[a-f0-9]{32}/)
      }
      const [task] = await store.tasks()
      assert.ok(seen.titles.has("waiting for a test slot (0 ahead)"), `the waiting call shows it: ${JSON.stringify([...seen.titles])}`)
      assert.equal(seen.waiters, 1, "the second command waited in the machine pool")
      const log = (await readFile(path.join(task.worktree, "pool.log"), "utf8")).trim().split("\n")
      assert.equal(log.length, 4)
      assert.equal(log[0].slice(6), log[1].slice(4), `one command finished before the other started: ${log}`)
      assert.equal(log[2].slice(6), log[3].slice(4), `one command finished before the other started: ${log}`)
      const expectedNice = String(lowered(10))
      assert.deepEqual(model.coder[1].map((result) => result.trim().split("\n").at(-1).trim()), [expectedNice, expectedNice], `both lowered inherited nice ${inheritedNice} by 10`)
      t.diagnostic(`inherited nice ${inheritedNice}; both heavy commands ran at nice ${expectedNice}`)
      const messages = await api("GET", `/session/${task.sessionID}/message?directory=${encodeURIComponent(task.worktree)}`)
      const calls = messages.flatMap((message) => message.parts).filter((part) => part.type === "tool" && part.tool === "bash")
      assert.deepEqual(calls.map((part) => [part.state.status, part.state.input.command]), [["completed", step("A")], ["completed", step("B")]], "each call records the command as written")
      assert.deepEqual(model.calls, [step("A"), step("B")], "the coder's next request reads back the commands as it wrote them")
      assert.deepEqual(JSON.parse(await readFile(slots, "utf8")).entries, [], "every slot was freed")
    } finally {
      stop.abort()
      await exited.catch(() => undefined)
    }
  })
}
