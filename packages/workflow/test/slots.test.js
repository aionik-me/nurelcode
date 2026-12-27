import { test } from "node:test"
import assert from "node:assert/strict"
import { access, chmod, mkdir, readFile, readdir, realpath, mkdtemp, rm, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { once } from "node:events"
import { configureSlots, configureSlotCount } from "../src/slots.js"
import { updateAgent } from "../src/agents.js"
import { selectableModels, setAgentEnabled, setAgentModel } from "../src/agent-admin.js"
import { buildConfig } from "../src/config.js"
import { modelOptions, outputPolicy, resolveModel, validateRegistry, slotConflicts, saveRegistry, loadRegistry } from "../src/registry.js"
import { doctor, probeModel, waitForLoading } from "../src/endpoints.js"
import { detectContext } from "../src/context.js"
import { agentResult, backgroundTools } from "../src/background.js"
import { openedBy } from "../src/processes.js"
import { readTeamLog } from "../src/team-log.js"
import { teamStore } from "../src/team-store.js"
import { STEP_LIMIT_NOTICE } from "../src/step-limit.js"
import { workflowRoster, workflowStatus } from "../src/status.js"
import { benchmarkAgent } from "../src/benchmark.js"
import { removeLast } from "./fixtures/remove-last.js"
import { HOST, processMark } from "../src/lock.js"
import { randomUUID } from "node:crypto"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

function registry() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 524288, contextMode: "manual", serverOutput: -1 })
  data.providers.ollama.models.review = { id: "local-qwen", tools: true }
  data.specialists["code-review"].model = "ollama/review"
  return data
}

test("slot setup shares weights and preserves per-slot limits, policies, prompts and the old endpoint", () => {
  const original = registry()
  const data = configureSlots(original, "code-review")
  assert.equal(original.providers.lan.models.glm.slot, undefined)
  assert.equal(original.specialists["code-review"].model, "ollama/review")
  assert.deepEqual(data.providers.ollama, original.providers.ollama)
  assert.equal(data.specialists["code-review"].background, true)
  assert.equal(data.specialists["code-review"].enabled, true)
  assert.equal(data.specialists["code-review"].prompt, original.specialists["code-review"].prompt)
  assert.equal(data.defaultAgent, "nurel")
  assert.equal(data.compaction.prune, false)
  const config = buildConfig(data, "/tmp/registry.json", "/tmp")
  const main = config.provider.lan.models.glm
  const review = config.provider.lan.models["code-review-slot-1"]
  assert.equal(review.id, main.id)
  assert.equal(review.limit.context, 524288)
  assert.equal(main.limit.context, 524288)
  assert.deepEqual(main.options, { id_slot: 0, cache_prompt: true })
  assert.deepEqual(review.options, { id_slot: 1, cache_prompt: true })
  assert.equal(config.agent["code-review"].permission["*"], "deny")
  assert.equal(config.agent["code-review"].permission.read, "allow")
  assert.equal(config.agent.title.disable, true)
  assert.equal(config.agent.summary.disable, true)
  assert.match(config.agent.nurel.prompt, /workflow_agent_start/)
  assert.ok(config.plugin.some(([url]) => url.endsWith("background-plugin.js")))
  assert.deepEqual(configureSlots(data, "code-review"), data)
  data.specialists["code-review"].enabled = false
  assert.ok(!buildConfig(data, "/tmp/r.json", "/tmp").plugin.some(([url]) => url.endsWith("background-plugin.js")))
})

test("invalid slot layouts and unsupported providers fail without mutating the registry", () => {
  const data = registry()
  for (const options of [{ slots: "1" }, { "agent-slot": "0" }, { "agent-slot": "2" }, { "main-slot": "-1" }, { slots: "2.5" }])
    assert.throws(() => configureSlots(data, "code-review", options), /slot/i)
  assert.throws(() => configureSlots(data, "image-to-text"), /native agent/)
  assert.throws(() => configureSlots({ ...data, main: "ollama/review" }, "code-review"), /llama.cpp/)
  assert.equal(data.providers.lan.parallelSlots, undefined)
  const pinned = configureSlots(data, "code-review")
  pinned.providers.lan.models.glm.slot = 2
  assert.throws(() => validateRegistry(pinned), /Invalid slot/)
})

test("three slots preserve both background roles, discover each allocation and report both in the UI", async () => {
  const source = registry()
  source.providers.lan.models.glm.contextMode = "auto"
  source.specialists["project-check"] = { kind: "agent", enabled: true, model: source.main, description: "Check project progress" }
  const data = configureSlots(configureSlots(source, "code-review", { slots: "3" }), "project-check", { slots: "3", "agent-slot": "2" })
  const config = buildConfig(data, "/tmp/registry.json", "/tmp/project")
  assert.deepEqual(Object.values(config.provider.lan.models).map((model) => model.options.id_slot), [0, 1, 2])
  assert.equal(config.agent["project-check"].permission.todowrite, undefined)
  assert.equal(config.agent["project-check"].permission["*"], "deny")
  assert.equal(config.agent["project-check"].steps, 32)
  assert.match(config.agent.nurel.prompt, /start both before waiting/)
  assert.match(config.agent.nurel.prompt, /Only you update the parent task list/)
  const background = config.plugin.find(([url]) => url.endsWith("background-plugin.js"))[1]
  assert.equal(background.agents["project-check"].includeTasks, true)
  assert.equal(background.agents["code-review"].includeTasks, undefined)
  const allocations = [262144, 131072, 65536].map((n_ctx, id) => ({ id, n_ctx }))
  const transport = async (url, options) => {
    assert.equal(options.body, undefined)
    return Response.json(url.includes("/models") ? { data: [{ id: "/weights/glm.gguf" }] }
      : url.includes("/slots") ? allocations : { default_generation_settings: { params: { n_predict: -1 } } })
  }
  assert.deepEqual((await doctor(data, false, {}, transport)).map((item) => [item.ok, item.slot, item.slots]), [[true, 0, 3], [true, 1, 3], [true, 2, 3]])
  for (const reference of [data.main, data.specialists["code-review"].model, data.specialists["project-check"].model]) {
    const selected = resolveModel(data, reference)
    const detected = await detectContext(selected, {}, transport)
    assert.equal(detected.context, allocations[selected.model.slot].n_ctx)
  }
  assert.deepEqual(workflowRoster(data).specialists.filter((item) => item.enabled).map((item) => [item.id, item.slot]), [["code-review", 1], ["project-check", 2]])
})

test("two background slots run together, project checks receive fresh bounded todos and result ownership stays separate", async () => {
  const review = Promise.withResolvers()
  const check = Promise.withResolvers()
  const requests = []
  const todos = { current: [{ content: "Verify authorization", status: "completed", priority: "high" }] }
  const client = { session: {
    async todo(request) { requests.push(["todo", request]); return { data: todos.current } },
    async create(request) { const id = request.body.title.startsWith("project-check") ? "check" : "review"; return { data: { id } } },
    async prompt(request) { requests.push(["prompt", request]); return request.body.agent === "project-check" ? check.promise : review.promise },
    async abort() { return {} },
  } }
  const context = { agent: "nurel", sessionID: "parent", directory: "/project", abort: new AbortController().signal, metadata() {} }
  const background = backgroundTools({ client, directory: "/project" }, { agents: {
    "code-review": { model: "lan/review", destination: "http://lan/v1", slot: 1, timeoutMs: 10000 },
    "project-check": { model: "lan/check", destination: "http://lan/v1", slot: 2, timeoutMs: 10000, includeTasks: true },
    duplicate: { model: "lan/review", destination: "http://lan/v1", slot: 1, timeoutMs: 10000 },
  } })
  const tools = background.tools
  const started = await Promise.all(["code-review", "project-check"].map((agent) => tools.workflow_agent_start.execute({ agent, prompt: "Check auth.js against the acceptance criteria" }, context).then(JSON.parse)))
  assert.deepEqual(started.map((job) => [job.status, job.slot]), [["running", 1], ["running", 2]])
  await assert.rejects(tools.workflow_agent_start.execute({ agent: "duplicate", prompt: "Duplicate review" }, context), /already uses/)
  assert.deepEqual(requests.find(([method]) => method === "todo")[1].path, { id: "parent" })
  assert.equal(requests.find(([method, request]) => method === "prompt" && request.body.agent === "code-review")[1].body.parts[0].text, "Check auth.js against the acceptance criteria")
  const snapshot = requests.find(([method, request]) => method === "prompt" && request.body.agent === "project-check")[1].body.parts[0].text
  assert.match(snapshot, /declared statuses, not verification evidence/)
  assert.match(snapshot, /Verify authorization/)
  review.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Authorization bug" }] } })
  check.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Task is not verified" }] } })
  const results = await Promise.all(started.map((job) => tools.workflow_agent_result.execute({ task_id: job.task_id }, context).then(agentResult)))
  assert.deepEqual(results.map((job) => job.findings), ["Authorization bug", "Task is not verified"])
  todos.current = Array.from({ length: 100 }, () => ({ content: "Updated acceptance criterion ".repeat(100), status: "pending", priority: "high" }))
  await tools.workflow_agent_start.execute({ agent: "project-check", prompt: "New milestone" }, context)
  const updated = requests.at(-1)[1].body.parts[0].text
  assert.match(updated, /Updated acceptance criterion/)
  assert.match(updated, /"truncated":true/)
  assert.match(updated, /"total":100/)
  assert.ok(updated.length < 16000)
  await tools.workflow_agent_result.execute({ task_id: "check" }, context)
  client.session.todo = async () => { throw new Error("API unavailable") }
  await tools.workflow_agent_start.execute({ agent: "project-check", prompt: "Another milestone" }, context)
  assert.match(requests.at(-1)[1].body.parts[0].text, /Task snapshot unavailable/)
  await tools.workflow_agent_result.execute({ task_id: "check" }, context)
})

