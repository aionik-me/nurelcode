import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:http"
import { once } from "node:events"
import path from "node:path"
import { tmpdir } from "node:os"

import plugin from "../src/repeat-calls-plugin.js"
import { approachResult, takeApproachNote } from "../src/approach-loop.js"
import { generationFetch } from "../src/generation-runtime.js"
import { prefixState } from "../src/prefix-trace.js"
import { noteHiddenCalls, outageCleared } from "../src/model-outage.js"
import { removeLast } from "./fixtures/remove-last.js"

async function session(t, id) {
  const directory = await mkdtemp(path.join(tmpdir(), "approach122-followup-"))
  removeLast(t, directory)
  // The same command many times in a row is the approach window's fixture, not a loop the repeat guard refuses.
  const hooks = await plugin({ directory, client: { tui: { showToast: async () => {} } } }, { coordinator: "nurel", workspace: directory, repeatLimit: 100 })
  await hooks["chat.params"]({ sessionID: id, agent: "nurel", model: { providerID: "fx", id: "model" }, message: { id: "msg_fixture" } }, {})
  return async (callID, output, exit) => {
    const args = { command: "python3 solve.py" }
    await hooks["tool.execute.before"]({ tool: "bash", sessionID: id, callID }, { args })
    await hooks["tool.execute.after"]({ tool: "bash", sessionID: id, callID, args }, { title: args.command, output, metadata: { exit, output } })
  }
}

test("an interruption cannot clear the failures actually observed before it", async (t) => {
  const run = await session(t, "ses_followup_counts")
  await run("call_1", "failed", 1)
  await run("call_2", "failed", 1)
  await run("call_abort", "partial\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>", null)
  await run("call_unknown", "outcome not supplied", undefined)
  assert.equal(takeApproachNote("ses_followup_counts"), undefined)
  await run("call_3", "failed", 1)
  assert.match(takeApproachNote("ses_followup_counts"), /failed 3 times/)
})

test("a user-aborted command that printed timeout text is still an interruption", async (t) => {
  const run = await session(t, "ses_followup_printed_timeout")
  const output = "stdout quoted: shell tool terminated command after exceeding timeout 120000 ms.\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>"
  for (let n = 1; n <= 3; n++) await run(`call_${n}`, output, null)
  assert.equal(takeApproachNote("ses_followup_printed_timeout"), undefined)
})

test("unknown results still age failures out of the twenty-result window", async (t) => {
  const run = await session(t, "ses_followup_unknown_window")
  await run("call_1", "failed", 1)
  await run("call_2", "failed", 1)
  for (let n = 0; n < 20; n++) await run(`call_unknown_${n}`, "outcome not supplied", undefined)
  await run("call_3", "failed", 1)
  assert.equal(takeApproachNote("ses_followup_unknown_window"), undefined)
})

test("retirement during the real prefix trace read leaves advice pending for the next actual dispatch", { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "approach122-trace-"))
  removeLast(t, directory)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const store = prefixState(directory)
  const frame = { current: true }
  const bodies = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()))
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ id: "done", choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const sessionID = "ses_followup_late_retirement"
  t.after(() => outageCleared(sessionID))
  for (let n = 0; n < 3; n++) approachResult(sessionID, { tool: "bash", subject: "python3 solve.py", failed: true, exit: 1 })
  noteHiddenCalls(sessionID, ["write src/already.js"])
  const send = generationFetch(fetch, { "fx/model": { context: 262144 } }, {
    currentFrame: () => frame.current, onTiming: () => {},
    // Forward the actual private filesystem store, pausing only its trace read to retire the frame.
    prefixState: { ...store, loadTrace: async (id) => { const value = await store.loadTrace(id); entered.resolve(); await release.promise; return value } },
  })
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`
  const body = JSON.stringify({ model: "model", messages: [{ role: "user", content: "Solve it." }] })
  const headers = { "content-type": "application/json", "x-nurel-generation": "fx/model", "x-nurel-agent": "nurel", "x-session-affinity": sessionID }
  const refused = send(url, { method: "POST", headers: { ...headers, "x-nurel-frame": "frame_late_retired" }, body })
  await entered.promise
  frame.current = false
  release.resolve()
  assert.equal((await refused).status, 400)
  assert.equal(bodies.length, 0)
  await (await send(url, { method: "POST", headers, body })).json()
  assert.equal(bodies.length, 1)
  assert.match(JSON.stringify(bodies[0].messages), /One approach has now failed 3 times/)
  assert.match(JSON.stringify(bodies[0].messages), /write src\/already.js.*Check what they did before running any of them again/)
  await (await send(url, { method: "POST", headers, body })).json()
  assert.equal(bodies.length, 2)
  assert.doesNotMatch(JSON.stringify(bodies[1].messages), /One approach has now failed|write src\/already.js/)
})
