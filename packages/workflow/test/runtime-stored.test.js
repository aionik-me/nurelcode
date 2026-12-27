import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { captureStoredProbe, transcript, useRuntime } from "../src/engine/index.js"
import { storedShapes } from "../src/runtime-verify.js"

// Explicit SDK boundary fixtures, not evidence from a Native engine. The capture
// calls the real adapter and the grader checks its records; owner verify obtains
// these same two snapshots from the running tool and real automatic compaction.
const project = path.join(path.sep, "private", "stored-probe")

function snapshots() {
  const user = (id, sessionID) => ({ id, sessionID, role: "user", time: { created: 1 }, agent: "probe", model: { providerID: "probe", modelID: "model" } })
  const assistant = (id, sessionID, parentID, extra = {}) => ({ id, sessionID, role: "assistant", parentID, agent: "probe", mode: "probe",
    modelID: "model", providerID: "probe", path: { cwd: project, root: project }, time: { created: 1 }, cost: 0,
    tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, ...extra })
  const part = (id, info, fields) => ({ id, sessionID: info.sessionID, messageID: info.id, ...fields })
  const rootUser = user("msg_root_user", "ses_main")
  const active = assistant("msg_active", "ses_main", rootUser.id)
  const seedUser = user("msg_seed_user", "ses_compaction")
  const seed = assistant("msg_seed", "ses_compaction", seedUser.id, { time: { created: 1, completed: 2 }, finish: "tool_calls" })
  const marker = user("msg_marker", "ses_compaction")
  const summary = assistant("msg_summary", "ses_compaction", marker.id, { agent: transcript.summaryAgent, mode: transcript.summaryAgent,
    summary: true, time: { created: 1, completed: 2 }, finish: "stop" })
  const continuation = user("msg_continue", "ses_compaction")
  const final = assistant("msg_final", "ses_compaction", continuation.id, { time: { created: 1, completed: 2 }, finish: "stop" })
  return {
    root: [
      { info: rootUser, parts: [part("prt_root_text", rootUser, { type: "text", text: "Run the probe" })] },
      { info: active, parts: [part("prt_running", active, { type: "tool", tool: "nurel_probe", callID: "call_probe", state: {
        status: "running", input: {}, title: "probe running", metadata: { probe: "running" }, time: { start: 1 },
      } })] },
    ],
    compaction: [
      { info: seedUser, parts: [part("prt_seed_user", seedUser, { type: "text", text: "Start compaction" })] },
      { info: seed, parts: [part("prt_seed_tool", seed, { type: "tool", tool: "nurel_compaction_seed", callID: "call_seed", state: {
        status: "completed", input: {}, output: "seed completed", title: "seed", metadata: {}, time: { start: 1, end: 2 },
      } })] },
      { info: marker, parts: [part("prt_marker", marker, { type: "compaction", auto: true })] },
      { info: summary, parts: [part("prt_summary", summary, { type: "text", text: "Summary" })] },
      { info: continuation, parts: [part("prt_continue", continuation, { type: "text", text: transcript.continueText, synthetic: true })] },
      { info: final, parts: [part("prt_final", final, { type: "text", text: "Finished" })] },
    ],
  }
}

async function observedShapes(options = {}) {
  const values = snapshots()
  options.mutate?.(values)
  const calls = []
  const records = []
  const input = { directory: project, client: { session: { async messages(request) {
    calls.push(request)
    return options.response ? options.response(request) : { data: values.root }
  } } } }
  const signal = new AbortController().signal
  await captureStoredProbe(input, (entry) => records.push({ role: "probe", ...entry }),
    { sessionID: "ses_main", messageID: "msg_active", callID: "call_probe", signal }, { timeoutMs: options.timeoutMs ?? 1000 })
  const directory = path.join(project, "compaction-probe")
  const probed = { main: "ses_main", probe: records, trace: [...records,
    { type: "compaction-created", role: "probe", directory, sessionID: "ses_compaction", parentID: "ses_main" },
    { type: "compaction-result", role: "probe", directory, sessionID: "ses_compaction", messages: values.compaction },
  ] }
  options.records?.(probed)
  return { result: storedShapes(probed, { project }), probed, calls, values }
}

for (const version of ["1.19.3", "1.19.4"]) test(`C13 captures and checks bound running/compacted SDK shapes on the ${version} profile`, async (t) => {
  useRuntime(version)
  t.after(() => useRuntime(undefined))
  const observed = await observedShapes()
  assert.equal(observed.result.ok, true, observed.result.detail)
  assert.match(observed.result.detail, /token\/path\/time/)
  assert.equal(observed.calls.length, 1)
  assert.deepEqual(observed.calls[0].path, { id: "ses_main" })
  assert.deepEqual(observed.calls[0].query, { directory: project })
  assert.ok(observed.calls[0].signal instanceof AbortSignal)
  assert.deepEqual(observed.values, snapshots(), "shape inspection leaves SDK messages intact")
})

