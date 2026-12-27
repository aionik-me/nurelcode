import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { toolExecution } from "../src/engine/index.js"
import { internalProblem, pluginTool } from "../src/plugin-api.js"
import backgroundPlugin from "../src/background-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

// Explicit SDK boundaries let us exercise foreign/completed records and stalled
// replies. The real pinned runtime verifier proves the same update is stored.
function fixture(options = {}) {
  const directory = options.directory ?? "/private/tool-progress"
  const context = { sessionID: "ses_own", messageID: "msg_own", callID: "call_own", directory,
    abort: new AbortController().signal, metadata: () => { throw new Error("The lazy native metadata callback must not be used") } }
  const state = { calls: [], message: { info: { id: context.messageID, sessionID: context.sessionID, role: "assistant", path: { cwd: directory }, time: {} },
    parts: [{ id: "prt_own", type: "tool", tool: "workflow_fixture", sessionID: context.sessionID, messageID: context.messageID, callID: context.callID,
      state: { status: "running", input: { kept: true }, time: { start: 1 }, metadata: { kept: true } } }] } }
  const input = { directory, client: {
    session: { async message(request) {
      state.calls.push(["read", request])
      if (options.read) return options.read(request, state)
      return { data: structuredClone(state.message) }
    } },
    _client: { async patch(request) {
      state.calls.push(["write", request])
      if (options.write) return options.write(request, state)
      state.message.parts[0] = structuredClone(request.body)
      return { data: structuredClone(request.body) }
    } },
  } }
  return { input, context, state }
}

test("tool progress serializes bound SDK writes, preserves other fields, and drains void-style calls", async () => {
  const observed = fixture()
  const args = { input: "unchanged" }
  const result = { output: "unchanged" }
  const execute = toolExecution(observed.input, async (input, context) => {
    assert.equal(input, args)
    assert.equal(context.abort, observed.context.abort)
    assert.equal(context.metadata, context.progress)
    context.metadata({ title: "one", metadata: { progress: 1 } })
    context.progress({ title: "two" })
    return result
  })
  assert.equal(await execute(args, observed.context), result)
  assert.deepEqual(observed.state.calls.map(([type]) => type), ["read", "write", "read", "write"])
  assert.deepEqual(observed.state.message.parts[0].state, { status: "running", input: { kept: true }, time: { start: 1 }, metadata: { progress: 1 }, title: "two" })
  for (const [type, request] of observed.state.calls) {
    assert.deepEqual(request.query, { directory: observed.input.directory })
    assert.deepEqual(request.path, type === "read" ? { id: "ses_own", messageID: "msg_own" } : { sessionID: "ses_own", messageID: "msg_own", partID: "prt_own" })
    assert.ok(request.signal instanceof AbortSignal)
  }
})

test("the production plugin factory preserves its schema and installs the progress bridge", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-plugin-progress-"))
  removeLast(t, directory)
  const api = path.join(directory, ".opencode/node_modules/@opencode-ai/plugin")
  await mkdir(api, { recursive: true })
  await writeFile(path.join(api, "package.json"), JSON.stringify({ type: "module", exports: { "./tool": { import: "./tool.js" } } }))
  await writeFile(path.join(api, "tool.js"), 'export const tool = Object.assign((definition) => definition, { schema: { fixture: true } })\n')
  const observed = fixture({ directory })
  const tool = await pluginTool(observed.input)
  assert.ok(tool.schema)
  const definition = tool({ description: "progress wiring", args: {}, execute: async (_args, context) => {
    assert.equal(await context.metadata({ title: "from production factory" }), true)
    return "normal tool result"
  } })
  assert.equal(await definition.execute({}, observed.context), "normal tool result")
  assert.equal(observed.state.message.parts[0].state.title, "from production factory")
  assert.equal(observed.state.calls.filter(([type]) => type === "write").length, 1)
})

