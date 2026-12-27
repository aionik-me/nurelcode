import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import repeatCallsPlugin from "../src/repeat-calls-plugin.js"
import { takeApproachNote } from "../src/approach-loop.js"
import { generationFetch } from "../src/generation-runtime.js"
import { formatTiming, readTiming, timingReport } from "../src/timing-log.js"
import { WRITER } from "../src/team-writer.js"
import { removeLast } from "./fixtures/remove-last.js"


const GOLAY = "timeout 120 python3 golay_construct.py"

// One agent's session as the runtime runs it: chat.params before each request, each call's before and
// after hooks (a command's exit code in its metadata), and a call that fails on its own error as its
// part's update event, which never reaches the after hook.
async function session(t, sessionID, agent = "nurel") {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-approach-"))
  removeLast(t, workspace)
  const toasts = []
  const plugin = await repeatCallsPlugin({ directory: workspace, client: { tui: { showToast: async (request) => toasts.push(request.body) } } },
    { coordinator: "nurel", chatAgents: ["helper"], workspace })
  const state = { calls: 0 }
  await plugin["chat.params"]({ sessionID, agent, model: { providerID: "fx", id: "qwen36" }, provider: {}, message: { id: `msg_${sessionID}` } }, {})
  const call = async (tool, args, metadata = {}) => {
    const callID = `call_${++state.calls}`
    await plugin["tool.execute.before"]({ tool, sessionID, callID }, { args })
    // A command the runtime stopped at its timeout says so in its output, as the runtime's shell tool does.
    const output = { title: tool, output: metadata.exit === null ? "partial\n\n<shell_metadata>\nshell tool terminated command after exceeding timeout 120000 ms\n</shell_metadata>" : "result", metadata }
    await plugin["tool.execute.after"]({ tool, sessionID, callID, args }, output)
    return output.output
  }
  const run = (command, exit) => call("bash", { command, description: "run" }, { exit, output: "" })
  const write = () => call("write", { filePath: path.join(workspace, "golay_construct.py"), content: `# try ${state.calls}` })
  const failedPart = (tool, args, { callID = `call_${++state.calls}`, interrupted = false } = {}) => plugin.event({ event: { type: "message.part.updated", properties: { part: {
    id: `prt_${callID}`, sessionID, messageID: `msg_reply_${sessionID}`, type: "tool", tool, callID,
    state: { status: "error", input: args, error: interrupted ? "Tool execution aborted" : "oldString not found in content", metadata: interrupted ? { interrupted: true } : {}, time: { start: 1, end: 2 } } } } } })
  return { workspace, toasts, call, run, write, failedPart }
}