test("doctor checks real slot IDs/capacity before inference and sends routing/cache parameters on the wire", async () => {
  const data = configureSlots(registry(), "code-review")
  const calls = []
  const transport = async (url, options) => {
    calls.push({ url, body: options.body && JSON.parse(options.body) })
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "/weights/glm.gguf" }] })
    if (url.endsWith("/slots")) return Response.json([{ id: 0, n_ctx: 524288 }, { id: 1, n_ctx: 524288 }])
    const marker = JSON.stringify(calls.at(-1).body.messages).match(/nurel-[a-f0-9-]+/)[0]
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: marker }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  const checked = await doctor(data, false, {}, transport)
  assert.deepEqual(checked.map((item) => [item.ok, item.slot, item.slots]), [[true, 0, 2], [true, 1, 2]])
  assert.equal(calls.filter((item) => item.url.endsWith("/slots")).length, 1)
  assert.equal(calls.filter((item) => item.body).length, 0)
  const model = resolveModel(data, data.specialists["code-review"].model)
  await probeModel(model.provider, { ...model.model, tools: false }, {}, transport)
  assert.equal(calls.at(-1).body.id_slot, 1)
  assert.equal(calls.at(-1).body.cache_prompt, true)
  assert.equal(calls.at(-1).body.model, "/weights/glm.gguf")
  const wrongLayout = async (url) => url.endsWith("/models") ? Response.json({ data: [{ id: "/weights/glm.gguf" }] }) : Response.json([{ id: 0, n_ctx: 262144 }])
  const failed = await doctor(data, false, {}, wrongLayout)
  assert.ok(failed.every((item) => !item.ok && /advertises 1 llama\.cpp slots and 2 are configured/.test(item.error)))
  const tooSmall = async (url) => url.endsWith("/models") ? Response.json({ data: [{ id: "/weights/glm.gguf" }] }) : Response.json([{ id: 0, n_ctx: 524288 }, { id: 1, n_ctx: 262144 }])
  // A slot allocating less than the configured context is used at its real size, not refused.
  const capacity = await doctor(data, false, {}, tooSmall)
  assert.deepEqual(capacity.map((item) => item.ok), [true, true])
  assert.equal(capacity[0].warning, undefined)
  assert.match(capacity[1].warning, /Slot 1 allocates 262144 tokens and 524288 are configured; the smaller one is used. nurelcode context --save records it./)
})

test("automatic context discovery uses the assigned slot's allocation instead of another slot", async () => {
  const data = configureSlots(registry(), "code-review")
  const model = resolveModel(data, data.specialists["code-review"].model)
  const transport = async (url) => url.includes("/slots") ? Response.json([{ id: 0, n_ctx: 262144 }, { id: 1, n_ctx: 524288 }]) : Response.json({ default_generation_settings: { params: { n_predict: -1 } } })
  const detected = await detectContext(model, {}, transport)
  assert.equal(detected.context, 524288)
  assert.equal(detected.slot, 1)
  assert.equal(detected.slots, 2)
  assert.equal(detected.output, "unlimited")
  await assert.rejects(detectContext(model, {}, async () => Response.json([{ id: 0, n_ctx: 524288 }])), /pinned slot 1/)
})

test("a server set up as llama.cpp that answers neither /slots nor /props is named as not llama.cpp, with the fix", async () => {
  const data = configureSlots(registry(), "code-review")
  const model = resolveModel(data, data.specialists["code-review"].model)
  const sglang = async () => new Response("Not Found", { status: 404 })
  await assert.rejects(detectContext(model, {}, sglang), /answers neither \/slots nor \/props, so it is not a llama.cpp server .*remove contextSource, parallelSlots and slot/)
  const unpinned = { ...model, model: { ...model.model, slot: undefined } }
  await assert.rejects(detectContext(unpinned, {}, sglang), /not a llama.cpp server/)
})

test("benchmark refuses a changed slot layout before launching a runtime or evicting main caches", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-slot-benchmark-"))
  removeLast(t, directory)
  const data = configureSlots(registry(), "code-review")
  const transport = async (url, options) => {
    assert.equal(options.body, undefined)
    return url.endsWith("/models") ? Response.json({ data: [{ id: "/weights/glm.gguf" }] }) : Response.json([{ id: 0, n_ctx: 524288 }])
  }
  const report = await benchmarkAgent(data, path.join(directory, "registry.json"), "code-review", { opencode: "/must-not-be-started" }, transport)
  assert.match(report.error, /advertises 1 llama\.cpp slots and 2 are configured/)
  assert.equal(report.slot, 1)
  assert.deepEqual(report.results, [])
})

function childSessions(options = {}) {
  const completion = Promise.withResolvers()
  const requests = []
  const sequence = { id: 0 }
  const client = { session: {
    async create(request) { requests.push(["create", request]); return options.creation ? options.creation.promise : { data: { id: `child-${++sequence.id}` } } },
    async prompt(request) { requests.push(["prompt", request]); return options.replies?.shift() ?? completion.promise },
    async abort(request) {
      requests.push(["abort", request])
      if (options.abortFails) throw new Error("socket closed")
      // A real abort resolves the pending prompt with the aborted message.
      if (options.abortResolves) completion.resolve({ data: { info: { error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] } })
      return {}
    },
  } }
  const metadata = []
  const context = { sessionID: "parent-1", agent: "nurel", directory: "/work", abort: new AbortController().signal, metadata: (value) => metadata.push(value) }
  const background = backgroundTools({ client, directory: "/work" }, { agents: { "code-review": { model: "lan/review", destination: "http://lan:8080/v1", slot: 1, timeoutMs: options.timeoutMs ?? 10000 } }, ...(options.workspace ? { workspace: options.workspace } : {}) })
  return { completion, requests, context, metadata, tools: background.tools, background, client }
}

test("background native child returns before inference finishes, allows parent work, joins final findings and tracks UI activity", async () => {
  const fixture = childSessions()
  const started = JSON.parse(await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review auth.js; do not edit." }, fixture.context))
  assert.equal(started.task_id, "child-1")
  assert.equal(started.slot, 1)
  assert.equal(started.status, "running")
  assert.equal(fixture.background.metadata("child-1", "parent-1").sessionId, "child-1")
  assert.throws(() => fixture.background.metadata("child-1", "other-parent"), /Unknown background task/)
  assert.deepEqual(fixture.requests[0][1].body, { parentID: "parent-1", title: "code-review: background review" })
  assert.deepEqual(fixture.requests[1][1].body.model, { providerID: "lan", modelID: "review" })
  assert.equal(fixture.requests[1][1].body.agent, "code-review")
  assert.equal(fixture.requests[1][1].body.parts[0].text, "Review auth.js; do not edit.")
  // This call completes while the child's prompt promise is still unresolved.
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1", wait: false }, fixture.context)).status, "running")
  const roster = workflowRoster(configureSlots(registry(), "code-review"))
  const state = workflowStatus(roster, { sessionStatus: "busy", childStatuses: { "child-1": "busy" }, parts: [{ type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent: "code-review" }, metadata: fixture.metadata[0].metadata } }] })
  assert.equal(state.main.slot, 0)
  assert.equal(state.main.status, "running")
  assert.equal(state.specialists[0].slot, 1)
  assert.equal(state.specialists[0].status, "running")
  const joined = fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context)
  fixture.completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "auth.js:2 SQL injection" }] } })
  assert.equal(agentResult(await joined).findings, "auth.js:2 SQL injection")
})

test("background admission prevents simultaneous duplicate starts and enforces coordinator/parent ownership", async () => {
  const creation = Promise.withResolvers()
  const fixture = childSessions({ creation })
  const first = fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review files" }, fixture.context)
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Duplicate" }, fixture.context), /already uses/)
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, { ...fixture.context, agent: "code-review" }), /Only the nurel/)
  creation.resolve({ data: { id: "child-1" } })
  await first
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, { ...fixture.context, sessionID: "other-parent" }), /Unknown background task/)
  assert.equal(JSON.parse(await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, fixture.context)).status, "cancelled")
  assert.equal(fixture.requests.at(-1)[0], "abort")
  fixture.completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "late result" }] } })
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context)).status, "cancelled")
})

test("collecting a result frees admission for the next review without requiring the old UI callback to finish", async () => {
  const fixture = childSessions()
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "First review" }, fixture.context)
  fixture.completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Complete findings" }] } })
  const result = await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context)
  const next = JSON.parse(await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Next review" }, fixture.context))
  assert.equal(next.task_id, "child-2")
  assert.equal(agentResult(result).findings, "Complete findings")
  assert.equal(fixture.background.metadata("child-1", "parent-1"), undefined)
})

test("a child that stops without a final answer is asked once, in the same session, to write up its findings", async () => {
  for (const first of [
    { data: { info: { finish: "length" }, parts: [{ type: "reasoning", text: "Still exploring" }] } },
    { data: { info: { finish: "stop" }, parts: [] } },
    { data: { info: { finish: "tool-calls" }, parts: [{ type: "text", text: "Let me read one more file." }] } },
    // A completed Native reply can omit finish and still need its one write-up.
    { data: { info: { role: "assistant", time: { completed: 1 } }, parts: [{ type: "reasoning", text: "Collected review notes." }] } },
    // A compaction summary is a handoff, not the reviewer's verdict.
    { data: { info: { finish: "stop", summary: true }, parts: [{ type: "text", text: "Summary: still reviewing auth.js." }] } },
  ]) {
    const fixture = childSessions({ replies: [Promise.resolve(first), Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Verdict: auth.js:2 SQL injection." }] } })] })
    await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
    const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context))
    assert.equal(result.status, "done")
    assert.equal(result.findings, "Verdict: auth.js:2 SQL injection.")
    const prompts = fixture.requests.filter(([method]) => method === "prompt").map(([, request]) => request)
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].path.id, "child-1", "the same child keeps its gathered evidence and warm cache")
    assert.deepEqual([prompts[1].body.agent, prompts[1].body.model], [prompts[0].body.agent, prompts[0].body.model])
    assert.deepEqual(prompts[1].body.tools, { "*": false })
    assert.equal(prompts[0].body.tools, undefined)
    assert.match(prompts[1].body.parts[0].text, /Do not explore further or call tools\. Using only the evidence already gathered/)
  }
})