test("the background plugin stores its running child link through the progress bridge", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-background-progress-"))
  removeLast(t, directory)
  const api = path.join(directory, ".opencode/node_modules/@opencode-ai/plugin")
  await mkdir(api, { recursive: true })
  await writeFile(path.join(api, "package.json"), JSON.stringify({ type: "module", exports: { "./tool": { import: "./tool.js" } } }))
  await writeFile(path.join(api, "tool.js"), `const field = { min() { return this }, max() { return this }, optional() { return this } }
export const tool = Object.assign((definition) => definition, { schema: { string: () => field, enum: () => field, boolean: () => field } })\n`)
  const observed = fixture({ directory })
  observed.context.agent = "nurel"
  observed.context.metadata = () => ({ pipe() {} })
  observed.state.message.parts[0].tool = "workflow_agent_start"
  const completion = Promise.withResolvers()
  observed.input.client.session.create = async () => ({ data: { id: "ses_background_child" } })
  observed.input.client.session.prompt = () => completion.promise
  observed.input.client.session.abort = async () => ({ data: true })
  const plugin = await backgroundPlugin(observed.input, { agents: { discover: { model: "probe/model", destination: "http://script.invalid/v1", slot: 1, timeoutMs: 1000 } } })
  const started = JSON.parse(await plugin.tool.workflow_agent_start.execute({ agent: "discover", prompt: "Read the assigned files" }, observed.context))
  t.after(async () => {
    await plugin.tool.workflow_agent_cancel.execute({ task_id: started.task_id }, observed.context)
    completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Finished" }] } })
  })
  assert.equal(started.task_id, "ses_background_child")
  assert.equal(observed.state.message.parts[0].state.title, "discover: background review")
  assert.deepEqual(observed.state.message.parts[0].state.metadata, { sessionId: started.task_id, background: true, agent: "discover" })
})

for (const [name, mutate] of [
  ["foreign message session", (value) => { value.state.message.info.sessionID = "ses_foreign" }],
  ["foreign message ID", (value) => { value.state.message.info.id = "msg_foreign" }],
  ["foreign assistant directory", (value) => { value.state.message.info.path.cwd = "/another-project" }],
  ["completed assistant", (value) => { value.state.message.info.time.completed = 1 }],
  ["failed assistant", (value) => { value.state.message.info.error = { name: "APIError" } }],
  ["foreign part session", (value) => { value.state.message.parts[0].sessionID = "ses_foreign" }],
  ["foreign part message", (value) => { value.state.message.parts[0].messageID = "msg_foreign" }],
  ["completed tool", (value) => { value.state.message.parts[0].state.status = "completed" }],
  ["missing call", (value) => { value.state.message.parts[0].callID = "call_foreign" }],
  ["ambiguous call", (value) => { value.state.message.parts.push(structuredClone(value.state.message.parts[0])) }],
  ["foreign invocation directory", (value) => { value.context.directory = "/another-project" }],
  ["missing invocation ID", (value) => { delete value.context.messageID }],
]) test(`tool progress refuses ${name} without a PATCH`, async () => {
  const observed = fixture()
  mutate(observed)
  const before = structuredClone(observed.state.message)
  const execute = toolExecution(observed.input, async (_args, context) => {
    assert.equal(await context.progress({ title: "must not write" }), false)
    return "tool still finishes"
  })
  assert.equal(await execute({}, observed.context), "tool still finishes")
  assert.equal(observed.state.calls.some(([type]) => type === "write"), false)
  assert.deepEqual(observed.state.message, before)
})

