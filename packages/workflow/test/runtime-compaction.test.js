import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createCompactionProbe, EXPECTATIONS, transcript, useRuntime } from "../src/engine/index.js"
import { compactionContract } from "../src/runtime-verify.js"
import { removeLast } from "./fixtures/remove-last.js"

// Explicit SDK/native wire boundary fixtures exercise the adapter and grader. They
// are not an execution of an engine's automatic compaction loop; owner verify is.
async function observedCompaction(t, options = {}) {
  useRuntime(options.version ?? "1.19.4")
  const project = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-compaction-contract-")))
  removeLast(t, project)
  const directory = path.join(project, "compaction-probe")
  const expected = EXPECTATIONS.compaction
  const records = []
  const calls = []
  const state = { child: undefined, messages: [] }
  const mutate = (phase, value) => { options.mutate?.(phase, value); return value }
  const record = (entry) => records.push({ role: "probe", ...entry })
  const part = (id, messageID, fields) => ({ id, sessionID: "ses_compaction", messageID, ...fields })
  const assistant = (id, parentID, fields = {}) => ({ id, parentID, sessionID: "ses_compaction", role: "assistant", providerID: "probe", modelID: "model", time: { completed: 1 }, finish: "stop", ...fields })
  const client = { session: {
    async create(request) {
      calls.push("create")
      assert.equal(request.query.directory, directory)
      state.child = createCompactionProbe({ client, directory }, record, { directory })
      const childConfig = { compaction: { auto: false } }
      if (!options.unconfigured && !options.configureAtPrompt) state.child.configure(childConfig)
      if (!options.unconfigured && !options.configureAtPrompt) assert.deepEqual(childConfig.compaction, { auto: true, prune: false })
      return mutate("create", { data: { id: "ses_compaction", parentID: request.body.parentID, directory } })
    },
    async prompt(request) {
      calls.push("prompt")
      await options.beforePrompt?.({ project, directory, client })
      if (options.configureAtPrompt) state.child.configure({ compaction: { auto: false } })
      assert.equal(request.body.agent, expected.agent)
      const user = { info: { id: request.body.messageID, sessionID: "ses_compaction", role: "user" },
        parts: [part("prt_user", request.body.messageID, { type: "text", text: request.body.parts[0].text })] }
      const model = mutate("model", { id: "model", providerID: "probe", api: { npm: "@ai-sdk/openai-compatible" } })
      state.child.model(model)
      state.child.history({ messages: [user] })
      const headers = { headers: {} }
      state.child.headers({ agent: expected.agent, sessionID: "ses_compaction" }, headers)
      const send = async (phase, messages, tools = []) => {
        state.child.headers({ agent: phase === "summary-wire" ? transcript.summaryAgent : expected.agent, sessionID: "ses_compaction" }, headers)
        const init = mutate(phase, { headers: { ...headers.headers }, signal: request.signal,
          body: JSON.stringify({ messages, tools }) })
        const response = options.asRequest ? await state.child.respond(new Request("https://probe.invalid/v1/chat/completions", { ...init, method: "POST" }))
          : await state.child.respond("https://probe.invalid/v1/chat/completions", init)
        assert.ok(response, "the secondary Instance sees the owning controller")
        return JSON.parse((await response.text()).split("\n")[0].slice(6))
      }
      const warmed = await send("warmup-wire", [{ role: "system", content: "Native probe" }, { role: "user", content: expected.prompt }],
        [{ type: "function", function: { name: expected.seedTool } }])
      const warmTool = warmed.choices[0].delta.tool_calls[0]
      assert.equal(warmed.usage.prompt_tokens, 100)
      const warm = { info: assistant("msg_warm", user.info.id, { tokens: { input: warmed.usage.prompt_tokens }, finish: "tool_calls" }),
        parts: [part("prt_warm", "msg_warm", { type: "tool", tool: warmTool.function.name, callID: warmTool.id, state: { status: "completed", input: {}, output: "compaction seed completed" } })] }
      state.child.history({ messages: [user, warm] })
      const seeded = await send("seed-wire", [{ role: "system", content: "Native probe" }, { role: "user", content: expected.prompt },
        { role: "assistant", content: "", tool_calls: [{ id: warmTool.id, type: "function", function: warmTool.function }] },
        { role: "tool", tool_call_id: warmTool.id, content: "compaction seed completed" }], [{ type: "function", function: { name: expected.seedTool } }])
      const tool = seeded.choices[0].delta.tool_calls[0]
      assert.equal(tool.function.name, expected.seedTool)
      assert.equal(seeded.usage.prompt_tokens, expected.promptTokens)
      const seed = { info: assistant("msg_seed", user.info.id, { tokens: { input: seeded.usage.prompt_tokens }, finish: "tool_calls" }),
        parts: [part("prt_seed", "msg_seed", { type: "tool", tool: tool.function.name, callID: tool.id, state: { status: "completed", input: {}, output: "compaction seed completed" } })] }
      const marker = { info: { id: "msg_marker", role: "user", sessionID: "ses_compaction" },
        parts: [part("prt_marker", "msg_marker", { type: "compaction", auto: true })] }
      const instruction = "Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n<conversation>probe history</conversation>"
      const summarized = await send("summary-wire", [{ role: "user", content: options.summaryPrompt ?? instruction }])
      const summary = { info: assistant("msg_summary", marker.info.id, { agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true }),
        parts: [part("prt_summary", "msg_summary", { type: "text", text: summarized.choices[0].delta.content })] }
      const continued = { info: { id: "msg_continue", role: "user", sessionID: "ses_compaction" },
        parts: [part("prt_continue", "msg_continue", { type: "text", text: transcript.continueText, synthetic: true })] }
      const system = { system: ["Native probe"] }
      await state.child.system(system)
      mutate("system", system)
      const finished = await send("continuation-wire", [...system.system.map((content) => ({ role: "system", content })), { role: "user", content: transcript.continueText }])
      const final = { info: assistant("msg_final", continued.info.id),
        parts: [part("prt_final", "msg_final", { type: "text", text: finished.choices[0].delta.content })] }
      state.messages = [user, warm, seed, marker, summary, continued, final]
      return mutate("prompt", { data: structuredClone(final) })
    },
    async messages() { calls.push("messages"); return mutate("messages", { data: structuredClone(state.messages) }) },
    async abort(request) { calls.push(`abort:${request.path.id}`); return { data: true } },
  } }
  const probe = createCompactionProbe({ client, directory: project }, record, { directory })
  const rootConfig = { compaction: { auto: false } }
  probe.configure(rootConfig)
  assert.equal(rootConfig.compaction.auto, false, "C11's root keeps automatic compaction disabled")
  await probe.run({ sessionID: "ses_main" })
  await probe.run({ sessionID: "ses_main" })
  assert.equal(calls.filter((name) => name === "create").length, 1)
  assert.equal(await state.child.respond("https://probe.invalid/v1/chat/completions", { headers: { "x-nurel-compaction-probe": "ses_compaction" } }), undefined,
    "the finished controller leaves no cross-Instance registration")
  return { trace: records, main: "ses_main", project, calls }
}