test("a completed reply that omits finish but holds an answer is the answer, first time or in the write-up", async () => {
  const complete = (text) => ({ data: { info: { role: "assistant", time: { completed: 1 } }, parts: [{ type: "text", text }] } })
  const direct = childSessions({ replies: [Promise.resolve(complete("Verdict: no issues found."))] })
  await direct.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, direct.context)
  const first = agentResult(await direct.tools.workflow_agent_result.execute({ task_id: "child-1" }, direct.context))
  assert.deepEqual([first.status, first.findings], ["done", "Verdict: no issues found."])
  assert.equal(direct.requests.filter(([method]) => method === "prompt").length, 1, "no write-up asked for, and the first findings kept")
  const written = childSessions({ replies: [Promise.resolve({ data: { info: { finish: "length" }, parts: [] } }), Promise.resolve(complete("Verdict: auth.js:2 SQL injection."))] })
  await written.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, written.context)
  const second = agentResult(await written.tools.workflow_agent_result.execute({ task_id: "child-1" }, written.context))
  assert.deepEqual([second.status, second.findings], ["done", "Verdict: auth.js:2 SQL injection."], "not stopped twice")
})

test("a write-up cut off at the output limit is returned marked as truncated", async () => {
  const fixture = childSessions({ replies: [
    Promise.resolve({ data: { info: { finish: "length" }, parts: [] } }),
    Promise.resolve({ data: { info: { finish: "length" }, parts: [{ type: "text", text: "Verdict: two bugs. 1. auth.js:2" }] } }),
  ] })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context))
  assert.equal(result.status, "done")
  assert.equal(result.findings, "Verdict: two bugs. 1. auth.js:2\n\n[Truncated: code-review reached its output limit; these findings may be incomplete.]")
})

test("a second stop without an answer, provider errors and cancellations surface failures without another prompt", async () => {
  const cases = [
    [[{ data: { info: { finish: "length" }, parts: [] } }, { data: { info: { finish: "length" }, parts: [] } }], 2, /code-review stopped twice without a final answer.*child session child-1/],
    // Narration before another tool call is not findings, even when it has text.
    [[{ data: { info: { finish: "length" }, parts: [] } }, { data: { info: { finish: "tool-calls" }, parts: [{ type: "text", text: "Let me inspect one more file." }] } }], 2, /code-review stopped twice without a final answer/],
    [[{ data: { info: { error: { name: "APIError", data: { message: "Server error" } } }, parts: [] } }], 1, /Server error/],
    [[{ data: { info: { error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] } }], 1, /Aborted/],
    [[{ error: { message: "Bad request" } }], 1, /Could not confirm the background agent's reply/],
  ]
  for (const [replies, count, expected] of cases) {
    const fixture = childSessions({ replies: replies.map((reply) => Promise.resolve(reply)) })
    await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
    await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context), expected)
    assert.equal(fixture.requests.filter(([method]) => method === "prompt").length, count)
  }
})

test("a cancelled child is not asked to write up its findings", async () => {
  const fixture = childSessions()
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, fixture.context)
  fixture.completion.resolve({ data: { info: { finish: "length" }, parts: [] } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fixture.requests.filter(([method]) => method === "prompt").length, 1)
})

test("background timeout releases a waiting collector even if the SDK request never resolves", async () => {
  const fixture = childSessions({ timeoutMs: 5 })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  const result = assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context), /timed out/)
  await setTimeout(15)
  await result
  assert.equal(fixture.requests.at(-1)[0], "abort")
})

test("slot setup rejects collisions, clobbered aliases and background work on the main slot, and drops stale aliases", async (t) => {
  const data = configureSlots(registry(), "code-review", { slots: "3" })
  data.specialists["project-check"] = { kind: "agent", enabled: true, model: data.main, description: "Check project progress" }
  assert.throws(() => configureSlots(data, "project-check", { slots: "3", "agent-slot": "1" }), /Slot 1 is already assigned to code-review/)
  const onMain = structuredClone(data)
  onMain.specialists["code-review"].model = data.main
  assert.match(slotConflicts(onMain)[0], /would share main slot 0/)
  const unpinned = structuredClone(data)
  unpinned.providers.lan.models.extra = { id: "/weights/glm.gguf", tools: true }
  unpinned.specialists["code-review"].model = "lan/extra"
  assert.match(slotConflicts(unpinned)[0], /would share main slot 0/)
  const shared = structuredClone(data)
  shared.specialists["project-check"] = { ...shared.specialists["code-review"] }
  assert.match(slotConflicts(shared)[0], /both use slot 1/)
  // A conflicting layout cannot be saved, but an existing one still loads so commands can repair it.
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-slot-conflict-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await assert.rejects(saveRegistry(filename, onMain), /would share main slot 0/)
  await writeFile(filename, JSON.stringify(onMain))
  const loaded = await loadRegistry(filename, path.dirname(filename))
  const repaired = configureSlots(loaded, "code-review", { slots: "3" })
  assert.deepEqual(slotConflicts(repaired), [])
  await saveRegistry(filename, repaired)
  const clobber = registry()
  clobber.providers.lan.models["code-review-slot-1"] = { id: "/weights/other.gguf", tools: true }
  assert.throws(() => configureSlots(clobber, "code-review"), /already exists/)
  assert.equal(clobber.providers.lan.models["code-review-slot-1"].id, "/weights/other.gguf")
  const moved = configureSlots(data, "code-review", { slots: "3", "agent-slot": "2" })
  assert.equal(moved.specialists["code-review"].model, "lan/code-review-slot-2")
  assert.equal(moved.providers.lan.models["code-review-slot-1"], undefined)
  assert.equal(moved.providers.lan.models["code-review-slot-2"].slot, 2)
  // Foreground specialists may still share the main alias; only background roles are constrained.
  assert.deepEqual(slotConflicts(data), [])
})

test("re-slotting an agent keeps its old slot alias while a council member uses it", () => {
  const data = configureSlots(registry(), "code-review", { slots: "3" })
  data.specialists["code-review"].enabled = false
  data.council = { members: { glimmer: { enabled: true, description: "Second opinion on a free slot", model: "lan/code-review-slot-1" } } }
  const moved = configureSlots(validateRegistry(data), "code-review", { slots: "3", "agent-slot": "2" })
  assert.equal(moved.specialists["code-review"].model, "lan/code-review-slot-2")
  assert.equal(moved.providers.lan.models["code-review-slot-1"].slot, 1, "the member's alias stays")
  assert.equal(moved.council.members.glimmer.model, "lan/code-review-slot-1")
})

test("doctor --probe tests main weights through a free slot so the coordinator's cache survives", async () => {
  const data = configureSlots(registry(), "code-review", { slots: "3" })
  const bodies = []
  const transport = async (url, options) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "/weights/glm.gguf" }] })
    if (url.endsWith("/slots")) return Response.json([0, 1, 2].map((id) => ({ id, n_ctx: 524288 })))
    const body = JSON.parse(options.body)
    bodies.push(body)
    const marker = JSON.stringify(body.messages).match(/nurel-[a-f0-9-]+/)[0]
    const delta = body.tools && !body.messages.some((message) => message.role === "tool")
      ? { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "workflow_echo", arguments: JSON.stringify({ value: marker }) } }] }
      : { content: marker }
    return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  const results = await doctor(data, true, {}, transport)
  assert.ok(results.every((item) => item.ok), JSON.stringify(results))
  assert.equal(bodies.filter((body) => body.id_slot === 0).length, 0)
  assert.deepEqual([...new Set(bodies.map((body) => body.id_slot))], [2, 1])
  assert.ok(bodies.every((body) => body.cache_prompt === true))
})

test("a running background agent refuses a same-slot foreground task, and an interrupted collector stops waiting", async () => {
  const fixture = childSessions()
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review auth.js" }, fixture.context)
  await assert.rejects(fixture.background.before({ tool: "task" }, { args: { subagent_type: "code-review" } }), /already running in the background \(task_id: child-1\)/)
  await fixture.background.before({ tool: "task" }, { args: { subagent_type: "explore" } })
  await fixture.background.before({ tool: "read" }, { args: { filePath: "/work/a.js" } })
  const interrupt = new AbortController()
  const waiting = fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, { ...fixture.context, abort: interrupt.signal })
  interrupt.abort()
  await assert.rejects(waiting, /interrupted; the background agent is still running/)
  fixture.completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "auth.js:2 SQL injection" }] } })
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context)).findings, "auth.js:2 SQL injection")
  await fixture.background.before({ tool: "task" }, { args: { subagent_type: "code-review" } })
})

test("a failed cancellation keeps the job running and its slot admission held", async () => {
  const fixture = childSessions({ abortFails: true })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  await assert.rejects(fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, fixture.context), /may still be running/)
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1", wait: false }, fixture.context)).status, "running")
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Again" }, fixture.context), /already uses/)
})

test("launch waits while a llama.cpp server loads its model and stops waiting for other failures", async () => {
  const data = configureSlots(registry(), "code-review")
  const statuses = [503, 503, 200]
  const reports = []
  const loading = async (url) => {
    assert.equal(url, "http://192.168.231.21:8080/health")
    const status = statuses.shift()
    return Response.json(status === 503 ? { error: { message: "Loading model", code: 503 } } : { status: "ok" }, { status })
  }
  assert.equal(await waitForLoading(data, (message, first) => reports.push([message, first]), { transport: loading, intervalMs: 1 }), true)
  assert.equal(reports.length, 2)
  assert.match(reports[0][0], /^Waiting for 192\.168\.231\.21:8080 to finish loading its model \(\d+s\)\. Press Ctrl-C to cancel\.$/)
  assert.deepEqual(reports.map(([, first]) => first), [true, false])
  const refused = async () => { throw new TypeError("fetch failed") }
  assert.equal(await waitForLoading(data, () => assert.fail("no wait"), { transport: refused }), false)
  const stuck = async () => Response.json({ error: { message: "Loading model" } }, { status: 503 })
  assert.equal(await waitForLoading(data, () => {}, { transport: stuck, intervalMs: 1, limitMs: 20 }), true)
  const ollama = structuredClone(example)
  ollama.providers.ollama.models.chat = { id: "qwen", tools: true }
  ollama.main = "ollama/chat"
  assert.equal(await waitForLoading(ollama, () => assert.fail("no wait"), { transport: stuck }), false)
})