test("SDK errors and cancellation never turn progress into a tool failure", async () => {
  for (const options of [
    { read: async () => ({ error: { message: "unreadable" } }) },
    { write: async () => ({ error: { message: "refused" } }) },
    { read: async () => { throw new Error("disconnected") } },
  ]) {
    const observed = fixture(options)
    const execute = toolExecution(observed.input, async (_args, context) => {
      assert.equal(await context.metadata({ title: "best effort" }), false)
      return "actual result"
    })
    assert.equal(await execute({}, observed.context), "actual result")
  }
  const observed = fixture()
  const controller = new AbortController()
  observed.context.abort = controller.signal
  controller.abort()
  assert.equal(await toolExecution(observed.input, (_args, context) => context.progress({ title: "cancelled" }))({}, observed.context), false)
  assert.deepEqual(observed.state.calls, [])
})

test("stalled SDK reads are bounded and late replies never write after the invocation ends", async () => {
  const pending = Promise.withResolvers()
  const observed = fixture({ read: () => pending.promise })
  const execute = toolExecution(observed.input, (_args, context) => context.progress({ title: "bounded" }), { timeoutMs: 15 })
  // Keep the test alive while the unreferenced AbortSignal timeout is pending.
  const timer = setTimeout(() => assert.fail("progress did not meet its bound"), 1000)
  try { assert.equal(await execute({}, observed.context), false) }
  finally { clearTimeout(timer) }
  pending.resolve({ data: structuredClone(observed.state.message) })
  await Promise.resolve()
  assert.equal(observed.state.calls.some(([type]) => type === "write"), false)
})

test("a retained progress callback cannot edit after completion or replace the tool's error", async () => {
  const observed = fixture()
  const saved = {}
  const error = new Error("actual tool failure")
  const execute = toolExecution(observed.input, (_args, context) => {
    saved.progress = context.progress
    context.metadata({ title: "last update" })
    throw error
  })
  await assert.rejects(execute({}, observed.context), (failure) => failure === error)
  assert.equal(observed.state.message.parts[0].state.title, "last update")
  const calls = observed.state.calls.length
  assert.equal(await saved.progress({ title: "too late" }), false)
  assert.equal(observed.state.calls.length, calls)
})

// "Review candidate parent differs from the effective task base" reached a model bare: it retried, or
// tried to repair the harness's records by hand.
test("a tool's internal-state error reaches the model once wrapped with what to do instead; any other error stays as it was", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-plugin-errors-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const api = path.join(directory, ".opencode/node_modules/@opencode-ai/plugin")
  await mkdir(api, { recursive: true })
  await writeFile(path.join(api, "package.json"), JSON.stringify({ type: "module", exports: { "./tool": { import: "./tool.js" } } }))
  await writeFile(path.join(api, "tool.js"), 'export const tool = Object.assign((definition) => definition, { schema: { fixture: true } })\n')
  const observed = fixture({ directory })
  const tool = await pluginTool(observed.input)
  const failing = (message) => tool({ description: "fails", args: {}, execute: async () => { throw new Error(message) } })
  await assert.rejects(failing("Review candidate parent differs from the effective task base").execute({}, { ...observed.context, agent: "nurel" }),
    { message: "NurelCode internal state problem: Review candidate parent differs from the effective task base. Not your fault; call workflow_task_status or report to the user. Do not retry." })
  await assert.rejects(failing("Infrastructure-ended round must finish refund settlement before a fresh review").execute({}, { ...observed.context, agent: "nurel-writer" }),
    { message: "NurelCode internal state problem: Infrastructure-ended round must finish refund settlement before a fresh review. Not your fault; tell the coordinator with workflow_message, or say so in your final reply. Do not retry." })
  await assert.rejects(failing("Task branch no longer descends from its base").execute({}, observed.context), /^Error: NurelCode internal state problem: Task branch no longer descends from its base\. Not your fault/)
  await assert.rejects(failing("A nonempty prompt of at most 100000 characters is required").execute({}, observed.context), { message: "A nonempty prompt of at most 100000 characters is required" })
  const wrapped = internalProblem(new Error("Damaged task cancellation evidence"), "nurel")
  assert.equal(internalProblem(wrapped, "nurel"), wrapped, "wrapped once")
})