for (const options of [{}, { asRequest: true }, { version: "1.19.3" }, { configureAtPrompt: true }, { summaryPrompt: "A changed native compaction prompt." }]) test(`C10 observes automatic compaction boundaries on ${options.version ?? "1.19.4"}, ${options.asRequest ? "Request" : "URL"}${options.configureAtPrompt ? ", lazy configure" : ""}${options.summaryPrompt ? ", changed prompt" : ""}`, async (t) => {
  const observed = await observedCompaction(t, options)
  const result = compactionContract(observed, { project: observed.project })
  assert.equal(result.ok, true, result.detail)
  assert.match(result.detail, /automatic marker, summary and continuation/)
  assert.equal(result.detail.includes("codec parity"), true)
  assert.deepEqual(observed.calls, ["create", "prompt", "messages"])
})

const changes = [
  ["foreign child directory", "create", (value) => { value.data.directory = "/another-project" }],
  ["foreign parent", "create", (value) => { value.data.parentID = "ses_elsewhere" }],
  ["reused main session", "create", (value) => { value.data.id = "ses_main" }],
  ["unmeasured codec", "model", (value) => { value.api.npm = "another-transport" }],
  ["normal wire codec drift", "seed-wire", (value) => { const body = JSON.parse(value.body); body.messages.at(-1).content = "changed wire"; value.body = JSON.stringify(body) }],
  ["missing seed tool", "seed-wire", (value) => { const body = JSON.parse(value.body); body.tools = []; value.body = JSON.stringify(body) }],
  ["summary without native agent", "summary-wire", (value) => { value.headers["x-nurel-compaction-agent"] = EXPECTATIONS.compaction.agent }],
  ["unbound request agent", "summary-wire", (value) => { delete value.headers["x-nurel-compaction-agent"] }],
  ["summary still offers tools", "summary-wire", (value) => { const body = JSON.parse(value.body); body.tools = [{ type: "function", function: { name: "bash" } }]; value.body = JSON.stringify(body) }],
  ["rewritten system missing from wire", "system", (value) => { value.system = ["Native probe"] }],
  ["unfinished prompt result", "prompt", (value) => { delete value.data.info.time.completed }],
  ["wrong prompt session", "prompt", (value) => { value.data.info.sessionID = "ses_elsewhere" }],
  ["wrong final text", "prompt", (value) => { value.data.parts[0].text = "another reply" }],
  ["stored automatic flag missing", "messages", (value) => { value.data[3].parts[0].auto = false }],
  ["stored summary flags missing", "messages", (value) => { value.data[4].info.summary = false }],
  ["summary parent changed", "messages", (value) => { value.data[4].info.parentID = "msg_elsewhere" }],
  ["stored summary errored", "messages", (value) => { value.data[4].info.error = { name: "APIError", data: {} } }],
  ["continuation not synthetic", "messages", (value) => { value.data[5].parts[0].synthetic = false }],
  ["continuation text drift", "messages", (value) => { value.data[5].parts[0].text = "another continuation" }],
  ["final parent changed", "messages", (value) => { value.data[6].info.parentID = "msg_elsewhere" }],
  ["stored seed usage missing", "messages", (value) => { value.data[2].info.tokens.input = 1 }],
  ["stored part not bound", "messages", (value) => { value.data[6].parts[0].sessionID = "ses_elsewhere" }],
  ["stored history order changed", "messages", (value) => { value.data = value.data.toReversed() }],
]
for (const [name, phase, mutate] of changes) test(`C10 refuses ${name}`, async (t) => {
  const observed = await observedCompaction(t, { mutate: (step, value) => { if (step === phase) mutate(value) } })
  assert.equal(compactionContract(observed, { project: observed.project }).ok, false)
  assert.equal(observed.trace.filter((entry) => entry.type === "compaction-error").length, 1)
  if (phase === "create") assert.deepEqual(observed.calls, ["create"], "unbound metadata authorizes no prompt or abort")
})