// A restarted harness has no job handle, but OpenCode keeps each child session and its messages.
function storedChildren(children, statuses = {}, overrides = {}) {
  const requests = []
  const client = { session: {
    async get(request) { requests.push(["get", request]); const child = children[request.path.id]; return child ? { data: { id: request.path.id, parentID: child.parent } } : { error: { name: "NotFoundError" }, response: { status: 404 } } },
    async status(request) { requests.push(["status", request]); return overrides.status ? overrides.status() : { data: statuses } },
    async messages(request) { requests.push(["messages", request]); return overrides.messages ? overrides.messages() : { data: children[request.path.id].messages } },
    async abort(request) { requests.push(["abort", request]); return overrides.abort ? overrides.abort() : { data: true } },
    async prompt() { throw new Error("a recovered task must never be re-run") },
  } }
  const context = { sessionID: "parent-1", agent: "nurel", directory: "/work", abort: new AbortController().signal, metadata: () => {} }
  const background = backgroundTools({ client, directory: "/work" }, { agents: { "code-review": { model: "lan/review", destination: "http://lan:8080/v1", slot: 1, timeoutMs: 10000 } }, ...(overrides.workspace ? { workspace: overrides.workspace } : {}) })
  return { tools: background.tools, context, requests }
}

test("after a restart, a finished background child's stored findings are collected without re-running it", async () => {
  const answered = [{ info: { role: "user" }, parts: [{ type: "text", text: "Review auth.js" }] },
    { info: { role: "assistant", agent: "code-review", finish: "stop" }, parts: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "auth.js:1 SQL injection" }] }]
  const fixture = storedChildren({ "child-9": { parent: "parent-1", messages: answered }, "child-x": { parent: "other-parent", messages: answered } })
  const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context))
  assert.deepEqual(result, { task_id: "child-9", agent: "code-review", status: "done", findings: "auth.js:1 SQL injection", recovered: true })
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-x" }, fixture.context), /Unknown background task/)
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "missing" }, fixture.context), /Unknown background task/)
})

test("after a restart, an unfinished child with no record of its runner, or a failed child, is reported, never resumed, repeated or claimed stopped", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-stored-"))
  removeLast(t, workspace)
  const cut = [{ info: { role: "user" }, parts: [{ type: "text", text: "Review" }] }, { info: { role: "assistant", agent: "code-review", finish: "length" }, parts: [{ type: "text", text: "Still reading" }] }]
  const pending = [{ info: { role: "user" }, parts: [{ type: "text", text: "Review" }] }]
  const failed = [{ info: { role: "user" }, parts: [] }, { info: { role: "assistant", agent: "code-review", error: { name: "APIError", data: { message: "Server error" } } }, parts: [] }]
  const fixture = storedChildren({ "child-cut": { parent: "parent-1", messages: cut }, "child-pending": { parent: "parent-1", messages: pending }, "child-failed": { parent: "parent-1", messages: failed } }, {}, { workspace })
  // Another process's live child looks idle from here, so liveness is never asserted either way.
  for (const id of ["child-cut", "child-pending"])
    await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: id }, fixture.context), new RegExp(`${id} has not finished as far as its stored session shows.*collect it there; otherwise it was interrupted.*Do not start a duplicate review`))
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-failed" }, fixture.context), /child-failed failed: Server error/)
  await assert.rejects(fixture.tools.workflow_agent_cancel.execute({ task_id: "child-pending" }, fixture.context), /started by an earlier or another nurelcode process, which this process cannot stop/)
  await assert.rejects(fixture.tools.workflow_agent_cancel.execute({ task_id: "child-x" }, fixture.context), /Unknown background task/)
  assert.ok(!fixture.requests.some(([method]) => method === "abort" || method === "status"), "no per-process status or abort is trusted for another process's child")
})

test("after a restart, an unreadable stored session asks for a retry", async () => {
  const children = { "child-1": { parent: "parent-1", messages: [] } }
  for (const messages of [async () => ({ error: { name: "APIError" } }), async () => { throw new Error("socket closed") }]) {
    const fixture = storedChildren(children, {}, { messages })
    await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context), /Could not read background task child-1's stored session; retry/)
  }
})

// OpenCode stores a MessageAbortedError on the step a restart, cancel or timeout stopped;
// the steps before it keep the evidence the review gathered.
const aborted = [{ info: { role: "user", agent: "code-review" }, parts: [{ type: "text", text: "Review auth.js" }] },
  { info: { role: "assistant", agent: "code-review", finish: "tool-calls", time: { completed: 2 } }, parts: [{ type: "tool", tool: "read", state: { status: "completed" } }] },
  { info: { role: "assistant", agent: "code-review", error: { name: "MessageAbortedError", data: { message: "Aborted" } }, time: { completed: 3 } }, parts: [] }]

async function resumable(t, children, { replies = [], statuses = {}, workspace: shared } = {}) {
  const workspace = shared ?? await mkdtemp(path.join(tmpdir(), "nurel-resume-"))
  if (!shared) removeLast(t, workspace)
  const pending = Promise.withResolvers()
  const requests = []
  const client = { session: {
    async get(request) { const child = children[request.path.id]; return child ? { data: { id: request.path.id, parentID: child.parent } } : { error: { name: "NotFoundError" }, response: { status: 404 } } },
    async messages(request) { requests.push(["messages", request]); return { data: children[request.path.id].messages.slice(-request.query.limit) } },
    async status() { return { data: statuses } },
    async abort(request) { requests.push(["abort", request]); return { data: true } },
    async prompt(request) { requests.push(["prompt", request]); return replies.shift() ?? pending.promise },
  } }
  const context = { sessionID: "parent-1", agent: "nurel", directory: "/work", abort: new AbortController().signal, metadata: () => {} }
  const background = backgroundTools({ client, directory: "/work" }, { agents: { "code-review": { model: "lan/review", destination: "http://lan:8080/v1", slot: 1, timeoutMs: 10000 } }, workspace })
  const claim = path.join(workspace, ".nurel", "background", "child-9.json")
  const prompts = () => requests.filter(([method]) => method === "prompt").map(([, request]) => request)
  return { tools: background.tools, context, pending, prompts, workspace, claim }
}

const exists = (file) => access(file).then(() => true, () => false)
async function gone(file) {
  for (let attempt = 0; attempt < 200 && await exists(file); attempt++) await setTimeout(5)
  return !await exists(file)
}

test("after a restart, a review the restart stopped resumes in its own child session and its findings are collected", async (t) => {
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } })
  const started = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context))
  assert.deepEqual(started, { task_id: "child-9", agent: "code-review", status: "running", resumed: true })
  const [prompt] = fixture.prompts()
  assert.equal(prompt.path.id, "child-9", "the same child keeps its gathered evidence and its server cache")
  assert.deepEqual([prompt.body.agent, prompt.body.model, prompt.body.tools], ["code-review", { providerID: "lan", modelID: "review" }, undefined])
  assert.match(prompt.body.parts[0].text, /interrupted before it finished.*files may have changed since\. Continue it from the evidence already gathered.*re-read any file you will cite that may have changed/)
  assert.equal(JSON.parse(await readFile(fixture.claim, "utf8")).pid, process.pid)
  // Further collects wait on the same job instead of resuming it again.
  const collecting = [fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context), fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context)]
  fixture.pending.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "auth.js:1 SQL injection" }] } })
  for (const result of await Promise.all(collecting))
    assert.deepEqual(agentResult(result), { task_id: "child-9", agent: "code-review", status: "done", findings: "auth.js:1 SQL injection", resumed: true })
  assert.equal(fixture.prompts().length, 1)
  assert.deepEqual(JSON.parse(await readFile(fixture.claim, "utf8")), { pid: process.pid, host: HOST, ...processMark(), ended: "done" }, "a finished review is never resumed again")
})

test("after a restart, concurrent collects in one process resume an interrupted review once", async (t) => {
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } })
  const collecting = [1, 2].map(() => fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context))
  for (let attempt = 0; attempt < 200 && !fixture.prompts().length; attempt++) await setTimeout(5)
  fixture.pending.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "No issues." }] } })
  assert.deepEqual((await Promise.all(collecting)).map((result) => agentResult(result).findings), ["No issues.", "No issues."])
  assert.equal(fixture.prompts().length, 1)
})

test("after a restart, a review stopped at its output limit writes up its evidence with its tools withdrawn", async (t) => {
  const cut = [aborted[0], { info: { role: "assistant", agent: "code-review", finish: "length", time: { completed: 2 } }, parts: [{ type: "reasoning", text: "Still weighing auth.js" }] }]
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: cut } }, { replies: [Promise.resolve({ data: { info: { finish: "length" }, parts: [{ type: "text", text: "Verdict: one bug. auth.js:2" }] } })] })
  const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context))
  assert.deepEqual(result, { task_id: "child-9", agent: "code-review", status: "done", resumed: true,
    findings: "Verdict: one bug. auth.js:2\n\n[Truncated: code-review reached its output limit; these findings may be incomplete.]" })
  const [prompt] = fixture.prompts()
  assert.deepEqual(prompt.body.tools, { "*": false })
  assert.match(prompt.body.parts[0].text, /Do not explore further or call tools/)
})

test("a child claimed by another live nurelcode process is never resumed here", async (t) => {
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } })
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  await writeFile(fixture.claim, JSON.stringify({ pid: process.ppid }))
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context), new RegExp(`child-9 is being run by another nurelcode process \\(pid ${process.ppid}\\); collect it there`))
  assert.equal(fixture.prompts().length, 0)
  assert.equal(JSON.parse(await readFile(fixture.claim, "utf8")).pid, process.ppid)
})