test("the Golay loop: a command failing three times the same way, edits between, gets exactly one note on the next request, taken once", async (t) => {
  const golay = await session(t, "ses_golay_unit")
  await golay.write()
  await golay.run(GOLAY, 124)
  await golay.write()
  await golay.run(GOLAY, 1)
  assert.equal(takeApproachNote("ses_golay_unit"), undefined, "two failures are the prompt's to act on")
  await golay.write()
  assert.equal(await golay.run(GOLAY, 1), "result", "the command's own result is left as it was")
  const note = takeApproachNote("ses_golay_unit")
  assert.match(note, /^\[NurelCode\] One approach has now failed 3 times the same way in your last 20 tool calls: bash `timeout 120 python3 golay_construct\.py`, the last with exit 1\./)
  assert.match(note, /stop, think of two or three other ways \(an established method first/)
  assert.equal(takeApproachNote("ses_golay_unit"), undefined, "the note is consumed once")
  // The advice cleared the count: two more failures are not yet another.
  for (const exit of [124, 124]) {
    await golay.write()
    await golay.run(GOLAY, exit)
  }
  assert.equal(takeApproachNote("ses_golay_unit"), undefined)
  // The user sees it at once; nurelcode timing counts it for the model.
  await delay(20)
  assert.deepEqual(golay.toasts.map((toast) => toast.message), ["Main: bash `timeout 120 python3 golay_construct.py` failed 3 times the same way; NurelCode asks it to switch approaches."])
  const entries = await readTiming(golay.workspace)
  assert.deepEqual(entries.map((entry) => [entry.guard, entry.outcome, entry.reference, entry.agent, entry.tool, entry.count]), [["approach", "advised", "fx/qwen36", "nurel", "bash", 3]])
  assert.match(formatTiming(timingReport([{ kind: "model", at: Date.now(), agent: "nurel", reference: "fx/qwen36", ms: 1 }, ...entries])),
    /fx\/qwen36: 1 note to switch from an approach that kept failing the same way, in 1 request/)
})

test("a success of the command clears its failures, another command counts apart, and numbers and spacing do not make a new approach", async (t) => {
  const golay = await session(t, "ses_golay_reset")
  await golay.run(GOLAY, 124)
  await golay.run(GOLAY, 1)
  await golay.run(GOLAY, 0)
  await golay.run(GOLAY, 124)
  await golay.run("python3 check_weights.py", 1)
  await golay.run("python3 check_weights.py", 1)
  await golay.run(GOLAY, 124)
  assert.equal(takeApproachNote("ses_golay_reset"), undefined, "two failures since the success; the other command's failures are its own")
  await golay.run("timeout  300 python3 golay_construct.py", 124)
  assert.match(takeApproachNote("ses_golay_reset"), /failed 3 times the same way.*`timeout 300 python3 golay_construct\.py`, the last with exit 124/)
  // A command the runtime stopped (its own timeout, no exit code) failed too.
  await golay.run("python3 search2.py", null)
  await golay.run("python3 search3.py", null)
  await golay.run("python3 search4.py", null)
  assert.match(takeApproachNote("ses_golay_reset"), /`python3 search4\.py`, the last stopped before it ended/)
})

test("failures further apart than the window are no loop", async (t) => {
  const golay = await session(t, "ses_golay_window")
  await golay.run(GOLAY, 1)
  for (let index = 0; index < 10; index++) await golay.write()
  await golay.run(GOLAY, 1)
  for (let index = 0; index < 9; index++) await golay.write()
  await golay.run(GOLAY, 1)
  assert.equal(takeApproachNote("ses_golay_window"), undefined, "the first failure is 21 results back")
  await golay.run(GOLAY, 1)
  assert.match(takeApproachNote("ses_golay_window"), /failed 3 times/)
})

test("a call failing on its own error counts once however often its part is announced; an interrupted one, a coder's toast and a reviewer's calls do not", async (t) => {
  const main = await session(t, "ses_edit_errors")
  const edit = { filePath: "/project/golay_construct.py", oldString: "weight = 4", newString: "weight = 8" }
  await main.failedPart("edit", edit, { callID: "call_same" })
  await main.failedPart("edit", edit, { callID: "call_same" })
  await main.failedPart("edit", edit, { interrupted: true })
  await main.failedPart("edit", edit)
  assert.equal(takeApproachNote("ses_edit_errors"), undefined)
  await main.failedPart("edit", { ...edit, oldString: "weight == 4" })
  assert.match(takeApproachNote("ses_edit_errors"), /edit `\/project\/golay_construct\.py`\. Another small change/)
  const coder = await session(t, "ses_coder_loop", WRITER)
  for (const exit of [1, 1, 1]) await coder.run("npm test", exit)
  assert.match(takeApproachNote("ses_coder_loop"), /`npm test`, the last with exit 1/)
  assert.deepEqual(coder.toasts, [], "a coder's loop reaches main through team supervision, not a toast")
  const reviewer = await session(t, "ses_review_loop", "code-review")
  for (const exit of [1, 1, 1]) await reviewer.run("npm test", exit)
  assert.equal(takeApproachNote("ses_review_loop"), undefined)
})

test("through the generation runtime to a model server: the request after the third failure carries the note, and the next one does not", { timeout: 10000 }, async (t) => {
  const bodies = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ id: "r", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Switching to the known generator matrix." }, finish_reason: "stop" }] }))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const send = generationFetch(fetch, { "fx/qwen36": { context: 262144 } }, { onTiming: () => {} })
  const golay = await session(t, "ses_golay_wire")
  for (const exit of [124, 1, 1]) {
    await golay.write()
    await golay.run(GOLAY, exit)
  }
  const body = JSON.stringify({ model: "qwen36", messages: [{ role: "user", content: "Build the extended Golay code [24,12,8]." },
    { role: "assistant", content: null, tool_calls: [{ id: "call_run", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: GOLAY }) } }] },
    { role: "tool", tool_call_id: "call_run", content: "Trial 5494 ... ERROR: minimum weight changed to 4!" }] })
  const request = () => send(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: "POST", body,
    headers: { "content-type": "application/json", "x-nurel-generation": "fx/qwen36", "x-nurel-agent": "nurel", "x-session-affinity": "ses_golay_wire" } }).then((response) => response.json())
  await request()
  await request()
  assert.equal(bodies.length, 2)
  assert.deepEqual(bodies[0].messages.slice(0, 3), JSON.parse(body).messages, "the conversation goes as it was")
  assert.equal(bodies[0].messages[3].role, "user")
  assert.match(bodies[0].messages[3].content, /^\[NurelCode\] One approach has now failed 3 times the same way.*golay_construct\.py/)
  assert.deepEqual(bodies[1].messages, JSON.parse(body).messages, "the note went once")
})

test("identical commands in separate working folders count independently, including numbered packages", async (t) => {
  const probe = await session(t, "ses_workdir")
  const testIn = (workdir) => probe.call("bash", { command: "npm test", workdir }, { exit: 1 })
  for (const folder of ["pkg1", "pkg2", "pkg3", "pkg4"]) assert.equal(await testIn(folder), "result")
  assert.equal(probe.toasts.length, 0)
  await testIn("./pkg4")
  assert.match(await testIn(path.join(probe.workspace, "pkg4")), /exact call 3 times/)
  assert.equal(probe.toasts.length, 1)
})