const changed = [
  ["missing user model", (value) => { delete value.root[0].info.model }, /model.providerID/],
  ["missing creation time", (value) => { delete value.compaction[0].info.time.created }, /time.created/],
  ["foreign message session", (value) => { value.compaction[1].info.sessionID = "ses_foreign" }, /foreign message session/],
  ["foreign assistant parent", (value) => { value.compaction[1].info.parentID = "msg_foreign" }, /foreign assistant parent/],
  ["duplicate message identity", (value) => { value.compaction.push(structuredClone(value.compaction[1])) }, /repeated message ID/],
  ["missing assistant agent", (value) => { delete value.root[1].info.agent }, /info.agent/],
  ["missing assistant path", (value) => { delete value.compaction[1].info.path.root }, /info.path.root/],
  ["missing cache tokens", (value) => { delete value.compaction[1].info.tokens.cache }, /tokens.cache.read/],
  ["invalid token count", (value) => { value.compaction[1].info.tokens.output = "10" }, /tokens.output/],
  ["unsafe completion time", (value) => { value.compaction[1].info.time.completed = Infinity }, /time.completed/],
  ["missing finish reason", (value) => { delete value.compaction[1].info.finish }, /info.finish/],
  ["non-array parts", (value) => { value.root[1].parts = {} }, /parts/],
  ["foreign part binding", (value) => { value.compaction[1].parts[0].messageID = "msg_foreign" }, /foreign part binding/],
  ["duplicate part identity", (value) => { value.root[1].parts.push(structuredClone(value.root[1].parts[0])) }, /repeated part ID/],
  ["missing text", (value) => { delete value.compaction.at(-1).parts[0].text }, /expected string/],
  ["missing running input", (value) => { delete value.root[1].parts[0].state.input }, /state.input/],
  ["missing running metadata", (value) => { delete value.root[1].parts[0].state.metadata }, /state.metadata/],
  ["missing running start", (value) => { delete value.root[1].parts[0].state.time.start }, /state.time.start/],
  ["missing completed output", (value) => { delete value.compaction[1].parts[0].state.output }, /state.output/],
  ["missing completed end", (value) => { delete value.compaction[1].parts[0].state.time.end }, /state.time.end/],
  ["unknown tool status", (value) => { value.root[1].parts[0].state.status = "finished" }, /unknown tool state/],
  ["unbound running call", (value) => { value.root[1].parts[0].callID = "call_foreign" }, /no bound running/],
  ["missing completed tool", (value) => { value.compaction.splice(1, 1) }, /no completed stored tool/],
  ["missing automatic marker", (value) => { value.compaction[2].parts[0].auto = false }, /automatic stored compaction/],
  ["unfinished summary", (value) => { delete value.compaction[3].info.time.completed }, /completed stored summary/],
  ["missing synthetic continuation", (value) => { value.compaction[4].parts[0].synthetic = false }, /synthetic continuation/],
  ["unfinished final assistant", (value) => { delete value.compaction.at(-1).info.time.completed }, /finished stored assistant/],
  ["empty root messages", (value) => { value.root = [] }, /no SDK messages/],
]

for (const [name, mutate, detail] of changed) test(`C13 fails closed on ${name}`, async () => {
  const observed = await observedShapes({ mutate })
  assert.equal(observed.result.ok, false)
  assert.match(observed.result.detail, detail)
})

test("C13 accepts added fields and part families while checking known reasoning, file and step token fields", async () => {
  const observed = await observedShapes({ mutate(value) {
    value.root[1].info.future = { kept: true }
    value.root[1].parts.push({ id: "prt_reasoning", sessionID: "ses_main", messageID: "msg_active", type: "reasoning", text: "Reasoning", time: { start: 1, end: 2 } },
      { id: "prt_future", sessionID: "ses_main", messageID: "msg_active", type: "future-part", payload: { kept: true } },
      { id: "prt_step", sessionID: "ses_main", messageID: "msg_active", type: "step-finish", reason: "tool_calls", cost: 0, tokens: structuredClone(value.root[1].info.tokens) })
    value.root[0].parts.push({ id: "prt_file", sessionID: "ses_main", messageID: "msg_root_user", type: "file", mime: "text/plain", url: "data:text/plain;base64,eA==" })
  } })
  assert.equal(observed.result.ok, true, observed.result.detail)
  for (const [part, field] of [[observed.values.root[1].parts[1], "time"], [observed.values.root[0].parts[1], "mime"],
    [observed.values.root[1].parts[3], "tokens"], [observed.values.root[1].parts[3], "reason"]]) {
    const original = part[field]
    delete part[field]
    assert.equal(storedShapes(observed.probed, { project }).ok, false)
    part[field] = original
  }
})

test("C13 rejects missing, duplicated and substituted SDK snapshot evidence", async () => {
  for (const change of [
    (value) => { value.probe = [] },
    (value) => { value.probe.push(value.probe[0]) },
    (value) => { value.probe[0].sessionID = "ses_foreign" },
    (value) => { value.probe[0].directory = path.join(project, "other") },
    (value) => { value.probe[0].messageID = "msg_foreign" },
    (value) => { value.probe[0].callID = "" },
    (value) => { value.trace = value.trace.filter((entry) => entry.type !== "compaction-result") },
    (value) => { value.trace.push(value.trace.find((entry) => entry.type === "compaction-result")) },
    (value) => { value.trace.find((entry) => entry.type === "compaction-created").parentID = "ses_foreign" },
    (value) => { value.trace.find((entry) => entry.type === "compaction-result").sessionID = "ses_main" },
  ]) assert.equal((await observedShapes({ records: change })).result.ok, false)
})

test("C13 bounds a stuck SDK read and records SDK errors without aborting the root", async () => {
  for (const response of [async () => new Promise(() => {}), async () => ({ error: { message: "SDK failed" } }), async () => ({ data: {} })]) {
    const observed = await observedShapes({ response, timeoutMs: 10 })
    assert.equal(observed.result.ok, false)
    assert.equal(observed.probed.probe[0].type, "stored-error")
    assert.match(observed.result.detail, /timed out|could not read/)
    assert.equal(observed.calls.length, 1)
  }
})