// After a reboot the pids start over: a live process with the claim's pid is not its runner once the
// claim's mark names an earlier boot, so the review resumes here instead of being refused forever.
test("a claim from an earlier boot whose pid a live process reused does not hold the child", { skip: !processMark().boot && "the machine boot identity is unavailable" }, async (t) => {
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } }, { replies: [Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Verdict: fine." }] } })] })
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  await writeFile(fixture.claim, JSON.stringify({ pid: process.ppid, host: HOST, ...processMark(), boot: randomUUID() }))
  const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context))
  assert.equal(result.status, "done")
  assert.equal(fixture.prompts().length, 1, "resumed here")
  // A claim this process writes carries its mark.
  assert.deepEqual(Object.keys(JSON.parse(await readFile(fixture.claim, "utf8"))).filter((key) => ["host", "boot"].includes(key)), ["host", "boot"])
})

test("a child whose runner was killed outright resumes; without a record of its runner it is still refused", async (t) => {
  // A killed process stores no abort: its last step is simply incomplete.
  const killed = [aborted[0], { info: { role: "assistant", agent: "code-review", time: {} }, parts: [{ type: "tool", tool: "read", state: { status: "running" } }] }]
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: killed }, "child-8": { parent: "parent-1", messages: killed } })
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  await writeFile(fixture.claim, JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid }))
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context)).resumed, true)
  assert.equal(JSON.parse(await readFile(fixture.claim, "utf8")).pid, process.pid)
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-8" }, fixture.context), /child-8 has not finished as far as its stored session shows/)
  assert.deepEqual(fixture.prompts().map((prompt) => prompt.path.id), ["child-9"])
})

test("a resumed review can be cancelled and keeps its slot until it settles", async (t) => {
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } }, { statuses: { "child-9": { type: "busy" } } })
  await fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context)
  assert.equal(JSON.parse(await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-9" }, fixture.context)).status, "cancelled")
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review again" }, fixture.context), /has not confirmed stopping/)
})

test("two processes collecting the same interrupted review resume it exactly once", { timeout: 20000 }, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-race-"))
  removeLast(t, workspace)
  const release = path.join(workspace, "release")
  const outcomes = await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [new URL("./fixtures/resume-race.mjs", import.meta.url).pathname, workspace, release], { stdio: ["ignore", "pipe", "inherit"] })
    child.on("error", reject)
    child.stdout.setEncoding("utf8").once("data", (line) => resolve({ child, outcome: JSON.parse(line) }))
  })))
  await writeFile(release, "")
  await Promise.all(outcomes.map(({ child }) => new Promise((resolve) => child.exitCode === null ? child.once("exit", resolve) : resolve())))
  const winners = outcomes.filter(({ outcome }) => outcome.resumed === true)
  assert.equal(winners.length, 1)
  const loser = outcomes.find(({ outcome }) => outcome.error)
  assert.match(loser.outcome.error, new RegExp(`being run by another nurelcode process \\(pid ${winners[0].outcome.pid}\\)`))
})

test("a review whose runner cannot be recorded is not started, and its slot is released", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-unrecorded-"))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "background"), "not a folder")
  const fixture = childSessions({ workspace })
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context), /Cannot record which process runs background task child-1.*not started/)
  assert.equal(fixture.requests.filter(([method]) => method === "prompt").length, 0)
  await rm(path.join(workspace, ".nurel", "background"))
  assert.equal(JSON.parse(await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)).task_id, "child-2")
})

test("a started review records its runner, and marks the record ended once it is done", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-claim-"))
  removeLast(t, workspace)
  const fixture = childSessions({ workspace })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  const claim = path.join(workspace, ".nurel", "background", "child-1.json")
  assert.equal(JSON.parse(await readFile(claim, "utf8")).pid, process.pid)
  fixture.completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Done" }] } })
  await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context)
  assert.deepEqual(JSON.parse(await readFile(claim, "utf8")), { pid: process.pid, host: HOST, ...processMark(), ended: "done" })
})

test("a review this harness cancelled is never resumed by a later collect, here or after a restart", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-ended-"))
  removeLast(t, workspace)
  const record = () => readFile(path.join(workspace, ".nurel", "background", "child-1.json"), "utf8").then(JSON.parse)
  const fixture = childSessions({ workspace })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, fixture.context)
  assert.deepEqual(await record(), { pid: process.pid, host: HOST, ...processMark(), ended: "cancelled" })
  fixture.completion.resolve({ data: { info: { error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] } })
  await setTimeout(5)
  assert.deepEqual(await record(), { pid: process.pid, host: HOST, ...processMark(), ended: "cancelled" }, "settling keeps a deliberate end")
  // A new start prunes the collected job; its stored abort alone would look resumable.
  fixture.client.session.get = async (request) => ({ data: { id: request.path.id, parentID: "parent-1" } })
  fixture.client.session.messages = async () => ({ data: aborted.slice(-1) })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Next review" }, fixture.context)
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context), /child-1 already ended \(cancelled\).*Do not repeat it automatically/)
  const restarted = await resumable(t, { "child-1": { parent: "parent-1", messages: aborted } }, { workspace })
  await assert.rejects(restarted.tools.workflow_agent_result.execute({ task_id: "child-1" }, restarted.context), /child-1 already ended \(cancelled\)/)
  assert.equal(restarted.prompts().length, 0)
  assert.equal(fixture.requests.filter(([method, request]) => method === "prompt" && request.path.id === "child-1").length, 1)
})

test("a review this harness timed out is not resumed after a restart", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-timeout-"))
  removeLast(t, workspace)
  // Its abort settles the pending prompt, as a real one does, so the run lets its ownership go.
  const fixture = childSessions({ workspace, timeoutMs: 5, abortResolves: true })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  // The job's timer is unreferenced, so keep the event loop alive while it fires.
  const result = assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context), /timed out/)
  await setTimeout(15)
  await result
  const restarted = await resumable(t, { "child-1": { parent: "parent-1", messages: aborted } }, { workspace })
  await assert.rejects(restarted.tools.workflow_agent_result.execute({ task_id: "child-1" }, restarted.context), /child-1 already ended \(timed out\)/)
  assert.equal(restarted.prompts().length, 0)
})

test("collectors of a timed-out or cancelled review are released only after its end is recorded", async (t) => {
  for (const end of ["timed out", "cancelled"]) {
    const workspace = await mkdtemp(path.join(tmpdir(), "nurel-durable-"))
    removeLast(t, workspace)
    const fixture = childSessions({ workspace, abortResolves: true, timeoutMs: end === "timed out" ? 5 : 10000 })
    await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
    // Read synchronously as the collector returns: a process may exit right after it.
    const recorded = () => JSON.parse(readFileSync(path.join(workspace, ".nurel", "background", "child-1.json"), "utf8"))
    const collected = fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context).then(recorded, recorded)
    if (end === "cancelled") await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, fixture.context)
    await setTimeout(15)
    assert.deepEqual(await collected, { pid: process.pid, host: HOST, ...processMark(), ended: end })
  }
})

test("a cancelled collect never resumes a review and keeps a dead runner's record", async (t) => {
  const killed = [aborted[0], { info: { role: "assistant", agent: "code-review", time: {} }, parts: [] }]
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: killed } })
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  const dead = JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid })
  await writeFile(fixture.claim, dead)
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, { ...fixture.context, abort: abort.signal }), /interrupted before the review resumed/)
  assert.equal(fixture.prompts().length, 0)
  assert.equal(await readFile(fixture.claim, "utf8"), dead)
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context)).resumed, true)
})

test("a stored compaction summary is never collected as a review's findings", async (t) => {
  const summary = [aborted[0], { info: { role: "assistant", agent: "compaction", summary: true, finish: "stop", time: { completed: 2 } }, parts: [{ type: "text", text: "Summary: review in progress; inspect authorization next." }] }]
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: summary } })
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context), /child-9 has not finished as far as its stored session shows/)
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  await writeFile(fixture.claim, JSON.stringify({ pid: 1, ended: "done" }))
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context), /already ended \(done\)/)
  assert.equal(fixture.prompts().length, 0)
})

// The file a process running a background review keeps open, beside its runner record.
const anchorOf = (record) => path.join(path.dirname(record), `.${path.basename(record)}.held`)

// The record's damaged copy, with its bytes, once it was set aside.
async function asideRecord(claim) {
  const damaged = path.join(path.dirname(claim), "damaged")
  const [aside, ...more] = await readdir(damaged)
  assert.deepEqual(more, [])
  await chmod(path.join(damaged, aside), 0o600)
  return { name: aside, text: await readFile(path.join(damaged, aside), "utf8") }
}

// Finishes a resumed review, so its job settles.
async function finishResumed(fixture) {
  fixture.pending.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "auth.js:1 SQL injection" }] } })
  return agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context))
}

test("an unreadable runner record that no process can be running is set aside with its bytes, and the review resumes", { skip: process.getuid?.() === 0, timeout: 30000 }, async (t) => {
  for (const text of ['{"pid":', '{"pid":"x"}', '{"pid":0}', '{"pid":-1}', '{"pid":1.5}', "unreadable"]) {
    const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } })
    await mkdir(path.dirname(fixture.claim), { recursive: true })
    await writeFile(fixture.claim, text)
    if (text === "unreadable") await chmod(fixture.claim, 0)
    assert.deepEqual(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context)),
      { task_id: "child-9", agent: "code-review", status: "running", resumed: true }, text)
    assert.equal(fixture.prompts().length, 1)
    assert.equal(JSON.parse(await readFile(fixture.claim, "utf8")).pid, process.pid, "the resumed review is recorded as this process's")
    const aside = await asideRecord(fixture.claim)
    assert.match(aside.name, /^\d+-child-9\.json$/)
    assert.equal(aside.text, text, "its bytes are kept")
    assert.equal((await finishResumed(fixture)).findings, "auth.js:1 SQL injection")
  }
})

