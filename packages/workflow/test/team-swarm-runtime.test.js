import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { readInbox } from "../src/team-mail.js"
import { teamStore } from "../src/team-store.js"
import { applyCriterionChange, loadGoal, recordEvidence, setGoalSwarm, setUserGoal, shownGoal } from "../src/goal.js"
import { controlRun, runReport } from "../src/relentless.js"
import { configureSlots } from "../src/slots.js"
import { freePort, runtimeReady, seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const execute = promisify(execFile)

// A single ordinary implementation call. Hold all three coder responses until
// they overlap, then check the two investigations actually reach Main.
test("installed runtime: Swarm runs two different investigations alongside one implementation owner", { skip: !executable, timeout: 150000 }, async (t) => {
  const arrivals = new Set()
  const release = Promise.withResolvers()
  const delivered = Promise.withResolvers()
  const main = []
  const server = createServer(async (request, response) => {
    if (request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2, 3, 4].map((id) => ({ id, is_processing: false }))))
    if (request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    if (body.id_slot === 0) main.push(body.messages.filter((message) => message.role === "tool").map((message) => message.content))
    if (body.id_slot >= 2) {
      arrivals.add(body.id_slot)
      if (arrivals.size === 3) release.resolve()
      await release.promise
    }
    if (body.id_slot === 0 && main.length === 2) await delivered.promise
    const delta = body.id_slot === 0 && main.length === 1
      ? { tool_calls: [{ index: 0, id: "call_build", type: "function", function: { name: "workflow_task_start",
        arguments: JSON.stringify({ agent: "glm-coder", title: "Build account", prompt: "Implement the account change", paths: ["src/api/**"], serves: "C1" }) } }] }
      : body.id_slot === 0 && main.length === 2
        ? { tool_calls: [{ index: 0, id: "call_reports", type: "function", function: { name: "workflow_inbox", arguments: "{}" } }] }
        : { content: `Slot ${body.id_slot}. Inspect src/api/account.js, compare the index to the expected value and verify zero before delivery.` }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { release.resolve(); server.close(); server.closeAllConnections() })
  try {
    await goalRuntime(t, "team-swarm", server, async ({ project, session, api }) => {
      await setGoalSwarm(project, true, shownGoal(await loadGoal(project)))
      const turn = api("POST", `/session/${session.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Have glm-coder build account lookup" }] })
      turn.catch(() => undefined)
      const store = await teamStore(project)
      const reports = async () => (await readInbox(store, await store.actor({ sessionID: session.id, directory: project }), { consume: false })).messages.filter((item) => item.body.includes("Swarm ·"))
      for (let i = 0; i < 300; i++) {
        if (main.length > 1 && !JSON.stringify(main[1]).includes("swarm")) break
        if (arrivals.size === 3 && (await reports()).length === 2) break
        await setTimeout(100)
      }
      assert.equal(arrivals.size, 3, JSON.stringify(main).slice(0, 1650))
      const tasks = await store.tasks()
      assert.equal(tasks.length, 3)
      const probes = tasks.filter((task) => task.snapshot.goal.swarm)
      assert.deepEqual(probes.map((task) => task.snapshot.goal.swarm.strategy).sort(), ["Alternative", "Counterexample"])
      for (const task of probes) {
        assert.equal(task.snapshot.work.kind, "plan")
        assert.ok((await store.records("plans").read(`${task.id}.json`))?.plan.includes("account.js"))
      }
      const messages = await reports()
      assert.equal(messages.length, 2)
      const owner = tasks.find((task) => !task.snapshot.goal.swarm)
      assert.ok(messages.every((item) => item.body.includes(owner.id) && !item.body.includes("continue_from")))
      delivered.resolve()
      await turn
      assert.match(JSON.stringify(main[2]), /Swarm · Alternative for G1\/C1/)
      assert.match(JSON.stringify(main[2]), /Swarm · Counterexample for G1\/C1/)
    })
  } finally {
    delivered.resolve()
    release.resolve()
  }
})

async function goalRuntime(t, name, server, check) {
  await withRuntimeFixture({ name, timeout: 135000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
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
    await setUserGoal(project, "Account lookup works at the boundary")
    await applyCriterionChange(project, { action: "add", payload: { text: "Verify zero" }, reason: "Coverage", by: "nurel" })
    let registry = teamRegistry()
    for (const index of [3, 4]) {
      registry.specialists[`coder-${index}`] = { kind: "agent", role: "coder", model: null, enabled: false, description: "coder", steps: 40 }
      registry = configureSlots(registry, `coder-${index}`, { slots: "5", "agent-slot": String(index) })
    }
    registry.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const port = await freePort()
    const stop = new AbortController()
    const exited = run(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(buildConfig(registry, filename, project, process.env, new Set(), {}, [])),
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
      const session = await api("POST", "/session", {})
      await check({ project, session, api })
    } finally {
      stop.abort()
      await exited.catch(() => undefined)
    }
  })
}

for (const limits of [{ turns: 2, tokens: 21 }, { minutes: 0, turns: 0, tokens: 0 }]) test(
  `installed runtime: detached Relentless ${limits.turns ? "with limits" : "without limits"} verifies in a separate read-only session without waking Main twice`,
  { skip: !executable, timeout: 150000 }, async (t) => {
  const reviews = []
  const server = createServer(async (request, response) => {
    if (request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2, 3, 4].map((id) => ({ id, is_processing: false }))))
    if (request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const audit = JSON.stringify(body.messages).includes("Independently audit")
    if (audit) reviews.push(body)
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: limits.tokens ? 90 : 0 } }
    const content = audit ? JSON.stringify({ verdict: "pass", checked: ["C1"], summary: "Checked zero in the acceptance evidence." }) : "Ready to verify."
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  await goalRuntime(t, "team-relentless", server, async ({ project, session, api }) => {
    await api("POST", `/session/${session.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Check the boundary evidence" }] })
    await controlRun(project, "on", { sessionID: session.id, overnight: true, ...limits })
    await recordEvidence(project, { criterion: "C1", kind: "check", command: "npm test", outcome: "pass", source: "observed", summary: "Boundary test passes for zero", by: "nurel" })
    for (let i = 0; i < 150; i++) {
      const run = (await loadGoal(project)).goal.relentless
      if (run.passed) break
      await setTimeout(500)
    }
    const report = await runReport(project)
    const children = await api("GET", `/session/${session.id}/children`)
    assert.equal(report.status, "verified", JSON.stringify({ lines: report.lines, children: children.map((item) => item.title), requests: reviews.length }))
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].id_slot, 1)
    assert.ok(reviews[0].tools.some((tool) => tool.function.name === "read"))
    assert.ok(!reviews[0].tools.some((tool) => ["bash", "edit", "write", "workflow_task_start"].includes(tool.function.name)))
    assert.equal(report.run.passed.agent, "code-review")
    assert.ok(children.some((item) => item.id === report.run.passed.sessionID))
    assert.equal(report.current.used, 1)
    assert.equal(report.current.tokens, limits.tokens ? 20 : 110)
    assert.equal(report.current.cacheRead, limits.tokens ? 90 : 0)
  })
})

test("installed runtime: Research goes from a question through two read-only reports to Main and independent audit", { skip: !executable, timeout: 150000 }, async (t) => {
  const requests = []
  const server = createServer(async (request, response) => {
    if (request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2, 3, 4].map((id) => ({ id, is_processing: false }))))
    if (request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const slot = body.id_slot
    const step = requests.filter((entry) => entry.id_slot === slot).length
    requests.push(body)
    const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${slot}_${step}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
    const inspect = () => call("read", { filePath: "src/api/account.js" })
    const finding = "src/api/account.js:1 exports account = 1. Zero is not exported. This says nothing about downstream callers."
    const delta = (() => {
      if (slot === 1) {
        if (step === 0) return inspect()
        if (step === 1) return call("read", { filePath: "." })
        return { content: JSON.stringify({ verdict: "pass", checked: ["C1"], summary: finding }) }
      }
      if (slot >= 2) {
        if (step === 0) return inspect()
        return { content: finding }
      }
      if (step === 0) return { content: "Ready to investigate." }
      if (step === 1) return call("workflow_inbox", {})
      if (step === 2) return inspect()
      const command = "test ! -e ui/image-model.js && test ! -e plugins/godot/index.js"
      if (step === 3) return call("write", { filePath: "scratch.js", content: "unexpected" })
      if (step === 4) return call("bash", { command: "node scratch.js", description: "Try a script" })
      if (step === 5) return call("bash", { command, description: "Check optional files are absent" })
      if (step === 6) return call("workflow_goal_record", { type: "evidence", criterion: "C1", kind: "check", command, outcome: "pass",
        files: ["src/api/account.js"], absent: ["ui/image-model.js", "plugins/godot/index.js"], summary: finding })
      return { content: finding }
    })()
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  await goalRuntime(t, "team-research", server, async ({ project, session, api }) => {
    await api("POST", `/session/${session.id}/message`, { agent: "nurel", parts: [{ type: "text", text: "Find out whether the account constant is zero" }] })
    await controlRun(project, "on", { sessionID: session.id, research: true, overnight: true, turns: 3 })
    const store = await teamStore(project)
    for (let i = 0; i < 240; i++) {
      if ((await loadGoal(project)).goal.relentless.passed) break
      await setTimeout(500)
    }
    const tasks = await store.tasks()
    const report = await runReport(project)
    const messages = (slot) => requests.filter((entry) => entry.id_slot === slot).map((entry) => JSON.stringify(entry.messages))
    assert.equal(report.status, "verified", JSON.stringify({ lines: report.lines, slots: requests.map((request) => request.id_slot), tasks: tasks.map((task) => [task.state, task.lastError]), last: messages(0).at(-1)?.slice(-1400) }))
    assert.deepEqual(tasks.map((task) => task.snapshot.goal.swarm.strategy).sort(), ["Challenge", "Evidence"])
    assert.deepEqual(report.investigations.map((item) => item.state), ["delivered", "delivered"])
    assert.equal(report.current.used, 2)
    assert.equal(report.current.tokens, (requests.length - 1) * 110)
    for (const slot of new Set(requests.map((item) => item.id_slot).filter((id) => id >= 2))) {
      const first = requests.find((request) => request.id_slot === slot)
      assert.match(messages(slot)[0], /read-only investigator/)
      assert.doesNotMatch(messages(slot)[0], /workflow_review_request|workflow_task_done/)
      assert.ok(first.tools.some((tool) => tool.function.name === "read"))
      assert.ok(!first.tools.some((tool) => ["bash", "write", "edit", "workflow_task_commit", "workflow_message", "workflow_review_request"].includes(tool.function.name)), JSON.stringify(first.tools.map((tool) => tool.function.name)))
      assert.match(messages(slot)[1], /export const account = 1/)
    }
    assert.match(messages(0)[2], /Research · Evidence/)
    assert.match(messages(0)[2], /Research · Challenge/)
    assert.match(messages(0)[4], /Research is read-only/)
    assert.match(messages(0)[5], /Only literal test ! -e/)
    assert.match(messages(1)[0], /Audit the research synthesis/)
    assert.match(messages(1)[0], /Zero is not exported/)
    assert.match(messages(1)[0], /test ! -e plugins\/godot\/index\.js/)
    assert.match(messages(1)[1], /export const account = 1/)
    assert.match(messages(1)[2], /<type>directory<\/type>/)
  })
})