test("C10 refuses a child whose separate Instance never enabled automatic compaction", async (t) => {
  const observed = await observedCompaction(t, { unconfigured: true })
  assert.equal(compactionContract(observed, { project: observed.project }).ok, false)
  assert.deepEqual(observed.calls, ["create", "prompt", "abort:ses_compaction"], "the first provider request refuses unconfigured work and cleanup stays bound")
})

test("C10 grader rejects missing, repeated, substituted and reordered observations", async (t) => {
  const observed = await observedCompaction(t)
  const mutations = [
    ["missing result", (records) => records.filter((entry) => entry.type !== "compaction-result")],
    ["repeated seed", (records) => [...records, records[1]]],
    ["foreign directory", (records) => { records[0].directory = "/another-project"; return records }],
    ["foreign parent", (records) => { records[0].parentID = "ses_elsewhere"; return records }],
    ["foreign phase session", (records) => { records[1].sessionID = "ses_elsewhere"; return records }],
    ["no codec parity", (records) => { records[1].parity = false; return records }],
    ["no codec", (records) => { records[1].codec = null; return records }],
    ["unknown phase", (records) => [...records, { ...records[0], type: "compaction-new-phase" }]],
    ["operation order", (records) => records.toReversed()],
  ]
  for (const [name, mutate] of mutations) await t.test(name, () => {
    assert.equal(compactionContract({ ...observed, trace: mutate(structuredClone(observed.trace)) }, { project: observed.project }).ok, false)
  })
})

test("C10 keeps concurrent probe Instances separate", async (t) => {
  const results = await Promise.all([observedCompaction(t), observedCompaction(t)])
  assert.notEqual(results[0].project, results[1].project)
  for (const observed of results) assert.equal(compactionContract(observed, { project: observed.project }).ok, true)
})

test("C10 refuses a second controller without removing the first controller's registration", async (t) => {
  const refused = []
  const observed = await observedCompaction(t, { beforePrompt: async ({ project, directory, client }) => {
    await createCompactionProbe({ client, directory: project }, (entry) => refused.push(entry), { directory }).run({ sessionID: "ses_other_main" })
  } })
  assert.match(refused.find((entry) => entry.type === "compaction-error").detail, /already has a controller/)
  assert.equal(compactionContract(observed, { project: observed.project }).ok, true)
})

test("C10 bounds a stuck owned prompt, aborts only the bound child and retires its registration", async (t) => {
  useRuntime("1.19.4")
  const project = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-compaction-timeout-")))
  removeLast(t, project)
  const directory = path.join(project, "compaction-probe")
  const records = []
  const aborted = []
  const state = { child: undefined }
  const client = { session: {
    async create() {
      state.child = createCompactionProbe({ client, directory }, (entry) => records.push(entry), { directory })
      state.child.configure({ compaction: { auto: false } })
      return { data: { id: "ses_owned", parentID: "ses_main", directory } }
    },
    prompt() { return new Promise(() => {}) },
    async abort(request) { aborted.push(request.path.id); return { data: true } },
  } }
  await createCompactionProbe({ client, directory: project }, (entry) => records.push(entry), { directory, timeoutMs: 10 }).run({ sessionID: "ses_main" })
  assert.deepEqual(aborted, ["ses_owned"])
  assert.match(records.find((entry) => entry.type === "compaction-error").detail, /timed out/)
  assert.equal(await state.child.respond("https://probe.invalid/v1/chat/completions", { headers: { "x-nurel-compaction-probe": "ses_owned" } }), undefined)
})