test("in a project with a team, an unreadable runner record set aside is a team note", { timeout: 20000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-resume-team-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } }, { workspace })
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  await writeFile(fixture.claim, '{"pid":')
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context)).resumed, true)
  const aside = await asideRecord(fixture.claim)
  const notes = (await readTeamLog(store.directory)).filter((entry) => entry.type === "note").map((entry) => entry.detail)
  assert.deepEqual(notes, [`Set aside background task child-9's runner record, which could not be judged (it is not whole) while no NurelCode process could be running it; its bytes are kept as .nurel/background/damaged/${aside.name}`])
  await finishResumed(fixture)
})

test("while a process that may be running it lives, an unreadable runner record is left and the collect names that process; once it has exited, the record is set aside and the review resumes", { timeout: 60000 }, async (t) => {
  // A runner of this version, which keeps the record's anchor open while it runs the child, and an
  // earlier NurelCode's runtime of the project, which keeps none.
  const runners = {
    "a runner of this version": (fixture) => spawn(process.execPath, ["-e", `require("node:fs").openSync(${JSON.stringify(anchorOf(fixture.claim))}, "a"); setInterval(() => {}, 1000); process.stdout.write("up")`],
      { stdio: ["ignore", "pipe", "inherit"] }),
    "an earlier runtime of the project": (fixture) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); process.stdout.write('up')"],
      { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, NUREL_WORKSPACE: fixture.workspace, NURELCODE_SERVICE: undefined, NUREL_LOCK_ANCHORS: undefined } }),
  }
  for (const [kind, start] of Object.entries(runners)) {
    const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: aborted } })
    await mkdir(path.dirname(fixture.claim), { recursive: true })
    await writeFile(fixture.claim, '{"pid":')
    const runner = start(fixture)
    const exited = once(runner, "exit")
    t.after(async () => { runner.kill("SIGKILL"); await exited })
    await once(runner.stdout, "data")
    const named = kind === "a runner of this version" ? `process ${runner.pid}, which holds the review` : `NurelCode process ${runner.pid} of this workspace`
    await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context),
      { message: `Background task child-9 has an unreadable runner record (${fixture.claim}: it is not whole), and ${named} may still be running it: collect it there, or collect it again here once that has exited, when the record is set aside by itself.` })
    assert.equal(await readFile(fixture.claim, "utf8"), '{"pid":', `${kind}: left alone`)
    assert.equal(fixture.prompts().length, 0, `${kind}: not resumed`)
    runner.kill("SIGKILL")
    await exited
    assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, fixture.context)).resumed, true, `${kind}: resumed once it exited`)
    assert.equal((await asideRecord(fixture.claim)).text, '{"pid":')
    await finishResumed(fixture)
  }
})

test("a process running a background review keeps its record's anchor open until the review settles", { timeout: 20000 }, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-anchor-"))
  removeLast(t, workspace)
  const fixture = childSessions({ workspace })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  const anchor = anchorOf(path.join(workspace, ".nurel", "background", "child-1.json"))
  assert.deepEqual(await openedBy(anchor), [process.pid], "held while the review runs")
  fixture.completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "auth.js:1" }] } })
  assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context)).status, "done")
  for (let attempt = 0; attempt < 100 && (await openedBy(anchor)).length; attempt++) await setTimeout(20)
  assert.deepEqual(await openedBy(anchor), [], "let go once it settled")
})

test("a finished review whose write-up hit the output limit is returned as stored, not written up again", async (t) => {
  const truncated = [aborted[0], { info: { role: "assistant", agent: "code-review", finish: "length", time: { completed: 2 } }, parts: [{ type: "text", text: "Verdict: one bug. auth.js:2" }] }]
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: truncated } })
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  await writeFile(fixture.claim, JSON.stringify({ pid: 1, ended: "done" }))
  assert.deepEqual(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context)), { task_id: "child-9", agent: "code-review", status: "done", recovered: true,
    findings: "Verdict: one bug. auth.js:2\n\n[Truncated: code-review reached its output limit; these findings may be incomplete.]" })
  assert.equal(fixture.prompts().length, 0)
})

test("a review stopped from outside while this process watched is not resumed by this process", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-watched-"))
  removeLast(t, workspace)
  const fixture = childSessions({ workspace, replies: [Promise.resolve({ data: { info: { error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] } })] })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context), /Aborted/)
  // An outside stop (such as the process exiting) leaves no record, so a later process may resume it.
  assert.ok(await gone(path.join(workspace, ".nurel", "background", "child-1.json")))
  fixture.client.session.get = async (request) => ({ data: { id: request.path.id, parentID: "parent-1" } })
  fixture.client.session.messages = async () => ({ data: aborted.slice(-1) })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Next review" }, fixture.context)
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context), /child-1 failed: Aborted/)
  assert.equal(fixture.requests.filter(([method, request]) => method === "prompt" && request.path.id === "child-1").length, 1)
})

test("a reply that only echoes OpenCode's step-limit notice is not findings: the reviewer writes up its evidence once", async () => {
  // llama.cpp returns OpenCode's last-step assistant prefill as the reply text.
  const echo = `</think>${STEP_LIMIT_NOTICE}`
  const fixture = childSessions({ replies: [Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: echo }] } }), Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Verdict: auth.js:2 SQL injection." }] } })] })
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
  const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context))
  assert.deepEqual([result.status, result.findings], ["done", "Verdict: auth.js:2 SQL injection."])
  const prompts = fixture.requests.filter(([method]) => method === "prompt").map(([, request]) => request)
  assert.deepEqual(prompts[1].body.tools, { "*": false })
  // Echoed again, it is an explicit failure rather than findings.
  const again = childSessions({ replies: [echo, echo].map((text) => Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text }] } })) })
  await again.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, again.context)
  await assert.rejects(again.tools.workflow_agent_result.execute({ task_id: "child-1" }, again.context), /stopped twice without a final answer/)
})

test("after a restart, a stored step-limit echo is never collected as findings; the review is asked to write up", async (t) => {
  const echoed = [aborted[0], { info: { role: "assistant", agent: "code-review", finish: "stop", time: { completed: 2 } }, parts: [{ type: "text", text: `</think>${STEP_LIMIT_NOTICE}` }] }]
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: echoed } }, { replies: [Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Verdict: no issues." }] } })] })
  const result = agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context))
  assert.deepEqual([result.findings, result.resumed], ["Verdict: no issues.", true])
  assert.deepEqual(fixture.prompts()[0].body.tools, { "*": false })
})

test("a review recorded done whose stored answer is only the step-limit echo is refused, never resumed or collected", async (t) => {
  const echoed = [aborted[0], { info: { role: "assistant", agent: "code-review", finish: "stop", time: { completed: 2 } }, parts: [{ type: "text", text: `</think>${STEP_LIMIT_NOTICE}` }] }]
  const fixture = await resumable(t, { "child-9": { parent: "parent-1", messages: echoed } })
  await mkdir(path.dirname(fixture.claim), { recursive: true })
  await writeFile(fixture.claim, JSON.stringify({ pid: 1, ended: "done" }))
  await assert.rejects(fixture.tools.workflow_agent_result.execute({ task_id: "child-9" }, fixture.context), /child-9 already ended \(done\)/)
  assert.equal(fixture.prompts().length, 0)
})

test("real findings are kept: after an echoed notice, or opening with the notice's words, or quoting it", async () => {
  for (const [text, findings] of [
    [`</think>${STEP_LIMIT_NOTICE}\n\nVerdict: auth.js:2 SQL injection. Use a parameterized query.`, "Verdict: auth.js:2 SQL injection. Use a parameterized query."],
    ["CRITICAL - MAXIMUM STEPS REACHED: this literal diagnostic is emitted at runtime.js:5; the bug is that it can be collected as a review verdict.", undefined],
    ["Verdict: one bug. auth.js:2 SQL injection. (The run noted CRITICAL - MAXIMUM STEPS REACHED in a fixture log.)", undefined],
  ]) {
    const fixture = childSessions({ replies: [Promise.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text }] } })] })
    await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, fixture.context)
    assert.equal(agentResult(await fixture.tools.workflow_agent_result.execute({ task_id: "child-1" }, fixture.context)).findings, findings ?? text)
    assert.equal(fixture.requests.filter(([method]) => method === "prompt").length, 1, "no write-up was needed")
  }
})

test("the sidebar says why a background review failed instead of a bare error", async () => {
  const { workflowStatus } = await import("../src/status.js")
  const roster = workflowRoster(configureSlots(registry(), "code-review"))
  const failed = (error) => workflowStatus(roster, { sessionStatus: "idle", parts: [
    { type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent: "code-review" }, metadata: { sessionId: "child-1", agent: "code-review" } } },
    { type: "tool", tool: "workflow_agent_result", state: { status: "error", input: { task_id: "child-1" }, error, metadata: { sessionId: "child-1", agent: "code-review" } } },
  ] }).specialists.find((item) => item.id === "code-review")
  assert.deepEqual([failed("Agent did not produce a complete final answer; inspect the child session.").status, failed("Agent did not produce a complete final answer; inspect the child session.").reason], ["error", "no findings returned"])
  assert.equal(failed("code-review stopped twice without a final answer (output limit or early stop).").reason, "no findings returned")
  assert.equal(failed("Background agent timed out; inspect its child session.").reason, "timed out")
  assert.equal(failed("Server error").reason, "Server error")
  // A failed or refused cancellation is not a cancellation: keep its own words.
  assert.match(failed("Could not cancel the child session; it may still be running. Retry workflow_agent_cancel.").reason, /^Could not cancel the child session/)
  assert.equal(failed("Background task child-9 was started by an earlier or another nurelcode process, which this process cannot stop. If it is still running there, cancel it there.").status, "refused")
})

test("background status shows actionable causes without session IDs and preserves full details", async () => {
  const { workflowStatus, agentStatusLabel } = await import("../src/status.js")
  const roster = workflowRoster(configureSlots(registry(), "code-review"))
  const failure = (error, extra = {}) => workflowStatus(roster, { sessionStatus: "idle", parts: [
    { type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent: "code-review" }, metadata: { sessionId: "child-1", agent: "code-review" } } },
    { type: "tool", tool: "workflow_agent_result", state: { status: "error", input: { task_id: "child-1" }, error } },
  ], ...extra }).specialists.find((item) => item.id === "code-review")
  for (const [error, status, label] of [
    ["Background task ses_000000000001SampleSession1 failed: Aborted. Its transcript is in that child session; do not automatically repeat the task.", "interrupted", "interrupted (restart or cancel)"],
    ["MessageAbortedError: Aborted", "interrupted", "interrupted (restart or cancel)"],
    ["Background task child-1 has not finished as far as its stored session shows. If another nurelcode process is still running it, collect it there.", "unfinished", "unfinished (may still run in another process)"],
    ["Background task child-1 is being run by another nurelcode process (pid 1234); collect it there.", "elsewhere", "running in another nurelcode process"],
    ["Background task child-1 already ended (cancelled); its transcript is in that child session. Do not repeat it automatically.", "cancelled", "cancelled"],
    ["Background task child-1 already ended (timed out); its transcript is in that child session. Do not repeat it automatically.", "error", "failed: timed out"],
    ["Background task child-1 already ended (no final answer); its transcript is in that child session. Do not repeat it automatically.", "error", "failed: no findings returned"],
    ["Background task child-1 failed: Provider disconnected. Its transcript is in that child session; do not automatically repeat the task.", "error", "failed: Provider disconnected."],
    ["Background task ses_000000000001SampleSession1 was started by an earlier or another nurelcode process, which this process cannot stop. If it is still running there, cancel it there; a finished task needs no cancel.", "refused", "cannot cancel: started by another process"],
    ["Could not read background task ses_000000000001SampleSession1's stored session; retry workflow_agent_result later.", "error", "failed: stored session unavailable (retry)"],
    ["Cannot record which process runs background task ses_000000000001SampleSession1 in /work/.nurel/background (EACCES: permission denied); the review was not started.", "not started", "not started: runner not recorded"],
    ["Collection was interrupted before the review resumed; collect it again to resume it.", "interrupted", "interrupted (collection stopped)"],
    ["Collection was interrupted; the background agent is still running. Collect it later or cancel it.", "interrupted", "interrupted (collection stopped)"],
    ["Background task ses_000000000001SampleSession1 has an unreadable runner record (/work/.nurel/background/ses_000000000001SampleSession1.json); remove it if no nurelcode process runs this review, then collect it again.", "error", "failed: unreadable runner record (see the agent's details)"],
    ["Background task ses_000000000001SampleSession1 has an unreadable runner record (/work/.nurel/background/ses_000000000001SampleSession1.json: it is not whole), and process 1234, which holds the review, may still be running it: collect it there, or collect it again here once that has exited, when the record is set aside by itself.", "elsewhere", "may be running in another nurelcode process"],
    ["Provider cannot find background task child-1 or session ses_000000000001SampleSession1", "error", "failed: Provider cannot find or session"],
    ["Unknown background task for this session", "error", "failed: Unknown background task for this session"],
  ]) {
    const item = failure(error)
    assert.equal(item.status, status, error)
    assert.equal(agentStatusLabel(item), label, error)
    assert.equal(item.detail, error)
    assert.ok(!item.reason?.includes("child-1"))
    assert.ok(!agentStatusLabel(item).includes("ses_"))
  }
  const cancelError = "Could not cancel the child session; it may still be running. Retry workflow_agent_cancel."
  assert.match(agentStatusLabel(failure(cancelError)), /^failed: Could not cancel/)
  assert.match(agentStatusLabel(failure("Could not cancel the child session: request timed out; it may still be running.")), /^failed: Could not cancel/)
  assert.equal(failure(cancelError, { childStatuses: { "child-1": "busy" } }).status, "running")
  const long = "Background task child-1 failed: " + "z".repeat(100)
  assert.equal(failure(long).reason.length, 60)
  assert.equal(failure(long).detail, long)
  assert.equal(agentStatusLabel({ status: "enabled" }), "ready")
})

test("a server with more slots than configured launches and reports the spare capacity", async () => {
  const { doctor } = await import("../src/endpoints.js")
  const { configureSlots } = await import("../src/slots.js")
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.models.glm.id = "glm"
  const data = configureSlots(source, "code-review")
  data.specialists["code-review"].enabled = true
  const serve = (count) => async (url) => {
    if (url.endsWith("/slots")) return Response.json(Array.from({ length: count }, (_, id) => ({ id, n_ctx: 524288 })))
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "glm" }] })
    return Response.json({})
  }
  const spare = await doctor(data, false, {}, serve(3))
  assert.deepEqual(spare.map((item) => item.ok), [true, true])
  assert.match(spare[0].warning, /Server advertises 3 slots and 2 are configured; the extra ones are unused\. nurelcode slots configure --slots 3 makes them available\./)
  const exact = await doctor(data, false, {}, serve(2))
  assert.equal(exact.every((item) => item.ok && item.warning === undefined), true, "an exact match says nothing")
  const missing = await doctor(data, false, {}, serve(1))
  assert.match(missing[0].error, /Server advertises 1 llama\.cpp slots and 2 are configured\. Reconfigure before launching\./)
})

test("a manual context above the slot's allocation is lowered to what the server serves", async () => {
  const { syncContext } = await import("../src/context.js")
  const data = configureSlots(registry(), "code-review")
  Object.assign(data.providers.lan.models.glm, { contextMode: "manual", context: 524288 })
  const served = async (url) => url.includes("/slots") ? Response.json([{ id: 0, n_ctx: 393216 }, { id: 1, n_ctx: 393216 }])
    : Response.json({ default_generation_settings: { params: { n_predict: -1 }, n_ctx: 393216 } })
  const lowered = (await syncContext(data, "lan", {}, served)).find((item) => item.model === "lan/glm")
  assert.deepEqual([lowered.context, lowered.source], [393216, "llama.cpp /slots (below the configured context)"])
  assert.equal(data.providers.lan.models.glm.context, 393216, "the launch uses the real allocation, so compaction triggers below it")
  // A manual context the server can serve is kept exactly, and an unreachable server keeps it too.
  const roomy = configureSlots(registry(), "code-review")
  Object.assign(roomy.providers.lan.models.glm, { contextMode: "manual", context: 131072 })
  assert.deepEqual((await syncContext(roomy, "lan", {}, served)).find((item) => item.model === "lan/glm"), { model: "lan/glm", context: 131072,
    source: "llama.cpp /slots (the configured context fits)", ...outputPolicy(roomy.providers.lan.models.glm) })
  const offline = configureSlots(registry(), "code-review")
  Object.assign(offline.providers.lan.models.glm, { contextMode: "manual", context: 524288 })
  const down = async () => { throw new Error("ECONNREFUSED") }
  assert.deepEqual((await syncContext(offline, "lan", {}, down)).find((item) => item.model === "lan/glm").context, 524288)
})

test("a manual context a cached allocation once lowered comes back to its ceiling once the server allocates it, at the next launch too", async (t) => {
  const { syncContext, cachedContexts, saveContexts } = await import("../src/context.js")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-ceiling-"))
  removeLast(t, directory)
  const cache = path.join(directory, "context-cache.json")
  const launch = () => {
    const data = configureSlots(registry(), "code-review")
    Object.assign(data.providers.lan.models.glm, { contextMode: "manual", context: 524288 })
    return data
  }
  const allocating = (n_ctx) => async (url) => url.includes("/slots") ? Response.json([{ id: 0, n_ctx }, { id: 1, n_ctx }])
    : Response.json({ default_generation_settings: { params: { n_predict: -1 }, n_ctx } })
  // Once the server allocated less, and that was cached.
  const small = launch()
  await saveContexts(cache, small, await syncContext(small, "lan", {}, allocating(65536)))
  // It allocates the full context now: the launch starts from the cache, then reads the server.
  const next = launch()
  await cachedContexts(cache, next)
  assert.equal(next.providers.lan.models.glm.context, 65536)
  const read = (await syncContext(next, "lan", {}, allocating(524288))).find((item) => item.model === "lan/glm")
  assert.equal(read.context, 524288, "weighed against the ceiling, not the cached allocation")
  assert.equal(next.providers.lan.models.glm.context, 524288)
  await saveContexts(cache, next, [read])
  const later = launch()
  await cachedContexts(cache, later)
  assert.equal(later.providers.lan.models.glm.context, 524288, "the cache follows, so a launch without a read no longer compacts early")
})

test("the server's slot count can be recorded on its own, and an unknown agent names the real ones", async () => {
  const { configureSlotCount } = await import("../src/slots.js")
  const data = configureSlots(registry(), "code-review")
  assert.equal(data.providers.lan.parallelSlots, 2)
  const grown = configureSlotCount(data, "3")
  assert.equal(grown.providers.lan.parallelSlots, 3)
  assert.deepEqual(Object.entries(grown.providers.lan.models).map(([alias, model]) => [alias, model.slot]),
    Object.entries(data.providers.lan.models).map(([alias, model]) => [alias, model.slot]), "nothing is pinned or moved")
  assert.equal(configureSlotCount(grown, "2").providers.lan.parallelSlots, 2, "shrinking back is fine while every pinned id still fits")
  // A slot that would disappear is named, with the agent using it, instead of a broken registry.
  const second = { ...grown, specialists: { ...grown.specialists, "project-check": { kind: "agent", enabled: true, model: grown.specialists["code-review"].model } } }
  const pinned = configureSlots(second, "project-check", { slots: "3", "agent-slot": "2" })
  assert.throws(() => configureSlotCount(pinned, "2"), /lan\/project-check-slot-2 uses slot 2; move it before lowering --slots to 2/)
  for (const slots of ["1", "0", "two", "2.5"]) assert.throws(() => configureSlotCount(data, slots), /--slots must be at least 2/)
  assert.throws(() => configureSlots(data, undefined), /slots configure --slots N alone to record the server's slot count\. Configured agents: code-review/)
  assert.throws(() => configureSlots(data, "missing"), /--agent must name an existing native agent\. Configured: code-review/)
})

function crowded(slots = 3) {
  const data = configureSlotCount(configureSlots(registry(), "code-review"), slots)
  data.specialists["coder-b"] = { kind: "agent", role: "coder", model: "ollama/review", enabled: true, description: "coder", steps: 40 }
  return validateRegistry(data)
}

test("pinning an agent keeps the recorded slot count and main slot, and finds a free slot when none is named", () => {
  const data = crowded()
  const pinned = configureSlots(data, "coder-b", { "agent-slot": "2" })
  assert.equal(pinned.providers.lan.parallelSlots, 3, "pinning never shrinks the recorded count")
  assert.equal(pinned.providers.lan.models.glm.slot, 0)
  assert.equal(resolveModel(pinned, pinned.specialists["coder-b"].model).model.slot, 2)
  assert.deepEqual(slotConflicts(pinned), [])
  assert.equal(configureSlots(data, "coder-b").specialists["coder-b"].model, pinned.specialists["coder-b"].model)
  assert.throws(() => configureSlots(data, "coder-b", { "agent-slot": "1" }), /Slot 1 is already assigned to code-review; free: 2\./)
  assert.throws(() => configureSlots(data, "coder-b", { "agent-slot": "3" }), /has slots 0-2 recorded; .*add --slots N/)
  assert.throws(() => configureSlots(data, "coder-b", { "agent-slot": "0" }), /Slot 0 is the main session's/)
})

test("moving an agent to a llama.cpp model hands it a free slot, keeps the one it has, and names who holds a full server", async () => {
  const data = crowded()
  const moved = await updateAgent(data, "coder-b", { model: "lan/glm" })
  assert.equal(moved.specialists["coder-b"].model, "lan/glm-slot-2")
  const placed = resolveModel(moved, "lan/glm-slot-2")
  assert.equal(placed.model.slot, 2)
  assert.equal(placed.model.id, moved.providers.lan.models.glm.id)
  assert.equal(placed.model.offered, undefined, "a slot alias is not offered to /models")
  assert.equal(moved.main, "lan/glm")
  assert.equal(moved.providers.lan.models.glm.slot, 0)
  assert.deepEqual(slotConflicts(moved), [])
  for (const reference of ["lan/glm", "lan/glm-slot-2", "lan/code-review-slot-1"])
    assert.equal((await updateAgent(moved, "coder-b", { model: reference })).specialists["coder-b"].model, "lan/glm-slot-2", reference)
  moved.specialists["project-check"] = { kind: "agent", enabled: true, background: true, model: "ollama/review", description: "Check" }
  await assert.rejects(updateAgent(moved, "project-check", { model: "lan/glm" }),
    /All 3 slots on 192\.168\.231\.21:8080 are taken \(slot 0: main session, slot 1: code-review, slot 2: coder-b\)\. Move or disable one/)
  moved.specialists["coder-c"] = { kind: "agent", role: "coder", model: "ollama/review", enabled: true, description: "coder", steps: 40 }
  const turns = await updateAgent(moved, "coder-c", { model: "lan/glm" })
  assert.equal(turns.specialists["coder-c"].model, "lan/glm-slot-2", "a coder takes turns on another coder's slot")
  assert.deepEqual(slotConflicts(turns), [])
  const elsewhere = await updateAgent(moved, "coder-b", { model: "ollama/review" })
  assert.equal(elsewhere.specialists["coder-b"].model, "ollama/review", "a server without slots is used as chosen")
})

test("the agent manager shows one choice per slotted model with each slot's holder, and enabling re-places a displaced agent", async (t) => {
  const data = await updateAgent(crowded(4), "coder-b", { model: "lan/glm" })
  const lan = selectableModels(data).filter((model) => model.destination === "192.168.231.21:8080")
  assert.deepEqual(lan.map((model) => [model.reference, model.slots]), [["lan/glm", "0 main session, 1 code-review, 2 coder-b, 3 free"]])
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-place-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  data.specialists["coder-b"].enabled = false
  data.specialists["project-check"] = { kind: "agent", enabled: true, background: true, model: "ollama/review", description: "Check" }
  await saveRegistry(filename, data)
  const taken = await setAgentModel(filename, path.dirname(filename), "project-check", "lan/glm")
  assert.equal(taken.specialists["project-check"].model, "lan/glm-slot-2", "a disabled agent does not hold its slot")
  const enabled = await setAgentEnabled(filename, path.dirname(filename), "coder-b", true)
  assert.equal(enabled.specialists["coder-b"].enabled, true)
  assert.equal(resolveModel(enabled, enabled.specialists["coder-b"].model).model.slot, 3)
  assert.deepEqual(slotConflicts(enabled), [])
})

test("recording a slot count pins an unpinned main model to slot 0", () => {
  const data = configureSlotCount(registry(), 3)
  assert.equal(data.providers.lan.parallelSlots, 3)
  assert.equal(data.providers.lan.models.glm.slot, 0)
})

test("doctor refuses a slot with no usable allocation and reports a lowered context alongside spare slots", async () => {
  const data = configureSlots(registry(), "code-review")
  data.providers.lan.models.glm.id = "glm"
  data.providers.lan.models["code-review-slot-1"].id = "glm"
  const serve = (slots) => async (url) => url.endsWith("/slots") ? Response.json(slots)
    : url.endsWith("/models") ? Response.json({ data: [{ id: "glm" }] }) : Response.json({})
  for (const n_ctx of [0, -1, 1, undefined]) {
    const [main] = await doctor(data, false, {}, serve([0, 1].map((id) => ({ id, n_ctx }))))
    assert.match(main.error, /Slot 0 advertises no usable context/, `n_ctx ${n_ctx}`)
  }
  const [main] = await doctor(data, false, {}, serve([0, 1, 2].map((id) => ({ id, n_ctx: 393216 }))))
  assert.equal(main.ok, true)
  assert.equal(main.allocated, 393216)
  assert.match(main.warning, /Slot 0 allocates 393216 tokens and 524288 are configured; the smaller one is used\./)
  assert.match(main.warning, /Server advertises 3 slots and 2 are configured/, "the spare-slot note does not hide the lowered context")
})

test("a moved agent avoids a slot an offered model is pinned to, so that model stays switchable", async () => {
  const data = crowded(4)
  data.main = "ollama/review"
  data.specialists["code-review"].enabled = false
  data.providers.lan.models.glm.offered = true
  data.providers.lan.models["glm-slot-1"] = { ...data.providers.lan.models.glm, slot: 1, offered: true }
  const moved = await updateAgent(validateRegistry(data), "coder-b", { model: "lan/glm-slot-1" })
  const slot = resolveModel(moved, moved.specialists["coder-b"].model).model.slot
  assert.equal([0, 1].includes(slot), false, `coder-b took slot ${slot}`)
})

test("moving main onto an agent's slot names that agent, and long aliases stay valid names", async () => {
  const data = crowded()
  assert.throws(() => configureSlots(data, "coder-b", { "main-slot": "1", "agent-slot": "2" }), /Slot 1 is already assigned to code-review/)
  const moved = configureSlots(data, "coder-b", { "main-slot": "0", "agent-slot": "2" })
  assert.equal(moved.providers.lan.models.glm.slot, 0)
  const long = "g".repeat(48)
  data.providers.lan.models[long] = { ...data.providers.lan.models.glm }
  data.providers.lan.models.glm.offered = undefined
  const placed = await updateAgent(validateRegistry(data), "coder-b", { model: `lan/${long}` })
  assert.match(placed.specialists["coder-b"].model, /^lan\/g{36}-slot-2$/)
})

test("a fallback that would fail registry validation as main is never offered", async () => {
  const { candidates } = await import("../src/launch-choice.js")
  const data = registry()
  data.compaction = { ...data.compaction, reserved: 65536 }
  data.providers.ollama.models.small = { id: "small", tools: true, context: 32768, contextMode: "manual" }
  const references = candidates(validateRegistry(data), [{ model: data.main, ok: false, error: "ECONNREFUSED" }], {}).map((item) => item.reference)
  assert.equal(references.includes("ollama/small"), false, "a context below the compaction reserve cannot be main")
})

test("a caller about to use an idle-unloaded Ollama model loads it first; launch-time reads never load", async () => {
  const selected = { provider: { kind: "ollama", baseURL: "http://127.0.0.1:11434/v1" }, model: { id: "muse-glimmer:latest" } }
  const calls = []
  let loaded = false
  const transport = async (url, init = {}) => {
    calls.push([new URL(url).pathname, init.body ? JSON.parse(init.body) : undefined])
    if (url.endsWith("/api/generate")) { loaded = true; return Response.json({ done: true, done_reason: "load" }) }
    return Response.json({ models: loaded ? [{ name: "muse-glimmer:latest", model: "muse-glimmer:latest", context_length: 32768 }] : [] })
  }
  await assert.rejects(detectContext(selected, {}, transport), /No loaded context_length/)
  assert.deepEqual(calls.map(([path]) => path), ["/api/ps"], "without load nothing is loaded")
  calls.length = 0
  assert.deepEqual(await detectContext(selected, {}, transport, { load: true }), { context: 32768, source: "Ollama /api/ps" })
  assert.deepEqual(calls, [["/api/ps", undefined], ["/api/generate", { model: "muse-glimmer:latest", keep_alive: "30m" }], ["/api/ps", undefined]], "loads with no prompt, then reads its context")
  calls.length = 0
  await detectContext(selected, {}, transport, { load: true })
  assert.deepEqual(calls.map(([path]) => path), ["/api/ps"], "an already loaded model is not loaded again")
  const missing = async (url) => url.endsWith("/api/generate") ? Response.json({ error: "model not found" }, { status: 404 }) : Response.json({ models: [] })
  await assert.rejects(detectContext(selected, {}, missing, { load: true }), /muse-glimmer:latest|not found/)
})
